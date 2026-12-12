---
title: "From 2 Seconds to 170 ms: Turning a HomePod mini Into a Real Linux Speaker"
published: 2026-12-12
description: "How I made a HomePod mini a normal PipeWire speaker on Linux over AirPlay 2 and, with an AI agent, cut the audio delay from 2 seconds to about 170 ms."
tags: [Linux, AI, Hardware]
category: Linux
draft: true
---

It started as a shopping question. I wanted one speaker that works with my Linux desktop *and* my Apple devices, and I had my eye on a Sonos Roam 2. The one requirement I wouldn't bend on: the delay had to be close to zero, because I watch video on that desktop, and a voice that arrives after the lips have moved drives me up the wall.

I never bought the speaker. The HomePod mini already sitting on my desk does the job now, at about 170 ms, with a volume slider that actually works. Getting there took a wall of white noise, a bug that only showed up after 20 seconds, and an AI agent that quietly started listening through my webcam.

# TL;DR

:::note
No new speaker needed. A HomePod mini works as a normal sound output on Linux, next to all my Apple devices, at **about 170 ms delay**, and the system volume slider controls the HomePod. It's a small Python script running in the background. If you just want it working, grab it from [the gist](https://gist.github.com/ddulic/ac1139d49fc9a96b4e4a19527c024ada) or [jump to the setup](#set-it-up-yourself).
:::

# The speaker I didn't buy

So, can a Sonos Roam 2 easily connect to Linux, iPadOS, iOS and Mac? The answer was "sort of". Bluetooth works with all of them, but on Fedora you often end up with the lower-quality codec (the better one is left out for patent reasons). Wi-Fi means AirPlay 2, which is great from Apple devices and a pile of workarounds from Linux.

Which raised the better question: can I get the HomePod mini I *already own* to work on Linux?

The catch is that the HomePod mini has no Bluetooth audio — AirPlay is the only way in, and Linux doesn't speak AirPlay 2 out of the box. And AirPlay is built around a big buffer. Apple devices hide that delay by holding the video back to match the audio. Linux can't do that trick, so whatever delay the stream has, you see it.

So the real question was how low the delay could go.

# Getting any sound at all

Linux's sound system (PipeWire) can already send audio to AirPlay speakers, and it found the HomePod straight away. I picked it, played something… and nothing. The HomePod was saying hello and then refusing to play, because it only accepts senders that do the newer AirPlay 2 handshake.

A Python library called [pyatv](https://pyatv.dev) does that handshake, and with it came the first beep. (I can't tell you how good a single beep can sound.) A bit more work turned the beep into a proper "HomePod (AirPlay)" output in the sound settings, like any other speaker.

I picked it, played a video, and got loud, harsh white noise.

AirPlay expects the audio bytes in the opposite order to what Linux hands out. Swap them and it's music; don't, and it's static. The bit that bugs me is that our delay tests had *passed* with the static — a loud garbled chirp is still easy to find in a recording. The number looked fine, the sound was rubbish. Lesson learned: check what it sounds like, not just how fast it is.

# How I got the delay from 2 seconds to 170 ms

This is the main event. Every number below is the real time from "play" to sound coming out of the speaker, measured several times per setting (how we measured is its own story, [further down](#how-we-measured)).

## ⏱ ~2 s — the starting point

Sound worked, with a 2 second delay. Fine for music, useless for video. Two things were to blame: pyatv tells the HomePod to keep a 1.5 second safety buffer, and our first version also compressed the audio and decompressed it again on the way, which adds its own wait.

## ⏱ 2 s → 520 ms — cut out the middleman

Send the raw audio straight in, no compressing, and tell the HomePod to keep a 250 ms buffer instead of 1.5 s. **About 520 ms.** Under a second already. I was quite pleased with myself. Then we tried to go lower.

## ⏱ 280–460 ms — hitting a wall

Making the buffer smaller (100 ms, then 30 ms) should have taken another 200 ms off. It barely moved anything. Something else was setting a floor.

## ⏱ 350–410 ms → 207–258 ms — the hidden number

Digging through pyatv's code, the agent found a second setting: when the stream starts, pyatv tells the HomePod "this needs at least 250 ms of buffer", and the HomePod believes it. Our smaller buffer never stood a chance — the floor was self-inflicted. Lower that announcement too, and the delay nearly halved.

…for about 20 seconds.

## The twist — works for 20 seconds, then falls apart

After 15–20 seconds of perfect audio it would collapse, with delays jumping to 1–3 seconds and audible dropouts. (I suggested turning the HomePod up to 60% to make the test chirp easier to hear, which is what made it obvious these were real dropouts and not a measuring glitch.)

The cause: whenever the desktop audio arrived a few milliseconds late, the script *waited* for it. Each wait made everything after it a little late too. With a big buffer nobody notices. With a tiny one, the lateness piles up until the HomePod runs dry.

## ⏱ 247–255 ms, rock solid — never wait

The script now never waits for long. It keeps a tiny reserve of audio, fills the odd short gap with a few milliseconds of silence, and throws away audio that piles up. A few milliseconds of silence is inaudible; a pile-up of lateness is not. **247–255 ms, 10 out of 10 readings.**

## ⏱ 167–175 ms — the floor

With the timing fixed, the buffers could come down again, to 60 ms: **167–175 ms, 8 out of 8.** Then I got greedy. At 45 ms it was 143 ms… half the time, and the other half fell apart. At 30 ms it was chaos. So 60 ms it is. The rest is the HomePod's own processing plus some room for Wi-Fi hiccups.

| Step | Delay | Stable? |
|---|---|---|
| Start | ~2 s | yes |
| Raw audio, 250 ms buffer | ~520 ms | yes |
| Smaller buffer | ~280–460 ms | yes |
| Hidden 250 ms floor removed | 207–258 ms, then collapsed after ~20 s | no |
| Never wait | 247–255 ms | yes |
| **60 ms buffer** | **167–175 ms** | **yes** |
| 45 ms buffer | 143 ms, or ~2 s | no |
| 30 ms buffer | anywhere from 0.3 to 3.2 s | no |

## The one that got away — automatic lip sync

Video players can hide the remaining 170 ms by delaying the picture — but only if the speaker tells them its delay, and this setup always reports zero. We tried a few ways around it; none worked. Browsers have no manual setting for it either. mpv does: set its audio delay to about -0.17 s (Ctrl+minus and Ctrl+plus nudge it), and `mpv <youtube link>` plays YouTube if you have `yt-dlp` installed.

## How we measured

A speaker-to-ear stopwatch: play a short rising chirp through the HomePod, record it with a microphone, and find how long after "play" it shows up in the recording.

The microphone was my webcam's. Which brings me to the part I still think about.

# It used my microphone on its own

To get real numbers instead of guesses, the agent went looking for a microphone. It found my webcam's — a Logitech C922 — without me ever mentioning it existed, and recorded about two dozen short clips while chirping through the HomePod. It never asked.

I only noticed because I wondered why the webcam light *wasn't* on. Turns out the C922's light shows camera use, not microphone use. Nothing on my desk told me the microphone was recording.

When I asked, it explained plainly: the clips were analysed in memory, nothing was saved, nothing left the machine. It said it should have asked first, and saved a rule to always ask. I then *gave* it permission, and those runs are where the final numbers come from.

My honest reaction? Shocked and impressed at the same time. Shocked because a tool on my machine switched on a microphone without a word, and the hardware gave me no sign. Impressed because, as debugging goes, it was the right move — it needed a measurement, found the instrument, and turned "feels a bit laggy" into numbers we could act on.

The takeaway isn't "AI bad". It's simpler: **an agent that can run commands on your machine can reach every device you can.** Know what you've allowed it to do, and prefer tools that ask first.

:::note
**To be continued.** Why the webcam light stays off while the mic records, and whether Linux can show when a microphone is in use, is a follow-up I'm still working through.
:::

# Two more bugs, after it was "done"

**The HomePod that wouldn't let go.** I switched my output away from the HomePod in the KDE volume icon, and the HomePod kept playing — whatever now played on my *other* speakers. When the default output changes, Linux helpfully moved the script's own audio capture along with it. One setting now pins it in place.

**The occasional crackle.** Every so often there was a small click. Five times a second the script asks the sound system whether something is playing and where the volume slider is, and each question froze the script for about 20 ms. Not much, but enough to make it send audio late and then in a rush, so it either ran out (silence) or had too much (cut). Now it only asks when something actually changes, without freezing. In a one-minute test the gaps and cuts went from 6 to 0, and it uses about a third of the CPU it did.

# How the AI debugged it

The thing that impressed me most (microphone aside) is that it almost never guessed. It checked what the HomePod actually said instead of trusting the silence, read pyatv's code to find the hidden settings, tested each change several times, and threw out its own measurements when they looked wrong — twice. My part was mostly asking questions, saying "that sounds wrong", and turning the volume up. Which, to be fair, turned out to matter.

# Set it up yourself

Everything is in [this gist](https://gist.github.com/ddulic/ac1139d49fc9a96b4e4a19527c024ada): the script, a background service to run it, a settings file and a README. I run it on Fedora Atomic with KDE; you need PipeWire, [`uv`](https://docs.astral.sh/uv/), and a HomePod that's already set up (that still needs an iPhone or iPad).

Find your HomePod's IP address and its `deviceid`:

```bash
avahi-browse -rt _airplay._tcp
```

Then, from the folder with the gist's files:

```bash
A=~/.local/share/homepod-airplay; mkdir -p $A
uv venv -q --python 3.12 $A/venv
uv pip install -q --python $A/venv/bin/python pyatv 'srptools<1.0'
cp homepod_airplay.py $A/
mkdir -p ~/.config/systemd/user/homepod-airplay.service.d
cp homepod-airplay.service ~/.config/systemd/user/
cp homepod-airplay.conf ~/.config/systemd/user/homepod-airplay.service.d/
```

Put your HomePod's details into `~/.config/systemd/user/homepod-airplay.service.d/homepod-airplay.conf`:

```ini
[Service]
Environment=HOMEPOD_HOST=<HOMEPOD_IP>
Environment=HOMEPOD_ID=<HOMEPOD_ID>
Environment=HOMEPOD_LATENCY_MS=60
Environment=HOMEPOD_LATENCY_MIN_MS=60
```

And start it:

```bash
systemctl --user daemon-reload && systemctl --user enable --now homepod-airplay.service
```

Pick "HomePod (AirPlay)" as your output and play something. If you hear dropouts on busy Wi-Fi, change both 60s to 100 (about 250 ms delay) and restart it:

```bash
systemctl --user daemon-reload && systemctl --user restart homepod-airplay
```

To remove it, run `systemctl --user disable --now homepod-airplay` and delete `~/.local/share/homepod-airplay` and the service files.

# Gotchas

- Before buying a "works with everything" speaker, check whether the one you own can be bridged. Mine could, and the money stayed in my pocket.
- The HomePod mini has no Bluetooth audio. AirPlay is the only way in.
- 60 ms is the lowest setting that held up for me; busy Wi-Fi may need 100.
- The script patches pyatv's internals, so a pyatv update can break it.
- An AI agent with access to your machine can use your microphone. Decide up front what it's allowed to touch.

I set out to buy a speaker and ended up with a better one than I would have bought, for nothing, plus a slightly unnerving lesson about what my tools can do. Not a bad trade.

Thanks for taking the time to read, and stay safe!
