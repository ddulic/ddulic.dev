---
title: "Why My CI Jobs Sat Queued for 15 Minutes on Cloudflare Containers"
published: 2026-12-13
description: "How I cut GitHub Actions queue waits on Cloudflare Containers from 15 minutes to 18 seconds, and the capacity floor and CPU lottery I couldn't fix."
tags: [Cloudflare, CI/CD, DevOps]
category: CI/CD
draft: false
---

I run self-hosted GitHub Actions runners on Cloudflare Containers. For a while, CI jobs would sit at "Queued" for 8 to 18 minutes before anything happened, while the same runs on other runners started in seconds. Nothing was failing. Nothing was even slow, once it got going. It just… waited.

Most of that wait turned out to be my fault, which is the good news, because my fault is fixable. The last bit isn't mine, and I spent a while proving that before I believed it.

# TL;DR

:::note
- Two bugs were mine: a boot gate that asked the wrong question, and runner names that collided.
- Fixing them took the **median queue wait to about 18 s**.
- What's left, about 2 minutes on big fan-out runs, is **Cloudflare running out of free container instances**. Jittered retries didn't move it.
- Containers land on three CPU clock tiers, and the slow one makes the same job **about 1.6× slower and dearer**.
:::

# The setup

The whole thing lives in one Worker (I'll call it my runner Worker):

1. GitHub sends the `workflow_job` webhook to the Worker, which drops it on a queue.
2. A queue consumer mints a JIT runner config, then starts a container through a Durable Object.
3. A cron runs every minute (`"* * * * *"`) as a backstop for anything the queue missed.
4. Runners are ephemeral: each one takes a single job and exits when it's done.

The relevant bits of `wrangler.jsonc`: the queue consumer runs with `"max_concurrency": 1`, `"max_batch_size": 10` and `"max_retries": 10`, and the containers are `"instance_type": "standard-2"` (1 vCPU, 6 GiB, 12 GB disk).

On paper, one webhook, one runner, one job. That last assumption is where it went wrong.

# Bug 1: runners are fungible

Here's the thing I had wrong in my head. **A runner takes the first queued job with its label, not the job it was minted for.** You mint a runner "for" job A, but if job B with the same label is queued, the runner may well pick up B instead. GitHub doesn't care about your intentions.

My old boot gate re-checked "is MY job still queued?" before booting a container. If another runner had already grabbed that job, the gate decided the boot wasn't needed and skipped it. Meanwhile, the sibling job that the *other* runner was meant for now had nobody coming for it, and it sat there until a slow sweep eventually noticed.

Multiply that across a 12-job fan-out and you get the 15-minute queues.

The fix is to stop thinking one-runner-per-job and treat runners as a pool. Count supply against demand:

```ts
export function decidePool(pool: PoolState): PoolDecision {
  return pool.queued > pool.idle + pool.booting
    ? { boot: true, reason: "pool_short" }
    : { boot: false, reason: "pool_covered" };
}
```

If there are more queued jobs than idle plus booting runners, boot one. Otherwise the pool already covers it. Runners that are minted but not yet online count as "booting" for a 3-minute window (`BOOT_WINDOW_MS = 3 * 60_000`), so a burst doesn't over-boot while containers are still starting.

I also made the orphan sweep much faster. It now picks up any job that has been queued for at least 90 seconds (`ORPHAN_MIN_AGE_MS = 90_000`) and is the backstop, not the main path.

# Bug 2: name collisions

Runner names used to be `ci-<jobId>-<attempt>`, and the container Durable Object was keyed by job ID.

That worked fine until a job needed a second boot. The second boot went to the same DO, which was still busy with another job (see bug 1: the runner it started may have taken a different job entirely). So the start call was a silent no-op. The freshly minted runner was registered with GitHub and never came up.

The fix was boring: unique names, and the DO keyed by runner name instead of job ID. Names now look like `ci-<jobId>-<mintedAt base36>-<nonce>`, so two boots for the same job can never land on the same DO.

# The cleanup nobody does

This one isn't a queue bug, but I found it on the way.

A JIT registration exists from the moment you mint it, **before any container exists**. If the boot then fails (say, bug 2), the registration just sits there, offline, in the repo's runner list. Forever. Nothing ever cleans it up because nothing ever ran.

Two fixes:

- A failed boot now deletes its own registration.
- A daily reaper at 03:00 UTC deletes whatever is left.

The first reaper run deleted **140 dead registrations** (71 + 60 + 5 + 2 + 2 across five repos) and reported `left: 0` in every one. I had been minting litter without noticing.

# The numbers after the fixes

On the first day after the gate and name fixes: 132 jobs, **median wait 14 s**, p90 135 s, max 191 s. A runner comes online 4 to 23 s after it's minted.

From 8–18 minutes to a median of 14 seconds is the payoff. But that p90 bugged me. Big runs still had a tail of about 2 minutes, and I assumed it was something else of mine — the sweep, probably.

# The turning point: actually reading the logs

So I went and read the Worker logs for a big run instead of guessing. This line, repeated dozens of times:

```text
There is no container instance that can be provided to this Durable Object, try again later
```

Here's a 12-job run on the backend repo. All 12 jobs were queued at 17:41:40. Four containers were placed within 25 seconds. The rest came in two waves, at 17:43:07 and 17:44:04. A design-system repo run, queued at 17:42:15, got nothing placed at all until 17:43:34.

That's not my sweep. **That's Cloudflare not having a free instance to give me**, and my retries landing in two synchronized waves when it did.

# Jitter: right idea, no win

The waves had an obvious cause. My retry delay was a pure function of the attempt number, so a burst of failures all retried at exactly the same moment, all asked for capacity at once, and most of them failed together again. Textbook thundering herd.

So I added jitter, ×0.5 to ×1.5 on the base delay:

```ts
export function capacityBackoffBaseSeconds(attempt: number): number {
  return Math.min(15 * 2 ** Math.max(attempt - 1, 0), 300);
}

export function capacityBackoffSeconds(
  attempt: number,
  random: () => number = Math.random,
): number {
  const base = capacityBackoffBaseSeconds(attempt);
  return Math.max(1, Math.round(base * (0.5 + random())));
}
```

The base sequence is 15, 30, 60, 120, 240, then capped at 300 s. With `max_retries: 10` that's a budget of about 33 minutes before a message goes to the dead-letter queue.

And it works, in the logs: 241 retries, spread out from 8 to 45 seconds instead of bunched up.

The wait times didn't care. After jitter, over 587 jobs: median 18 s, p90 125 s, max 212 s. Basically the same. Big runs (12–13 jobs) still show about 6 jobs starting within 20 seconds and the rest at 100–145 s.

Two reasons, as far as I can tell:

1. **Cloudflare frees instances in chunks**, roughly 6 at a time from what I see. Spreading my requests out doesn't help if there's nothing to place them on until the next chunk shows up.
2. **My consumer runs one batch at a time** (`max_concurrency: 1`), and it has to, so the pool gate counts correctly. Retries that come due *during* a batch all get delivered together in the next one. The jitter is real, and then the batching squashes it back down.

My favourite example: 7 boots landed in the same second, 10:36:37, even though their delays were nicely spread out. That's the batching.

On the upside, the retries cost nothing. A failed placement bills nothing. And about a third of big runs started entirely within 25 seconds — those are the runs that happened to arrive when capacity was free.

So I'm keeping the jitter. It's the right thing to do and it's free. It just isn't the fix, because the thing it fixes isn't the bottleneck.

# The CPU lottery

While I was in there, I wanted to know why the same job sometimes took much longer than other times. So the container entrypoint now writes two job hooks, exported as `ACTIONS_RUNNER_HOOK_JOB_STARTED` and `ACTIONS_RUNNER_HOOK_JOB_COMPLETED`, which put the hardware into every CI log:

```text
[runner-hw] cpu="AMD EPYC" mhz=2549.998 nproc=1 quota=none
[runner-hw] job cpu: busy=98% steal=0% over 256s
```

Every container reports just "AMD EPYC". Steal is 0–2% everywhere, so it isn't noisy neighbours. But the clock speed comes in three tiers:

| Clock | Jobs | Test-DB template build |
|---|---|---|
| ~2.55 GHz | 36 | 4.2–4.8 s |
| ~2.25 GHz | 13 | 6.3 s |
| ~2.0 GHz | 31 | 7.4–9.9 s |

The same test shard, fast host vs slow host:

| ~2.55 GHz | ~2.0 GHz |
|---|---|
| 273 s | 433 s |
| 332 s | 424 s |
| 304 s | 440 s |

You pay the same per second whichever tier you get, so the slow tier simply costs more per job. With Cloudflare's pricing [1] (CPU at $0.00002 per vCPU-second on active use; memory at $0.0000025 per GiB-second and disk at $0.00000007 per GB-second while the container runs), that shard is about $0.010 on a fast host (273 s) and about $0.016 on a slow one (433 s).

The money is small. **The waiting is the real cost.** A shard that takes 7 minutes instead of 4.5 holds up the whole PR.

I couldn't find this documented for Containers. Cloudflare's own hardware posts do confirm a mixed fleet, though — one compares two server types where one sustained about 31% higher clock than the other [2], and another digs into their Gen 12 EPYC servers [3]. Which tier you land on is luck.

## Two hook gotchas

These cost me more time than they should have, so here they are.

:::warning
The runner executes `.sh` hooks as `bash -e -o pipefail`, and **a hook that exits non-zero fails the job**. Your logging hook can break CI.
:::

Before I fixed it, a container with no `/sys/fs/cgroup/cpu.max` made the start hook exit 1, and the job failed before it had started. Both hooks now start with `set +e +o pipefail`, only do arithmetic on values that match `^[0-9]+$`, and end with `exit 0`. A logging hook has no business failing anything.

The second one is about deploys. The hooks are written out by the entrypoint script rather than copied into the image as separate files. That's because the image tag is a hash of only the Dockerfile and `entrypoint.sh`. A separate hook file wouldn't change the tag, so a deploy would happily keep running the old image with the old hook.

# Takeaways

- **Model runners as a pool**, not as one runner per job. A runner takes whatever matching job is first in line, so gate on supply versus demand.
- **Delete what you mint.** JIT registrations exist before containers do, and nothing cleans them up for you.
- **Log the hardware in CI.** "Sometimes slower" was three CPU tiers I'd never have spotted otherwise.
- **Measure before you tune retries.** Jitter was the textbook fix for the textbook symptom, and it changed nothing, because the bottleneck was somewhere else.
- **Some floors belong to the platform.** Once the logs say "no container instance", there's nothing left to fix in my Worker.

The queue went from "go make a coffee" to "barely noticeable" for most runs, and I now know exactly which last two minutes aren't mine. I'll take that.

Thanks for taking the time to read, and stay safe!

- [1] [Cloudflare Containers pricing](https://developers.cloudflare.com/containers/pricing/)
- [2] [Getting to the core](https://blog.cloudflare.com/getting-to-the-core/)
- [3] [Analysis of the EPYC 145% performance gain in Cloudflare Gen 12 servers](https://blog.cloudflare.com/analysis-of-the-epyc-145-performance-gain-in-cloudflare-gen-12-servers)
