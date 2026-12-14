---
title: "Why My CI Jobs Sat Queued for 15 Minutes on Cloudflare Containers"
published: 2026-12-13
description: "How I cut GitHub Actions queue waits on Cloudflare Containers from up to 18 minutes to an 18 s median, and the capacity floor and CPU lottery left over."
tags: [Cloudflare, CI/CD, DevOps]
category: CI/CD
draft: false
---

I run self-hosted GitHub Actions runners on Cloudflare Containers. For a while, CI jobs would sit at "Queued" for 8 to 18 minutes before anything happened, while the same runs on other runners started in seconds. Nothing was failing. The jobs just… waited.

Most of that wait turned out to be my fault, which is the good news, because my fault is fixable. The last bit isn't in my code, and it took me two wrong guesses to find out whose it is.

# TL;DR

:::note
- Two bugs were mine: a boot gate that asked the wrong question, and runner names that collided.
- Fixing them took the **median queue wait to 14–18 s**.
- What's left, about 2 minutes on big fan-out runs, most likely comes from **Cloudflare's warm pool for my app running dry**. It keeps about 5 instances ready, and every start past those waits a minute or two. Jittered retries didn't move it.
- Containers land on three CPU clock tiers, and the slow one makes the same job **up to about 1.6× slower, and dearer by the same factor**.
:::

<!-- fig:queue -->
<figure class="rq-fig"><svg viewBox="0 0 520 256" role="img" aria-label="Queue wait before: 8 to 18 minutes. After the gate and name fixes: median 14 s, p90 135 s, max 191 s over 132 jobs. After jitter: median 18 s, p90 125 s, max 212 s over 587 jobs."><line x1="150" y1="40" x2="150" y2="226" class="g"/><text x="150" y="246" class="s" text-anchor="start">0 min</text><line x1="209.2" y1="40" x2="209.2" y2="226" class="g"/><line x1="268.3" y1="40" x2="268.3" y2="226" class="g"/><text x="268.3" y="246" class="s" text-anchor="middle">6 min</text><line x1="327.5" y1="40" x2="327.5" y2="226" class="g"/><line x1="386.7" y1="40" x2="386.7" y2="226" class="g"/><text x="386.7" y="246" class="s" text-anchor="middle">12 min</text><line x1="445.8" y1="40" x2="445.8" y2="226" class="g"/><line x1="505" y1="40" x2="505" y2="226" class="g"/><text x="505" y="246" class="s" text-anchor="end">18 min</text><line x1="150" y1="226" x2="505" y2="226" class="ax"/><circle cx="150" cy="16" r="5" class="a"/><text x="160" y="20" class="s" text-anchor="start">median</text><rect x="220" y="12" width="22" height="8" rx="4" class="a"/><text x="248" y="20" class="s" text-anchor="start">up to p90</text><rect x="330" y="12" width="22" height="8" rx="4" class="a" opacity=".4"/><text x="358" y="20" class="s" text-anchor="start">up to max</text><text x="0" y="72" class="t" text-anchor="start">Before</text><text x="0" y="89" class="s" text-anchor="start">the fixes</text><rect x="307.8" y="62" width="197.2" height="14" rx="4" class="b"/><text x="307.8" y="98" class="s" text-anchor="start">queued 8–18 min</text><text x="0" y="142" class="t" text-anchor="start">After gate +</text><text x="0" y="159" class="s" text-anchor="start">name fixes · 132 jobs</text><rect x="150" y="134" width="62.8" height="8" rx="4" class="a" opacity=".4"/><rect x="150" y="134" width="44.4" height="8" rx="4" class="a"/><circle cx="154.6" cy="138" r="5" class="a" stroke="var(--card-bg, #fff)" stroke-width="2"/><text x="220.8" y="143" class="s" text-anchor="start">median 14 s · p90 135 s · max 191 s</text><text x="0" y="198" class="t" text-anchor="start">After jitter</text><text x="0" y="215" class="s" text-anchor="start">587 jobs</text><rect x="150" y="190" width="69.7" height="8" rx="4" class="a" opacity=".4"/><rect x="150" y="190" width="41.1" height="8" rx="4" class="a"/><circle cx="155.9" cy="194" r="5" class="a" stroke="var(--card-bg, #fff)" stroke-width="2"/><text x="227.7" y="199" class="s" text-anchor="start">median 18 s · p90 125 s · max 212 s</text></svg><figcaption>Queue wait per job: minutes of waiting before, seconds after.</figcaption></figure>
<!-- /fig:queue -->

# The setup

The whole thing lives in one Worker (I'll call it my runner Worker):

1. GitHub sends the `workflow_job` webhook to the Worker, which drops it on a queue.
2. A queue consumer mints a JIT runner config, then starts a container through a Durable Object.
3. A cron runs every minute (`"* * * * *"`) as a backstop.
4. Runners are ephemeral: each one takes a single job and exits when it's done.

The relevant bits of `wrangler.jsonc`: the queue consumer runs with `"max_concurrency": 1`, `"max_batch_size": 10` and `"max_retries": 10`, and the containers are `"instance_type": "standard-2"` (1 vCPU, 6 GiB, 12 GB disk).

On paper, one webhook, one runner, one job. That last assumption is where it went wrong.

# Bug 1: runners are fungible

Here's the thing I had wrong in my head. **A runner takes the first queued job with its label, not the job it was minted for.** You mint a runner "for" job A, but if job B with the same label is queued, the runner may well pick up B instead. GitHub doesn't care about your intentions.

My old boot gate re-checked "is MY job still queued?" before booting a container. If another runner had already grabbed that job, the gate decided the boot wasn't needed and skipped it. Meanwhile, the sibling job that the *other* runner was meant for now had nobody coming for it, and it sat there until a slow sweep eventually noticed.

On a 12-job fan-out, that's how jobs ended up waiting minutes for a runner nobody had booted.

<!-- fig:fungible -->
<figure class="rq-fig"><style>
.rq-fig{margin:1.5rem 0;--rq-a:#257de0;--rq-b:#f47230}
.dark .rq-fig{--rq-a:#338ced;--rq-b:#e76624}
.rq-fig svg{display:block;width:100%;height:auto;max-width:520px;margin:0 auto;font-family:inherit;color:inherit}
.rq-fig figcaption{text-align:center;font-size:.85rem;opacity:.7;margin-top:.5rem}
.rq-fig .t{fill:currentColor;font-size:14px}
.rq-fig .s{fill:currentColor;font-size:12.5px;opacity:.72}
.rq-fig .g{stroke:currentColor;stroke-opacity:.14;stroke-width:1}
.rq-fig .ax{stroke:currentColor;stroke-opacity:.35;stroke-width:1}
.rq-fig .a{fill:var(--rq-a)} .rq-fig .b{fill:var(--rq-b)}
.rq-fig .la{stroke:var(--rq-a)} .rq-fig .lb{stroke:var(--rq-b)}
.rq-fig .n{stroke:currentColor;stroke-opacity:.45;fill:none}
.rq-fig .box{fill:currentColor;fill-opacity:.05;stroke:currentColor;stroke-opacity:.35}
</style><svg viewBox="0 0 520 200" role="img" aria-label="Diagram: the runner minted for job A takes job B instead. The gate for B's runner sees B is no longer queued and skips the boot, so job A is left with no runner until the sweep finds it."><defs><marker id="rq-arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0L10,5L0,10z" fill="currentColor" fill-opacity=".6"/></marker></defs><text x="60" y="18" class="s" text-anchor="middle">Queued jobs</text><text x="420" y="18" class="s" text-anchor="middle">Runners</text><rect x="10" y="34" width="100" height="40" rx="6" fill="none" class="lb" stroke-width="2"/><text x="60" y="59" class="t" text-anchor="middle">job A</text><rect x="10" y="114" width="100" height="40" rx="6" class="box"/><text x="60" y="139" class="t" text-anchor="middle">job B</text><rect x="330" y="34" width="180" height="40" rx="6" fill="none" class="la" stroke-width="2"/><text x="420" y="59" class="t" text-anchor="middle">runner minted for A</text><rect x="330" y="114" width="180" height="40" rx="6" fill="none" class="n" stroke-dasharray="5 4"/><text x="420" y="139" class="t" text-anchor="middle">runner for B: skipped</text><path d="M330,62 C250,70 190,128 112,134" fill="none" class="la" stroke-width="2" marker-end="url(#rq-arr)"/><text x="338" y="92" class="s" text-anchor="start">1. takes the first queued job: B</text><text x="420" y="174" class="s" text-anchor="middle">2. gate: "is B still queued?"</text><text x="420" y="191" class="s" text-anchor="middle">no, so it skips the boot</text><text x="122" y="50" class="s" text-anchor="start">3. A has no runner</text><text x="122" y="65" class="s" text-anchor="start">until the sweep</text></svg><figcaption>The old gate: one runner per job, until a runner picks up somebody else's job.</figcaption></figure>
<!-- /fig:fungible -->

The fix is to stop thinking one-runner-per-job and treat runners as a pool. Count supply against demand:

```ts
export function decidePool(pool: PoolState): PoolDecision {
  return pool.queued > pool.idle + pool.booting
    ? { boot: true, reason: "pool_short" }
    : { boot: false, reason: "pool_covered" };
}
```

If there are more queued jobs than idle plus booting runners, boot one. Otherwise the pool already covers it. Pending runners (minted, not online yet) count as "booting" for a 3-minute window (`BOOT_WINDOW_MS = 3 * 60_000`), so runners that are still starting count as supply.

I also made the orphan sweep faster. It now picks up any job that has been queued for at least 90 seconds (`ORPHAN_MIN_AGE_MS = 90_000`), and it's the backstop, not the main path.

# Bug 2: name collisions

Runner names used to be `ci-<jobId>-<attempt>`, and the container Durable Object was keyed by job ID.

That worked until a job needed a second boot. The second boot went to the same DO, which was still busy with another job (bug 1 again: the runner it started first may have taken a different job entirely). So the start call was a silent no-op. The freshly minted runner was registered with GitHub and never came up.

The fix was boring: unique names, and the DO keyed by runner name instead of job ID. Names now look like `ci-<jobId>-<mintedAt base36>-<nonce>`, so two boots for the same job can never land on the same DO.

# The cleanup nobody does

This one isn't a queue bug, but I found it on the way.

A JIT registration exists from the moment you mint it, **before any container exists**. If the boot then fails (like the bug 2 no-op), the registration just sits there, offline, in the repo's runner list. Forever. Nothing ever cleans it up because nothing ever ran.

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

Here's a 12-job run. All 12 jobs were queued at 17:41:40. Four containers were placed within 25 seconds. The rest came in two waves, at 17:43:07 and 17:44:04. A run from another repo, queued at 17:42:15, got nothing placed at all until 17:43:34.

<!-- fig:timeline -->
<figure class="rq-fig"><svg viewBox="0 0 520 214" role="img" aria-label="Timeline: a 12-job run queued all its jobs at 17:41:40, placed 4 within 25 seconds, then the rest in two waves at 17:43:07 and 17:44:04. A second run from another repo queued at 17:42:15 and nothing was placed until 17:43:34."><line x1="130" y1="20" x2="130" y2="186" class="g"/><line x1="192.5" y1="20" x2="192.5" y2="186" class="g"/><line x1="255" y1="20" x2="255" y2="186" class="g"/><line x1="317.5" y1="20" x2="317.5" y2="186" class="g"/><line x1="380" y1="20" x2="380" y2="186" class="g"/><line x1="442.5" y1="20" x2="442.5" y2="186" class="g"/><line x1="505" y1="20" x2="505" y2="186" class="g"/><text x="192.5" y="206" class="s" text-anchor="middle">17:42</text><text x="317.5" y="206" class="s" text-anchor="middle">17:43</text><text x="442.5" y="206" class="s" text-anchor="middle">17:44</text><line x1="130" y1="186" x2="505" y2="186" class="ax"/><text x="0" y="74" class="t" text-anchor="start">Big run</text><text x="0" y="91" class="s" text-anchor="start">12 jobs</text><line x1="150.8" y1="70" x2="450.8" y2="70" class="n" stroke-dasharray="3 4"/><rect x="150.8" y="63" width="52.1" height="14" rx="4" class="a"/><text x="150.8" y="54" class="s" text-anchor="start">all queued 17:41:40</text><text x="150.8" y="95" class="s" text-anchor="start">4 placed ≤ 25 s</text><rect x="329.1" y="59" width="6" height="22" rx="3" class="a"/><text x="332.1" y="95" class="s" text-anchor="middle">17:43:07</text><rect x="447.8" y="59" width="6" height="22" rx="3" class="a"/><text x="450.8" y="95" class="s" text-anchor="middle">17:44:04</text><text x="0" y="149" class="t" text-anchor="start">Second run</text><text x="0" y="166" class="s" text-anchor="start">other repo</text><line x1="223.8" y1="145" x2="388.3" y2="145" class="n" stroke-dasharray="3 4"/><circle cx="223.8" cy="145" r="5" fill="none" class="lb" stroke-width="2"/><text x="223.8" y="170" class="s" text-anchor="middle">queued 17:42:15</text><rect x="385.3" y="134" width="6" height="22" rx="3" class="a"/><text x="388.3" y="170" class="s" text-anchor="middle">first placed 17:43:34</text><text x="306" y="131" class="s" text-anchor="middle">nothing placed</text></svg><figcaption>Two real runs from the Worker logs. Blue marks are container placements; dashed lines are jobs waiting for capacity.</figcaption></figure>
<!-- /fig:timeline -->

That's not my sweep. **That's Cloudflare having no instance ready for me**, and my retries landing in two synchronized waves when one was.

## Whose limit, though?

That error is less specific than it looks. The `@cloudflare/containers` library's own message for it says it's "likely because you have reached your max concurrent instance count", which for me is `"max_instances": 50`. A big run is 12–13 jobs plus whatever else happens to be running, nowhere near 50. "Cloudflare is out of machines" didn't fit either: the misses came in the same shape every time.

The Containers API had a better answer. My container application reports this:

```text
max_instances: 50
instances: 5
health.instances: active 1, healthy 4
```

The API describes `instances` as the "number of deployments to create". As far as I can tell, Cloudflare keeps about 5 instances of my image prepared and waiting. A big run takes those in its first 20 seconds, and every start after that waits for a new instance to be prepared, which takes a minute or two. Four placed within 25 seconds, about 6 at the start of every big run, the rest in waves: that's a pool of 5 draining and refilling.

I'm calling this the likely explanation, not a proven one. Cloudflare's docs only say it "prepares capacity for new instances" [4], not how many, and I haven't found a documented way to ask for more.

# Jitter: right idea, no win

The waves looked like they had an obvious cause. My retry delay was a pure function of the attempt number, so a burst of failures retried in lockstep and asked for capacity all at once. Textbook thundering herd.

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

1. **The warm pool refills in chunks**, roughly 5 or 6 at a time from what I see. Spreading my requests out doesn't help if there's nothing to place them on until the next chunk is ready.
2. **My consumer runs one batch at a time** (`max_concurrency: 1`), and it has to, so the pool gate counts correctly. Retries that come due *during* a batch all get delivered together in the next one. The jitter is real, and then the batching squashes it back down.

My favourite example: 7 boots landed in the same second, 10:36:37, even though their delays were nicely spread out. That's the batching.

<!-- fig:batching -->
<figure class="rq-fig"><svg viewBox="0 0 520 200" role="img" aria-label="Schematic: seven retries come due at different times while the consumer is busy with one batch. All seven are delivered together when the next batch starts."><text x="0" y="40" class="t" text-anchor="start">Retry due</text><text x="0" y="57" class="s" text-anchor="start">(jittered)</text><text x="0" y="108" class="t" text-anchor="start">Consumer</text><text x="0" y="125" class="s" text-anchor="start">batch running</text><text x="0" y="176" class="t" text-anchor="start">Delivered</text><line x1="140" y1="36" x2="505" y2="36" class="g"/><line x1="140" y1="172" x2="505" y2="172" class="g"/><rect x="140" y="104" width="324" height="12" rx="4" fill="currentColor" fill-opacity=".18"/><text x="305" y="98" class="s" text-anchor="middle">one batch at a time (max_concurrency: 1)</text><path d="M150,42 C150,120 470,110 470,158" fill="none" class="la" stroke-opacity=".35"/><circle cx="150" cy="36" r="5" class="a"/><path d="M190,42 C190,120 470,110 470,158" fill="none" class="la" stroke-opacity=".35"/><circle cx="190" cy="36" r="5" class="a"/><path d="M235,42 C235,120 470,110 470,158" fill="none" class="la" stroke-opacity=".35"/><circle cx="235" cy="36" r="5" class="a"/><path d="M268,42 C268,120 470,110 470,158" fill="none" class="la" stroke-opacity=".35"/><circle cx="268" cy="36" r="5" class="a"/><path d="M310,42 C310,120 470,110 470,158" fill="none" class="la" stroke-opacity=".35"/><circle cx="310" cy="36" r="5" class="a"/><path d="M352,42 C352,120 470,110 470,158" fill="none" class="la" stroke-opacity=".35"/><circle cx="352" cy="36" r="5" class="a"/><path d="M395,42 C395,120 470,110 470,158" fill="none" class="la" stroke-opacity=".35"/><circle cx="395" cy="36" r="5" class="a"/><rect x="462" y="158" width="16" height="28" rx="4" class="a"/><text x="456" y="192" class="s" text-anchor="end">all 7 in the next batch</text><text x="505" y="20" class="s" text-anchor="end">time →</text></svg><figcaption>Schematic, not to scale: retries spread out, then land together in the next batch.</figcaption></figure>
<!-- /fig:batching -->

On the upside, the retries cost nothing: a failed placement bills nothing, because no container ever runs. And about a third of big runs started entirely within 25 seconds — those are the runs that happened to arrive when the warm pool was full.

So I'm keeping the jitter. It's the right thing to do and it's free. It just isn't the fix, because the thing it fixes isn't the bottleneck.

# The CPU lottery

While I was in there, I wanted to know why the same job sometimes took much longer than other times. So the container entrypoint now writes two job hooks, exported as `ACTIONS_RUNNER_HOOK_JOB_STARTED` and `ACTIONS_RUNNER_HOOK_JOB_COMPLETED`, which put the hardware into every CI log:

```text
[runner-hw] cpu="AMD EPYC" mhz=2549.998 nproc=1 quota=none
[runner-hw] job cpu: busy=98% steal=0% over 256s
```

Every container reports just "AMD EPYC". Steal is 0–2% everywhere, so nobody else is eating my CPU time. But the clock speed comes in three tiers:

| Clock | Jobs | Test-DB template build |
|---|---|---|
| ~2.55 GHz | 36 | 4.2–4.8 s |
| ~2.25 GHz | 13 | 6.3 s |
| ~2.0 GHz | 31 | 7.4–9.9 s |

The same test shard, fast host vs slow host, is 1.3 to 1.6× slower on the slow tier:

<!-- fig:shards -->
<figure class="rq-fig"><svg viewBox="0 0 520 206" role="img" aria-label="Same test shard: 273 s vs 433 s, 332 s vs 424 s, and 304 s vs 440 s on a 2.55 GHz host versus a 2.0 GHz host, 1.28 to 1.59 times slower."><circle cx="150" cy="16" r="5" class="a"/><text x="160" y="20" class="s" text-anchor="start">~2.55 GHz host</text><circle cx="290" cy="16" r="5" class="b"/><text x="300" y="20" class="s" text-anchor="start">~2.0 GHz host</text><line x1="150" y1="36" x2="150" y2="176" class="g"/><text x="150" y="196" class="s" text-anchor="middle">250 s</text><line x1="226.2" y1="36" x2="226.2" y2="176" class="g"/><text x="226.2" y="196" class="s" text-anchor="middle">300 s</text><line x1="302.4" y1="36" x2="302.4" y2="176" class="g"/><text x="302.4" y="196" class="s" text-anchor="middle">350 s</text><line x1="378.6" y1="36" x2="378.6" y2="176" class="g"/><text x="378.6" y="196" class="s" text-anchor="middle">400 s</text><line x1="454.8" y1="36" x2="454.8" y2="176" class="g"/><text x="454.8" y="196" class="s" text-anchor="middle">450 s</text><line x1="150" y1="176" x2="470" y2="176" class="ax"/><text x="0" y="69" class="t" text-anchor="start">Shard run 1</text><text x="110" y="69" class="s" text-anchor="end">1.59×</text><line x1="185" y1="64" x2="428.9" y2="64" class="n" stroke-width="2"/><circle cx="185" cy="64" r="6" class="a"/><circle cx="428.9" cy="64" r="6" class="b"/><text x="185" y="53" class="s" text-anchor="middle">273 s</text><text x="428.9" y="53" class="s" text-anchor="middle">433 s</text><text x="0" y="111" class="t" text-anchor="start">Shard run 2</text><text x="110" y="111" class="s" text-anchor="end">1.28×</text><line x1="275" y1="106" x2="415.1" y2="106" class="n" stroke-width="2"/><circle cx="275" cy="106" r="6" class="a"/><circle cx="415.1" cy="106" r="6" class="b"/><text x="275" y="95" class="s" text-anchor="middle">332 s</text><text x="415.1" y="95" class="s" text-anchor="middle">424 s</text><text x="0" y="153" class="t" text-anchor="start">Shard run 3</text><text x="110" y="153" class="s" text-anchor="end">1.45×</text><line x1="232.3" y1="148" x2="439.5" y2="148" class="n" stroke-width="2"/><circle cx="232.3" cy="148" r="6" class="a"/><circle cx="439.5" cy="148" r="6" class="b"/><text x="232.3" y="137" class="s" text-anchor="middle">304 s</text><text x="439.5" y="137" class="s" text-anchor="middle">440 s</text></svg><figcaption>The same test shard on the fastest and the slowest tier.</figcaption></figure>
<!-- /fig:shards -->

You pay the same per second whichever tier you get, so the slow tier simply costs more per job. Here's what Cloudflare charges [1]:

| Resource | Price | Billed |
|---|---|---|
| CPU | \$0.00002 per vCPU-second | on active use |
| Memory | \$0.0000025 per GiB-second | while the container runs |
| Disk | \$0.00000007 per GB-second | while the container runs |

For my standard-2 containers (1 vCPU, 6 GiB, 12 GB disk), the shard above costs:

- about **\$0.010** on a fast host (273 s)
- about **\$0.016** on a slow one (433 s)

The money is small. **The waiting is the real cost.** A shard that takes 7 minutes instead of 4.5 holds up the whole PR.

Cloudflare doesn't say which hardware Containers run on, and every container reports just "AMD EPYC". But the three clocks are exactly the base clocks of Cloudflare's last three server generations [2][3][5]:

| My tier | Cloudflare generation | CPU | Base clock |
|---|---|---|---|
| ~2.55 GHz | Gen 12 | EPYC 9684X (Genoa-X) | 2.55 GHz |
| ~2.25 GHz | Gen 13 | EPYC 9965 (Turin) | 2.25 GHz |
| ~2.0 GHz | Gen 11 | EPYC 7713 (Milan) | 2.0 GHz |

A VM's `/proc/cpuinfo` usually shows the nominal clock, not the live one, so a match like this is what I'd expect to see. I can't prove it from inside a container, so treat it as a very likely match rather than a fact.

It also explains the order. Gen 13 is the newest, but it isn't the fastest here: Cloudflare traded cache for cores on it [3], going from 1,152 MB of L3 on the 9684X to 384 MB on the 9965, and a single-threaded test build loves cache. The Gen 11 Milan servers date from 2021 and are simply the oldest. Which one you land on is luck.

## Two hook gotchas

:::warning
The runner executes `.sh` hooks as `bash -e -o pipefail`, and **a hook that exits non-zero fails the job**. Your logging hook can break CI.
:::

Before I fixed it, a container with no `/sys/fs/cgroup/cpu.max` made the start hook exit 1, and that failed the job. Both hooks now start with `set +e +o pipefail`, only do arithmetic on values that match `^[0-9]+$`, and end with `exit 0`. A logging hook has no business failing anything.

The second one is about deploys. The hooks are written out by the entrypoint script rather than copied into the image as separate files. That's because the image tag is a hash of only the Dockerfile and `entrypoint.sh`. A separate hook file wouldn't change the tag, so a deploy would happily keep running the old image with the old hook.

# Takeaways

- **Model runners as a pool**, not as one runner per job. A runner takes whatever matching job is first in line, so gate on supply versus demand.
- **Delete what you mint.** JIT registrations exist before containers do, and nothing cleans them up for you.
- **Log the hardware in CI.** "Sometimes slower" was three CPU tiers I'd never have spotted otherwise.
- **Measure before you tune retries.** Jitter was the textbook fix for the textbook symptom. It spread the retries out and left the waits exactly where they were, because the bottleneck was somewhere else.
- **Find out which limit you're hitting.** "No container instance" is the same error whether you've hit `max_instances`, Cloudflare is short on machines, or the warm pool is empty. The application's `instances` and `health` fields in the Containers API tell you more than the error does.

The queue went from "go make a coffee" to "barely noticeable" for most runs, and I now know the last two minutes are a warm pool of 5, not my Worker. I'll take that.

Thanks for taking the time to read, and stay safe!

- [1] [Cloudflare Containers pricing](https://developers.cloudflare.com/containers/pricing/)
- [2] [Cloudflare's 12th Generation servers — 145% more performant and 63% more efficient](https://blog.cloudflare.com/gen-12-servers)
- [3] [Launching Cloudflare's Gen 13 servers: trading cache for cores for 2x edge compute performance](https://blog.cloudflare.com/gen13-launch/)
- [4] [Containers architecture](https://developers.cloudflare.com/containers/platform-details/architecture/)
- [5] [Epyc processor tables, Wikipedia](https://en.wikipedia.org/wiki/Epyc)
