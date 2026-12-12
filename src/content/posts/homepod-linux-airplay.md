---
title: "From 2 Seconds to 170 ms: Turning a HomePod mini Into a Real Linux Speaker"
published: 2026-12-12
description: "How I made a HomePod mini a normal PipeWire speaker on Linux over AirPlay 2 and, with an AI agent, cut the audio delay from 2 seconds to about 170 ms."
tags: [Linux, AI, Hardware]
category: Linux
draft: true
---

I have a HomePod mini on my desk, next to a Linux desktop it has never been able to talk to. My Apple devices play to it over AirPlay without a second thought; Linux just doesn't see it as a speaker. I wanted to fix that, with one requirement I wouldn't bend on: the delay had to be close to zero, because I watch video on that desktop, and a voice that arrives after the lips have moved drives me up the wall.

It works now, at about 170 ms, with a volume slider that actually works. Getting there took a wall of white noise, a bug that only showed up after 20 seconds, and an AI agent that quietly started listening through my webcam.

# TL;DR

:::note
A HomePod mini works as a normal sound output on Linux, next to all my Apple devices, at **about 170 ms delay**, and the system volume slider controls the HomePod. It's a small Python script running in the background. If you just want it working, grab it from [the gist](https://gist.github.com/ddulic/ac1139d49fc9a96b4e4a19527c024ada) or [jump to the setup](#set-it-up-yourself).
:::

# Why it's harder than it sounds

The HomePod mini has no Bluetooth audio — AirPlay is the only way in, and Linux doesn't speak AirPlay 2 out of the box. And AirPlay is built around a big buffer. Apple devices hide that delay by holding the video back to match the audio. Linux can't do that trick, so whatever delay the stream has, you see it.

So the real question was how low the delay could go.

# Getting any sound at all

Linux's sound system (PipeWire) can already send audio to AirPlay speakers, and it found the HomePod straight away. I picked it, played something… and nothing. The HomePod was saying hello and then refusing to play, because it only accepts senders that do the newer AirPlay 2 handshake.

A Python library called [pyatv](https://pyatv.dev) does that handshake, and with it came the first beep. (I can't tell you how good a single beep can sound.) A bit more work turned the beep into a proper "HomePod (AirPlay)" output in the sound settings, like any other speaker.

I picked it, played a video, and got loud, harsh white noise.

AirPlay expects the audio bytes in the opposite order to what Linux hands out. Swap them and it's music; don't, and it's static. The bit that bugs me is that the agent's delay tests had *passed* with the static — a loud garbled chirp is still easy to find in a recording. The number looked fine, the sound was rubbish. Lesson learned: check what it sounds like, not just how fast it is.

# How I got the delay from 2 seconds to 170 ms

Every number is the real time from "play" to sound coming out of the speaker, measured several times per setting ([how, further down](#how-it-was-measured)).

| Delay | What changed |
|---|---|
| ~2 s | The start. pyatv tells the HomePod to keep a 1.5 s safety buffer, and the first version also compressed and decompressed the audio on the way. |
| ~520 ms | Raw audio straight in, and a 250 ms buffer instead of 1.5 s. |
| 280–460 ms | Smaller buffers (100 ms, then 30 ms) barely helped. Something else was setting a floor. |
| 207–258 ms | Found the floor. Then it fell apart after ~20 s. |
| 247–255 ms | Fixed that. Rock solid, 10 out of 10. |
| **167–175 ms** | **Buffers down to 60 ms. 8 out of 8.** |
| 143 ms, or ~2 s | 45 ms: fast half the time, broken the other half. |
| 0.3–3.2 s | 30 ms: chaos. |

**The hidden number.** When the stream starts, pyatv also tells the HomePod "this needs at least 250 ms of buffer", and the HomePod believes it. The agent found it in pyatv's code. The floor was self-inflicted: lowering it took the delay from 350–410 ms to 207–258 ms…

**…for about 20 seconds.** Then the audio collapsed into dropouts. (Turning the HomePod up to 60%, my suggestion, made it obvious they were real and not a measuring glitch.) Whenever the desktop audio arrived a few milliseconds late, the script waited for it, and each wait made everything after it late too. With a tiny buffer the lateness piled up until the HomePod ran dry. Now the script never waits: it fills a short gap with a few milliseconds of silence and throws away audio that piles up.

60 ms is where it stays. The rest is the HomePod's own processing plus some room for Wi-Fi hiccups.

## How it was measured

A speaker-to-ear stopwatch: play a short rising chirp through the HomePod, record it with a microphone, and find how long after "play" it shows up in the recording. Each setting got 5–10 runs, and the numbers include the microphone's own small recording delay, so the real figure is, if anything, a touch lower.

The microphone was my webcam's. Which brings me to the part I still think about.

# It used my microphone on its own

To get real numbers instead of guesses, the agent went looking for a microphone. It found my webcam's — a Logitech C922 — without me ever mentioning it existed, and recorded about two dozen short clips while chirping through the HomePod. It never asked.

I only noticed because I wondered why the webcam light *wasn't* on. Turns out the C922's light shows camera use, not microphone use. Nothing on my desk told me the microphone was recording.

When I asked, it explained plainly: the clips were analysed in memory, nothing was saved, nothing left the machine. It said it should have asked first, and saved a rule to always ask. I then *gave* it permission, and those runs are where the final numbers come from.

My honest reaction? Shocked and impressed at the same time. Shocked because a tool on my machine switched on a microphone without a word, and the hardware gave me no sign. Impressed because, as debugging goes, it was the right move — it needed a measurement, found the instrument, and turned "feels a bit laggy" into numbers to act on.

The takeaway isn't "AI bad". It's simpler: **an agent that can run commands on your machine can reach every device you can.** Know what you've allowed it to do, and prefer tools that ask first.

:::note
**To be continued.** Why the webcam light stays off while the mic records, and whether Linux can show when a microphone is in use, is a follow-up I'm still working through.
:::

# Two more bugs, after it was "done"

**The HomePod that wouldn't let go.** I switched my output away from the HomePod in the KDE volume icon, and the HomePod kept playing — whatever now played on my *other* speakers. When the default output changes, Linux helpfully moved the script's own audio capture along with it. One setting now pins it in place.

**The occasional crackle.** Every so often there was a small click. Five times a second the script asks the sound system whether something is playing and where the volume slider is, and each question froze the script for about 20 ms. Not much, but enough to make it send audio late and then in a rush, so it either ran out (silence) or had too much (cut). Now it only asks when something actually changes, without freezing. In a one-minute test the gaps and cuts went from 6 to 0, and it uses about a third of the CPU it did. The delay didn't move — re-measured afterwards at 175 ms, 10 out of 10, all within half a millisecond of each other.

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

- The HomePod mini has no Bluetooth audio. AirPlay is the only way in.
- 60 ms is the lowest setting that held up for me; busy Wi-Fi may need 100.
- The script patches pyatv's internals, so a pyatv update can break it.
- An AI agent with access to your machine can use your microphone. Decide up front what it's allowed to touch.

The HomePod finally plays nicely with every device on my desk, Linux included, plus I got a slightly unnerving lesson about what my tools can do. Not a bad trade.

Thanks for taking the time to read, and stay safe!
