---
title: "Why My CI Jobs Sat Queued for Up to 32 Minutes on Cloudflare Containers"
published: 2026-12-28
description: "How I cut GitHub Actions queue waits on Cloudflare Containers from up to 32 minutes to seconds: two bugs of mine, and a scheduling policy I never set."
tags: [Cloudflare, CI/CD, DevOps]
category: CI/CD
draft: false
---

I run self-hosted GitHub Actions runners on Cloudflare Containers. For a while, some CI jobs would sit at "Queued" for 8 to 18 minutes, once for 32, before anything happened, while the same runs on other runners started in seconds. Most jobs started fine. The stuck ones were the problem, and nothing was failing. They just… waited.

Most of that wait turned out to be my fault, which is the good news, because my fault is fixable. The last bit wasn't in my code. It took me two wrong guesses (my backstop sweep for stranded jobs, then my retries) to find out it was a Cloudflare setting I'd never touched.

# TL;DR

:::note
- Two bugs were mine: a boot gate (the check that decides whether to start a container) that asked the wrong question, and runner names that collided.
- Fixing them **cut the tail, not the median**. The typical job started in 17–19 s throughout. The p90, the wait that 1 job in 10 goes over, went from nearly 9 minutes to about 2 right after the fixes, and 45 s two weeks later. The worst went from 32 minutes to about 5.
- The leftover wait came from **Cloudflare's `default` scheduling policy**. From what I measured, it kept about 5 instances ready and grew the pool a minute or two after demand showed up (Cloudflare doesn't document the size), so big runs that landed after a quiet spell waited about 2 minutes. Jittered retries didn't move it.
- Switching to the **`durable_object` policy** (in public beta), where each Durable Object starts its own container, took cold starts from a median of 86 s to 0.6 s in a controlled test. In its first 18 hours of real traffic, a quiet holiday stretch, 9 in 10 jobs started within 11 s. In 18 hours of usage data, the cost per minute of job was flat. `default` is deprecated anyway, but switching means a new container application.
:::

<!-- fig:queue -->
<figure class="rq-fig"><svg viewBox="0 0 520 334" role="img" aria-label="Queue wait per job. Before the fixes, Dec 5 to 11, 1,188 jobs: median 19 s, p90 8.8 minutes, max 32 minutes. Right after, Dec 13 to 14, 1,162 jobs: median 18 s, p90 125 s, max 318 s. Two weeks later, Dec 25 to 27, 2,935 jobs: median 17 s, p90 45 s, max 194 s. After the scheduling policy switch, Dec 27 to 28, 608 jobs: median 8 s, p90 11 s, max 52 s."><line x1="150" y1="40" x2="150" y2="304" class="g"/><text x="150" y="324" class="s" text-anchor="start">0 min</text><line x1="238.8" y1="40" x2="238.8" y2="304" class="g"/><text x="238.8" y="324" class="s" text-anchor="middle">8 min</text><line x1="327.5" y1="40" x2="327.5" y2="304" class="g"/><text x="327.5" y="324" class="s" text-anchor="middle">16 min</text><line x1="416.2" y1="40" x2="416.2" y2="304" class="g"/><text x="416.2" y="324" class="s" text-anchor="middle">24 min</text><line x1="505" y1="40" x2="505" y2="304" class="g"/><text x="505" y="324" class="s" text-anchor="end">32 min</text><line x1="150" y1="304" x2="505" y2="304" class="ax"/><circle cx="150" cy="16" r="5" class="a"/><text x="160" y="20" class="s" text-anchor="start">median</text><rect x="220" y="12" width="22" height="8" rx="4" class="a"/><text x="248" y="20" class="s" text-anchor="start">up to p90</text><rect x="330" y="12" width="22" height="8" rx="4" class="a" opacity=".4"/><text x="358" y="20" class="s" text-anchor="start">up to max</text><text x="0" y="72" class="t" text-anchor="start">Before the fixes</text><text x="0" y="89" class="s" text-anchor="start">Dec 5–11 · 1,188 jobs</text><rect x="150" y="64" width="352.8" height="8" rx="4" class="b" opacity=".4"/><rect x="150" y="64" width="97.6" height="8" rx="4" class="b"/><circle cx="153.5" cy="68" r="5" class="b" stroke="var(--card-bg, #fff)" stroke-width="2"/><text x="150" y="92" class="s" text-anchor="start">median 19 s · p90 8.8 min · max 32 min</text><text x="0" y="140" class="t" text-anchor="start">Right after</text><text x="0" y="157" class="s" text-anchor="start">Dec 13–14 · 1,162 jobs</text><rect x="150" y="132" width="58.8" height="8" rx="4" class="a" opacity=".4"/><rect x="150" y="132" width="23.1" height="8" rx="4" class="a"/><circle cx="153.3" cy="136" r="5" class="a" stroke="var(--card-bg, #fff)" stroke-width="2"/><text x="150" y="160" class="s" text-anchor="start">median 18 s · p90 125 s · max 318 s</text><text x="0" y="208" class="t" text-anchor="start">Two weeks later</text><text x="0" y="225" class="s" text-anchor="start">Dec 25–27 · 2,935 jobs</text><rect x="150" y="200" width="35.9" height="8" rx="4" class="a" opacity=".4"/><rect x="150" y="200" width="8.3" height="8" rx="4" class="a"/><circle cx="153.1" cy="204" r="5" class="a" stroke="var(--card-bg, #fff)" stroke-width="2"/><text x="150" y="228" class="s" text-anchor="start">median 17 s · p90 45 s · max 194 s</text><text x="0" y="276" class="t" text-anchor="start">After the switch</text><text x="0" y="293" class="s" text-anchor="start">Dec 27–28 · 608 jobs</text><rect x="150" y="268" width="9.6" height="8" rx="4" class="c" opacity=".4"/><circle cx="151.5" cy="272" r="5" class="c" stroke="var(--card-bg, #fff)" stroke-width="2"/><text x="150" y="296" class="s" text-anchor="start">median 8 s · p90 11 s · max 52 s</text></svg><figcaption>Queue wait per job before the fixes, right after, two weeks later, and after the scheduling policy switch. The fixes shrank the tail; the switch took care of most of the rest.</figcaption></figure>
<!-- /fig:queue -->

# The setup

The whole thing lives in one Worker (I'll call it my runner Worker):

1. GitHub sends the `workflow_job` webhook to the Worker, which drops it on a queue.
2. A queue consumer mints a JIT runner config (GitHub's just-in-time registration for a single-use runner), then starts a container through a Durable Object (DO), the small stateful Worker that owns each container.
3. A cron runs every minute (`"* * * * *"`) as a backstop.
4. Runners are ephemeral: each one takes a single job and exits when it's done.

The relevant bits of `wrangler.jsonc`, as they were for most of this post: the queue consumer ran with `"max_concurrency": 1`, `"max_batch_size": 10` and `"max_retries": 10`, and the containers were `"instance_type": "standard-2"` (1 vCPU, 6 GiB, 12 GB disk) until Dec 21. Since then they've been a custom size with 2 vCPU and the same memory and disk, which is a story for another post. The scheduling policy changed too, and that's the end of this one.

On paper, one webhook, one runner, one job. That last assumption is where it went wrong.

# Bug 1: runners are fungible

Here's the thing I had wrong in my head. **A runner takes any queued job with its label, not the job it was minted for.** You mint a runner "for" job A, but if job B with the same label is queued, the runner may well pick up B instead. GitHub doesn't care about your intentions.

My old boot gate re-checked "is MY job still queued?" before booting a container. If another runner had already grabbed that job, the gate decided the boot wasn't needed and skipped it. Meanwhile, the sibling job that the *other* runner was meant for now had nobody coming for it, and it sat there until a slow sweep eventually noticed.

On a 12-job fan-out, that's how jobs ended up waiting minutes for a runner nobody had booted.

<!-- fig:fungible -->
<figure class="rq-fig"><style>
.rq-fig{margin:1.5rem 0;--rq-a:#257de0;--rq-b:#f47230;--rq-c:#1e9e5a}
.dark .rq-fig{--rq-a:#338ced;--rq-b:#e76624;--rq-c:#34b46e}
.rq-fig svg{display:block;width:100%;height:auto;max-width:520px;margin:0 auto;font-family:inherit;color:inherit}
.rq-fig figcaption{text-align:center;font-size:.85rem;opacity:.7;margin-top:.5rem}
.rq-fig .t{fill:currentColor;font-size:14px}
.rq-fig .s{fill:currentColor;font-size:12.5px;opacity:.72}
.rq-fig .g{stroke:currentColor;stroke-opacity:.14;stroke-width:1}
.rq-fig .ax{stroke:currentColor;stroke-opacity:.35;stroke-width:1}
.rq-fig .a{fill:var(--rq-a)} .rq-fig .b{fill:var(--rq-b)} .rq-fig .c{fill:var(--rq-c)}
.rq-fig .la{stroke:var(--rq-a)} .rq-fig .lb{stroke:var(--rq-b)}
.rq-fig .n{stroke:currentColor;stroke-opacity:.45;fill:none}
.rq-fig .box{fill:currentColor;fill-opacity:.05;stroke:currentColor;stroke-opacity:.35}
</style><svg viewBox="0 0 520 200" role="img" aria-label="Diagram: the runner minted for job A takes job B instead. The gate for B's runner sees B is no longer queued and skips the boot, so job A is left with no runner until the sweep finds it."><defs><marker id="rq-arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0L10,5L0,10z" fill="currentColor" fill-opacity=".6"/></marker></defs><text x="60" y="18" class="s" text-anchor="middle">Queued jobs</text><text x="420" y="18" class="s" text-anchor="middle">Runners</text><rect x="10" y="34" width="100" height="40" rx="6" fill="none" class="lb" stroke-width="2"/><text x="60" y="59" class="t" text-anchor="middle">job A</text><rect x="10" y="114" width="100" height="40" rx="6" class="box"/><text x="60" y="139" class="t" text-anchor="middle">job B</text><rect x="330" y="34" width="180" height="40" rx="6" fill="none" class="la" stroke-width="2"/><text x="420" y="59" class="t" text-anchor="middle">runner minted for A</text><rect x="330" y="114" width="180" height="40" rx="6" fill="none" class="n" stroke-dasharray="5 4"/><text x="420" y="139" class="t" text-anchor="middle">runner for B: skipped</text><path d="M330,62 C250,70 190,128 112,134" fill="none" class="la" stroke-width="2" marker-end="url(#rq-arr)"/><text x="338" y="92" class="s" text-anchor="start">1. takes a queued job: B</text><text x="420" y="174" class="s" text-anchor="middle">2. gate: "is B still queued?"</text><text x="420" y="191" class="s" text-anchor="middle">no, so it skips the boot</text><text x="122" y="50" class="s" text-anchor="start">3. A has no runner</text><text x="122" y="65" class="s" text-anchor="start">until the sweep</text></svg><figcaption>The old gate: one runner per job, until a runner picks up somebody else's job.</figcaption></figure>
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
- A daily reaper at 03\:00 UTC deletes whatever is left.

The first reaper run deleted **140 dead registrations** (71 + 60 + 5 + 2 + 2 across five repos) and reported `left: 0` in every one. I had been minting litter without noticing.

# The numbers after the fixes

For the rest of the day the gate and name fixes went out (Dec 12): 132 jobs, **median wait 14 s**, p90 135 s, max 191 s. A runner comes online 4 to 23 s after it's minted.

Wait, here and everywhere below, is the time from GitHub creating a job to the job starting, as GitHub reports it, for jobs on my containers. Over a longer stretch, the fixes cut the tail, not the median:

| | Jobs | Median | p90 | Max |
|---|---|---|---|---|
| Before the fixes (Dec 5–11) | 1,188 | 19 s | 528 s | 1,908 s |
| Right after (Dec 13–14) | 1,162 | 18 s | 125 s | 318 s |
| Two weeks later (Dec 25–27) | 2,935 | 17 s | 45 s | 194 s |

More load can keep the pool warm, so is the drop just load? Not right after the fixes. Take the big runs, the ones that start 10 or more jobs at once, that had the system nearly to themselves (fewer than 5 other jobs queued within 5 minutes either side). Their p90 was 556 s before the fixes, 123 s on Dec 13–14 and 112 s on Dec 15–21.

The last row also has more load, the 2 vCPU runners and a Dec 25 fix to the pool check (a second read to confirm a shortage before booting) in it, so I'm not crediting it to any one thing.

The typical job always started in seconds. What the fixes removed was the multi-minute stalls, and that's the payoff. But the p90 still bugged me. Big runs still had a tail of about 2 minutes, and I assumed it was something else of mine — the sweep, probably.

# The turning point: actually reading the logs

So I went and read the Worker logs for a big run instead of guessing. This line, repeated dozens of times:

```text
There is no container instance that can be provided to this Durable Object, try again later
```

Here's a 12-job run. All 12 jobs were queued at 17\:41\:40. Four containers were placed within 25 seconds. The rest came in two waves, at 17\:43\:07 and 17\:44\:04. A run from another repo, queued at 17\:42\:15, got nothing placed at all until 17\:43\:34.

<!-- fig:timeline -->
<figure class="rq-fig"><svg viewBox="0 0 520 214" role="img" aria-label="Timeline: a 12-job run queued all its jobs at 17:41:40, placed 4 within 25 seconds, then the rest in two waves at 17:43:07 and 17:44:04. A second run from another repo queued at 17:42:15 and nothing was placed until 17:43:34."><line x1="130" y1="20" x2="130" y2="186" class="g"/><line x1="192.5" y1="20" x2="192.5" y2="186" class="g"/><line x1="255" y1="20" x2="255" y2="186" class="g"/><line x1="317.5" y1="20" x2="317.5" y2="186" class="g"/><line x1="380" y1="20" x2="380" y2="186" class="g"/><line x1="442.5" y1="20" x2="442.5" y2="186" class="g"/><line x1="505" y1="20" x2="505" y2="186" class="g"/><text x="192.5" y="206" class="s" text-anchor="middle">17:42</text><text x="317.5" y="206" class="s" text-anchor="middle">17:43</text><text x="442.5" y="206" class="s" text-anchor="middle">17:44</text><line x1="130" y1="186" x2="505" y2="186" class="ax"/><text x="0" y="74" class="t" text-anchor="start">Big run</text><text x="0" y="91" class="s" text-anchor="start">12 jobs</text><line x1="150.8" y1="70" x2="450.8" y2="70" class="n" stroke-dasharray="3 4"/><rect x="150.8" y="63" width="52.1" height="14" rx="4" class="a"/><text x="150.8" y="54" class="s" text-anchor="start">all queued 17:41:40</text><text x="150.8" y="95" class="s" text-anchor="start">4 placed ≤ 25 s</text><rect x="329.1" y="59" width="6" height="22" rx="3" class="a"/><text x="332.1" y="95" class="s" text-anchor="middle">17:43:07</text><rect x="447.8" y="59" width="6" height="22" rx="3" class="a"/><text x="450.8" y="95" class="s" text-anchor="middle">17:44:04</text><text x="0" y="149" class="t" text-anchor="start">Second run</text><text x="0" y="166" class="s" text-anchor="start">other repo</text><line x1="223.8" y1="145" x2="388.3" y2="145" class="n" stroke-dasharray="3 4"/><circle cx="223.8" cy="145" r="5" fill="none" class="lb" stroke-width="2"/><text x="223.8" y="170" class="s" text-anchor="middle">queued 17:42:15</text><rect x="385.3" y="134" width="6" height="22" rx="3" class="a"/><text x="388.3" y="170" class="s" text-anchor="middle">first placed 17:43:34</text><text x="306" y="131" class="s" text-anchor="middle">nothing placed</text></svg><figcaption>Two real runs from the Worker logs. Blue marks are container placements; dashed lines are jobs waiting for capacity.</figcaption></figure>
<!-- /fig:timeline -->

That's not my sweep. **Cloudflare refused the placement**, again and again, and when capacity did appear, my retries all arrived together, in two waves. Why it refused is the next question.

## Whose limit, though?

That error is less specific than it looks. The `@cloudflare/containers` library's own message for it says it's "likely because you have reached your max concurrent instance count (set in wrangler config) or are you currently provisioning the Container" [1]. The first half meant `"max_instances": 50` for me. A big run is 12–13 jobs plus whatever else happens to be running, nowhere near 50. "Cloudflare is out of machines" didn't fit either: the misses came in the same shape every time.

The Containers API had a better answer. My container application reported this:

```text
max_instances: 50
instances: 5
health.instances: active 1, healthy 4
```

The API describes `instances` as "the initial number of deployments to create" [2], and it isn't fixed. I caught it at 20 one morning and back at 5 ten minutes later, and at 26 on a busy day, with no deploy or config change from me in between. So as far as I can tell, about 5 is a floor. Cloudflare keeps that many prepared while I'm quiet and grows the pool once demand shows up, a minute or two later. A big run takes the prepared ones in its first 20 seconds, and the rest wait for the pool to catch up.

At this point it was a likely explanation, not a proven one. Cloudflare's docs only say it "prepares capacity for new instances" [3], not how many, and I couldn't find a documented way to ask for more.

One more clue: I never set `scheduling_policy`, so my app ran on the `default` policy. Cloudflare's docs describe that as the Containers scheduler maintaining "the requested number of instances" [4], which sounded a lot like the pool I was seeing. `default` is also deprecated now, in favour of `durable_object`, where each Durable Object starts its own instance [5]. I'll come back to that.

## Quiet is slow

That has a fun consequence: the slowest big runs are the ones that land when nothing else is happening. Here are the late jobs in big runs, the second half to start (7th to 12th), split by how many container jobs had started in the 10 minutes before. The two blue periods are either side of that Dec 25 pool-check fix:

<!-- fig:quiet -->
<figure class="rq-fig"><svg viewBox="0 0 520 284" role="img" aria-label="Median wait of the late jobs in big runs, by how many container jobs started in the previous 10 minutes. Under 10 jobs: 121 s on Dec 21 to 25, 98 s on Dec 25 to 27, 11 s after the scheduling policy switch. 10 to 24 jobs: 66 s, 22 s and 10 s. 25 or more: 24 s, 20 s and 10 s."><rect x="150" y="10" width="22" height="10" rx="3" class="a" opacity=".45"/><text x="178" y="20" class="s" text-anchor="start">Dec 21–25</text><rect x="262" y="10" width="22" height="10" rx="3" class="a"/><text x="290" y="20" class="s" text-anchor="start">Dec 25–27</text><rect x="374" y="10" width="22" height="10" rx="3" class="c"/><text x="402" y="20" class="s" text-anchor="start">After the switch</text><line x1="150" y1="40" x2="150" y2="256" class="g"/><text x="150" y="274" class="s" text-anchor="start">0 s</text><line x1="221" y1="40" x2="221" y2="256" class="g"/><text x="221" y="274" class="s" text-anchor="middle">30 s</text><line x1="292" y1="40" x2="292" y2="256" class="g"/><text x="292" y="274" class="s" text-anchor="middle">60 s</text><line x1="363" y1="40" x2="363" y2="256" class="g"/><text x="363" y="274" class="s" text-anchor="middle">90 s</text><line x1="434" y1="40" x2="434" y2="256" class="g"/><text x="434" y="274" class="s" text-anchor="middle">120 s</text><line x1="505" y1="40" x2="505" y2="256" class="g"/><text x="505" y="274" class="s" text-anchor="end">150 s</text><line x1="150" y1="256" x2="505" y2="256" class="ax"/><text x="0" y="60" class="t" text-anchor="start">Quiet</text><text x="0" y="77" class="s" text-anchor="start">under 10 jobs</text><rect x="150" y="48" width="286.4" height="11" rx="3" class="a" opacity=".45"/><text x="442.4" y="58" class="s" text-anchor="start">121 s</text><rect x="150" y="63" width="231.9" height="11" rx="3" class="a"/><text x="387.9" y="73" class="s" text-anchor="start">98 s</text><rect x="150" y="78" width="26.0" height="11" rx="3" class="c"/><text x="182.0" y="88" class="s" text-anchor="start">11 s</text><text x="0" y="132" class="t" text-anchor="start">Moderate</text><text x="0" y="149" class="s" text-anchor="start">10–24 jobs</text><rect x="150" y="120" width="156.2" height="11" rx="3" class="a" opacity=".45"/><text x="312.2" y="130" class="s" text-anchor="start">66 s</text><rect x="150" y="135" width="52.1" height="11" rx="3" class="a"/><text x="208.1" y="145" class="s" text-anchor="start">22 s</text><rect x="150" y="150" width="23.7" height="11" rx="3" class="c"/><text x="179.7" y="160" class="s" text-anchor="start">10 s</text><text x="0" y="204" class="t" text-anchor="start">Busy</text><text x="0" y="221" class="s" text-anchor="start">25 or more</text><rect x="150" y="192" width="56.8" height="11" rx="3" class="a" opacity=".45"/><text x="212.8" y="202" class="s" text-anchor="start">24 s</text><rect x="150" y="207" width="47.3" height="11" rx="3" class="a"/><text x="203.3" y="217" class="s" text-anchor="start">20 s</text><rect x="150" y="222" width="23.7" height="11" rx="3" class="c"/><text x="179.7" y="232" class="s" text-anchor="start">10 s</text></svg><figcaption>Median wait of the late jobs in big runs, by how many container jobs started in the 10 minutes before. The blue bars are 114 to 240 jobs each; the green ones, from the first 18 hours after the switch at the end of this post, are 12 to 48.</figcaption></figure>
<!-- /fig:quiet -->

On a busy afternoon the pool was already big and a 12-job run barely queued. The first push after a quiet spell paid the full scale-up.

# Jitter: right idea, no win

The waves looked like they had an obvious cause. My retry delay was a pure function of the attempt number, so a burst of failures retried in lockstep and asked for capacity all at once. A classic thundering herd.

So I added jitter: each retry delay is now the base delay (15, 30, 60, 120, 240, then capped at 300 s) times a random ×0.5 to ×1.5.

And it works, in the logs: 241 retries, spread out from 8 to 45 seconds instead of bunched up.

The wait times didn't care. Jitter went out the same evening as the fixes, so the Dec 13–14 row above already has it. In its first day, over 587 jobs: median 18 s, p90 125 s, max 212 s. Basically the same as the hours before it. Big runs (12–13 jobs) still showed about 6 jobs starting within 20 seconds and the rest at 100–145 s.

Two reasons, as far as I can tell:

1. **The pool grew in chunks**, roughly 5 or 6 at a time from what I saw. Spreading my requests out doesn't help if there's nothing to place them on until the next chunk is ready.
2. **My consumer runs one batch at a time** (`max_concurrency: 1`), and it has to: the pool gate compares queued jobs with idle and booting runners, and two batches running at once would both see the same shortage and boot twice. Retries that come due *during* a batch all get delivered together in the next one. The jitter is real, and then the batching squashes it back down.

My favourite example: 7 boots landed in the same second, 10\:36\:37, even though their delays were nicely spread out. That's the batching.

<!-- fig:batching -->
<figure class="rq-fig"><svg viewBox="0 0 520 200" role="img" aria-label="Schematic: seven retries come due at different times while the consumer is busy with one batch. All seven are delivered together when the next batch starts."><text x="0" y="40" class="t" text-anchor="start">Retry due</text><text x="0" y="57" class="s" text-anchor="start">(jittered)</text><text x="0" y="108" class="t" text-anchor="start">Consumer</text><text x="0" y="125" class="s" text-anchor="start">batch running</text><text x="0" y="176" class="t" text-anchor="start">Delivered</text><line x1="140" y1="36" x2="505" y2="36" class="g"/><line x1="140" y1="172" x2="505" y2="172" class="g"/><rect x="140" y="104" width="324" height="12" rx="4" fill="currentColor" fill-opacity=".18"/><text x="305" y="98" class="s" text-anchor="middle">one batch at a time (max_concurrency: 1)</text><path d="M150,42 C150,120 470,110 470,158" fill="none" class="la" stroke-opacity=".35"/><circle cx="150" cy="36" r="5" class="a"/><path d="M190,42 C190,120 470,110 470,158" fill="none" class="la" stroke-opacity=".35"/><circle cx="190" cy="36" r="5" class="a"/><path d="M235,42 C235,120 470,110 470,158" fill="none" class="la" stroke-opacity=".35"/><circle cx="235" cy="36" r="5" class="a"/><path d="M268,42 C268,120 470,110 470,158" fill="none" class="la" stroke-opacity=".35"/><circle cx="268" cy="36" r="5" class="a"/><path d="M310,42 C310,120 470,110 470,158" fill="none" class="la" stroke-opacity=".35"/><circle cx="310" cy="36" r="5" class="a"/><path d="M352,42 C352,120 470,110 470,158" fill="none" class="la" stroke-opacity=".35"/><circle cx="352" cy="36" r="5" class="a"/><path d="M395,42 C395,120 470,110 470,158" fill="none" class="la" stroke-opacity=".35"/><circle cx="395" cy="36" r="5" class="a"/><rect x="462" y="158" width="16" height="28" rx="4" class="a"/><text x="456" y="192" class="s" text-anchor="end">all 7 in the next batch</text><text x="505" y="20" class="s" text-anchor="end">time →</text></svg><figcaption>Schematic, not to scale: retries spread out, then land together in the next batch.</figcaption></figure>
<!-- /fig:batching -->

On the upside, the retries cost no container time: a failed placement never starts a container, so there's nothing to bill. And about a third of big runs started entirely within 25 seconds — mostly the ones that arrived while the pool was already big.

So I'm keeping the jitter. It's the right thing to do and it's free. It just isn't the fix, because the thing it fixes isn't the bottleneck.

# The fix was a scheduling policy

So I went back to that clue. The `default` policy keeps a pool. `durable_object` doesn't: each Durable Object starts its own container when asked. Switching isn't a flag, though. The policy is fixed when an application is created, so it meant a new container application, a new Durable Object class, and a cap of my own, because `durable_object` has no `max_instances` (running instances still count toward account limits [5]). Cloudflare has a migration guide for all of this [6]. My cap of 50 now lives in a separate Durable Object that hands out slots.

Before switching, I tested both side by side. A test Worker started 13 containers at once on each policy, waited, and did it again. Each start is timed from the start call until a tiny HTTP server inside the container answers, the same way on both, so it's placement and boot, not a full runner coming online. Warm, with rounds about 4.5 minutes apart, both were fast: a median start of 0.8 s on `default` and 0.6 s on `durable_object`. Then I let them sit for 21 quiet minutes before each round:

| After 21 quiet minutes, 39 starts each | `default` | `durable_object` |
|---|---|---|
| Median start | 86 s | 0.6 s |
| Slowest | 109 s | 1.3 s |
| Starts over 10 s | 24 | 0 |

On `default`, every cold round looked the same: 5 starts within a second and a half, and 8 waiting 67 to 109 s. That's the floor of 5 from earlier, reproduced on demand. On `durable_object`, the quiet made no difference.

<!-- fig:cold -->
<figure class="rq-fig"><svg viewBox="0 0 520 232" role="img" aria-label="Every container start from three cold rounds of 13, after 21 quiet minutes each. On the default policy, each round started 5 containers within 1.5 s and the other 8 after 67 to 109 s: median 86 s. On the durable_object policy, all 39 started within 1.3 s: median 0.6 s."><line x1="150" y1="34" x2="150" y2="200" class="g"/><text x="150" y="218" class="s" text-anchor="start">0 s</text><line x1="238.75" y1="34" x2="238.75" y2="200" class="g"/><text x="238.75" y="218" class="s" text-anchor="middle">30 s</text><line x1="327.5" y1="34" x2="327.5" y2="200" class="g"/><text x="327.5" y="218" class="s" text-anchor="middle">60 s</text><line x1="416.25" y1="34" x2="416.25" y2="200" class="g"/><text x="416.25" y="218" class="s" text-anchor="middle">90 s</text><line x1="505" y1="34" x2="505" y2="200" class="g"/><text x="505" y="218" class="s" text-anchor="end">120 s</text><line x1="150" y1="200" x2="505" y2="200" class="ax"/><text x="0" y="60" class="t" text-anchor="start">default</text><text x="0" y="77" class="s" text-anchor="start">median 86 s</text><circle cx="152.3" cy="42" r="4" class="b" opacity=".75"/><circle cx="152.3" cy="42" r="4" class="b" opacity=".75"/><circle cx="152.4" cy="42" r="4" class="b" opacity=".75"/><circle cx="152.4" cy="42" r="4" class="b" opacity=".75"/><circle cx="153.8" cy="42" r="4" class="b" opacity=".75"/><circle cx="348.1" cy="42" r="4" class="b" opacity=".75"/><circle cx="391.0" cy="42" r="4" class="b" opacity=".75"/><circle cx="421.3" cy="42" r="4" class="b" opacity=".75"/><circle cx="424.4" cy="42" r="4" class="b" opacity=".75"/><circle cx="469.0" cy="42" r="4" class="b" opacity=".75"/><circle cx="469.2" cy="42" r="4" class="b" opacity=".75"/><circle cx="469.6" cy="42" r="4" class="b" opacity=".75"/><circle cx="470.8" cy="42" r="4" class="b" opacity=".75"/><circle cx="152.2" cy="56" r="4" class="b" opacity=".75"/><circle cx="152.5" cy="56" r="4" class="b" opacity=".75"/><circle cx="152.6" cy="56" r="4" class="b" opacity=".75"/><circle cx="152.9" cy="56" r="4" class="b" opacity=".75"/><circle cx="154.0" cy="56" r="4" class="b" opacity=".75"/><circle cx="378.9" cy="56" r="4" class="b" opacity=".75"/><circle cx="380.2" cy="56" r="4" class="b" opacity=".75"/><circle cx="465.8" cy="56" r="4" class="b" opacity=".75"/><circle cx="466.9" cy="56" r="4" class="b" opacity=".75"/><circle cx="469.7" cy="56" r="4" class="b" opacity=".75"/><circle cx="471.4" cy="56" r="4" class="b" opacity=".75"/><circle cx="471.4" cy="56" r="4" class="b" opacity=".75"/><circle cx="472.9" cy="56" r="4" class="b" opacity=".75"/><circle cx="152.4" cy="70" r="4" class="b" opacity=".75"/><circle cx="152.5" cy="70" r="4" class="b" opacity=".75"/><circle cx="152.7" cy="70" r="4" class="b" opacity=".75"/><circle cx="153.8" cy="70" r="4" class="b" opacity=".75"/><circle cx="154.5" cy="70" r="4" class="b" opacity=".75"/><circle cx="405.7" cy="70" r="4" class="b" opacity=".75"/><circle cx="426.5" cy="70" r="4" class="b" opacity=".75"/><circle cx="428.7" cy="70" r="4" class="b" opacity=".75"/><circle cx="440.1" cy="70" r="4" class="b" opacity=".75"/><circle cx="460.0" cy="70" r="4" class="b" opacity=".75"/><circle cx="467.3" cy="70" r="4" class="b" opacity=".75"/><circle cx="467.5" cy="70" r="4" class="b" opacity=".75"/><circle cx="470.7" cy="70" r="4" class="b" opacity=".75"/><text x="0" y="146" class="t" text-anchor="start">durable_object</text><text x="0" y="163" class="s" text-anchor="start">median 0.6 s</text><circle cx="151.7" cy="128" r="4" class="c" opacity=".75"/><circle cx="151.7" cy="128" r="4" class="c" opacity=".75"/><circle cx="151.7" cy="128" r="4" class="c" opacity=".75"/><circle cx="151.7" cy="128" r="4" class="c" opacity=".75"/><circle cx="151.7" cy="128" r="4" class="c" opacity=".75"/><circle cx="151.7" cy="128" r="4" class="c" opacity=".75"/><circle cx="151.7" cy="128" r="4" class="c" opacity=".75"/><circle cx="151.7" cy="128" r="4" class="c" opacity=".75"/><circle cx="151.8" cy="128" r="4" class="c" opacity=".75"/><circle cx="151.8" cy="128" r="4" class="c" opacity=".75"/><circle cx="151.8" cy="128" r="4" class="c" opacity=".75"/><circle cx="151.8" cy="128" r="4" class="c" opacity=".75"/><circle cx="151.9" cy="128" r="4" class="c" opacity=".75"/><circle cx="151.7" cy="142" r="4" class="c" opacity=".75"/><circle cx="151.8" cy="142" r="4" class="c" opacity=".75"/><circle cx="151.8" cy="142" r="4" class="c" opacity=".75"/><circle cx="151.8" cy="142" r="4" class="c" opacity=".75"/><circle cx="151.8" cy="142" r="4" class="c" opacity=".75"/><circle cx="151.8" cy="142" r="4" class="c" opacity=".75"/><circle cx="151.9" cy="142" r="4" class="c" opacity=".75"/><circle cx="152.2" cy="142" r="4" class="c" opacity=".75"/><circle cx="152.2" cy="142" r="4" class="c" opacity=".75"/><circle cx="152.2" cy="142" r="4" class="c" opacity=".75"/><circle cx="152.3" cy="142" r="4" class="c" opacity=".75"/><circle cx="152.3" cy="142" r="4" class="c" opacity=".75"/><circle cx="153.2" cy="142" r="4" class="c" opacity=".75"/><circle cx="151.7" cy="156" r="4" class="c" opacity=".75"/><circle cx="151.7" cy="156" r="4" class="c" opacity=".75"/><circle cx="151.8" cy="156" r="4" class="c" opacity=".75"/><circle cx="151.8" cy="156" r="4" class="c" opacity=".75"/><circle cx="151.8" cy="156" r="4" class="c" opacity=".75"/><circle cx="151.8" cy="156" r="4" class="c" opacity=".75"/><circle cx="151.9" cy="156" r="4" class="c" opacity=".75"/><circle cx="152.0" cy="156" r="4" class="c" opacity=".75"/><circle cx="152.3" cy="156" r="4" class="c" opacity=".75"/><circle cx="153.4" cy="156" r="4" class="c" opacity=".75"/><circle cx="153.7" cy="156" r="4" class="c" opacity=".75"/><circle cx="153.8" cy="156" r="4" class="c" opacity=".75"/><circle cx="153.9" cy="156" r="4" class="c" opacity=".75"/><text x="162" y="24" class="s" text-anchor="start">5 per round start at once</text><text x="410" y="24" class="s" text-anchor="middle">8 per round wait</text><text x="162" y="172" class="s" text-anchor="start">all 13, every round</text></svg><figcaption>Every start from the three cold rounds, one row per round. On <code>default</code>, 5 start at once and 8 wait; on <code>durable_object</code>, the quiet makes no difference.</figcaption></figure>
<!-- /fig:cold -->

One cost: the first starts on a brand-new application took 14–19 s, and the first real jobs after the switch waited 37–45 s. That looks like the image being loaded for the first time, and it was gone after the first burst.

Then real traffic. In the first 18 hours after the switch, from 17\:07 UTC on Dec 27 to 11\:04 the next morning, 608 jobs ran on it:

| | Jobs | Median | p90 | Max |
|---|---|---|---|---|
| Two weeks after the fixes (Dec 25–27) | 2,935 | 17 s | 45 s | 194 s |
| After the switch (Dec 27–28) | 608 | 8 s | 11 s | 52 s |

Part of the drop in the median is the dispatch change below, which landed the same day. Most of the quiet-spell gain is the policy, though. The dispatch change cut the batch wait from 5 s to 1 s and registered runners in parallel instead of about a second each, which saves at most about 13 s for the last job in a batch. The late jobs in big runs that landed after a quiet 10 minutes now wait a median of 11 s, down from 98 s (the green bars in the quiet chart). Five big runs had the system to themselves, by the same test as earlier (fewer than 5 other jobs within 5 minutes). Their jobs waited a median of 10 s, against 84 s for the six like them in the two days before.

The slowest of the five was the first run of the morning, after 9 and a half hours with no jobs at all. Every job in it waited 22–37 s, all of them about the same, not the old 5 fast and the rest stuck. That looks like the image load again, this time after a long idle. It's one morning, so it's a data point, not a pattern yet.

It isn't all instant, either. In a few 12-job bursts, 3 to 5 jobs still waited 20–50 s, with the system well under my cap of 50. I haven't dug into that yet. It's also a quiet holiday week, so I'll keep watching it.

I also made the dispatch a little faster on the same day. The queue now waits at most a second to fill a batch (`"max_batch_timeout": 1`), and the fresh jobs in one batch are registered and started in parallel. Pool checks still run one at a time.

## What it costs

Nothing extra, as far as I can measure. Containers bill for every 10 ms an instance is actually running [7], the same on both policies, so the question is whether either one keeps containers running longer. Cloudflare's GraphQL Analytics API has allocated memory, disk and CPU-seconds per container application per hour (`containersUsageAdaptiveGroups`), so I compared the old application's last two days with the new one's first 18 hours. Usage comes in whole hours, so the job counts differ slightly from the tables above:

| | `default` (Dec 25–27) | `durable_object` (Dec 27–28) |
|---|---|---|
| Jobs | 2,861 | 606 |
| Container time beyond the job itself | 9.0 s per job | 4.7 s per job |
| Container time ÷ job time | 1.07 | 1.05 |
| Cost per minute of job, at list prices | \$0.0028 | \$0.0028 |

The cost per job dropped too, from \$0.0060 to \$0.0045, but that's the job mix: the average job ran 128 s before and 98 s after. Per minute of job, it's flat.

Two things I expected to show up didn't. The warm pool on `default` never made it onto the bill: hours with no jobs have no usage at all. Cloudflare says so too: "You are only charged for actively running instances, not for prepared images that are not running" [3]. And the slot counter, the extra Durable Object that holds my cap of 50, takes two requests per job, about 1,200 over those 18 hours and 38 s of wall time in total. At Durable Objects' prices, that rounds to zero.

# Takeaways

- **Model runners as a pool**, not as one runner per job. A runner takes whatever matching job GitHub hands it, so gate on supply versus demand.
- **Delete what you mint.** JIT registrations exist before containers do, and nothing cleans them up for you.
- **Measure before you tune retries.** Jitter was the textbook fix for the textbook symptom. It spread the retries out and left the waits roughly where they were, because the bottleneck was somewhere else.
- **Find out which limit you're hitting.** "No container instance" is the same error whether you've hit `max_instances`, Cloudflare is short on machines, or the warm pool is empty. The application's `instances` and `health` fields in the Containers API tell you more than the error does.
- **Check your scheduling policy, and test cold.** On `default`, Cloudflare holds a small pool for you and grows it late. Warm, the two policies looked identical. The difference only showed after 21 quiet minutes.

The queue went from "go make a coffee" to "barely noticeable", and the last two minutes turned out not to be something I had to live with. It was a setting I'd never touched. I'll take that.

Thanks for taking the time to read, and stay safe!

- [1] [`@cloudflare/containers` source, `container.ts`](https://github.com/cloudflare/containers/blob/a17055ca4f64b8f7fea6dfaa62dfb2c06a954a2b/src/lib/container.ts#L1187)
- [2] [Containers API: create an application](https://developers.cloudflare.com/api/resources/containers/subresources/applications/methods/create/)
- [3] [Containers architecture](https://developers.cloudflare.com/containers/platform-details/architecture/)
- [4] [Wrangler containers commands](https://developers.cloudflare.com/workers/wrangler/commands/containers/)
- [5] [Scheduling policies](https://developers.cloudflare.com/containers/configuration/scheduling-policy/)
- [6] [Migrate to the Durable Object scheduling policy](https://developers.cloudflare.com/containers/guides/migrate-to-durable-object-scheduling-policy/)
- [7] [Containers pricing](https://developers.cloudflare.com/containers/platform/pricing/)
