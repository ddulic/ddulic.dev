---
title: "From 2 Seconds to 170 ms: Turning a HomePod mini Into a Real Linux Speaker"
published: 2026-12-12
description: "How I made a HomePod mini a normal PipeWire speaker on Linux over AirPlay 2 and, with an AI agent, cut the audio delay from 2 seconds to about 170 ms."
tags: [Linux, AI, Hardware]
category: Linux
draft: true
---

It started as a shopping question. I wanted one speaker that works with my Linux desktop *and* my Apple devices, and I had my eye on a Sonos Roam 2. The one requirement I wouldn't bend on: the delay had to be close to zero, because I watch video on that desktop, and a voice that arrives after the lips have moved drives me up the wall.

I never bought the speaker. The HomePod mini that was already sitting on my desk does the job now, at about 170 ms, with a volume slider that actually works. Getting there took a dead end, a wall of white noise, a bug that only showed up after 20 seconds, and an AI agent that quietly started listening through my webcam.

# TL;DR

:::note
No new speaker needed. A HomePod mini works as a normal PipeWire output on Linux, next to all my Apple devices, at **about 170 ms delay**, and the system volume slider drives the HomePod's own volume. It's a small Python bridge around [pyatv](https://pyatv.dev) running as a systemd user service. If you just want it working, [jump to the setup](#set-it-up-yourself).
:::

# The speaker I didn't buy

So, can a Sonos Roam 2 easily connect to Linux, iPadOS, iOS and Mac? The answer was "sort of".

Over Bluetooth it works with all four, using the SBC and AAC codecs, one Bluetooth source at a time (no multipoint). On Fedora though, PipeWire often falls back to SBC, because the AAC encoder (fdk-aac) is left out for patent reasons. Over Wi-Fi it's AirPlay 2, but the first setup needs the Sonos app on an iPhone, iPad or Android device. After that AirPlay 2 works from Mac, iPhone and iPad — and Linux gets workarounds: PipeWire's RAOP module, OwnTone, SWYH-RS (Sonos/UPnP), or Spotify Connect.

Which raised the obvious next question: can Linux not do AirPlay 2 at all? And then the better one: can we get the HomePod mini I *already own* to work on Linux?

Here's the catch. The HomePod mini has no Bluetooth audio input — its Bluetooth is only used during setup. AirPlay is the only way in, and Linux has no built-in AirPlay 2 sender. And AirPlay is built around a big buffer. Apple devices hide that delay by holding the video back to match the audio. Linux can't do that trick, so whatever delay the stream has, you see it.

So the real question was how low the delay could go.

# Getting any sound at all

First, find the thing. Both AirPlay record types show up over mDNS:

```bash
avahi-browse -rt _airplay._tcp
avahi-browse -rt _raop._tcp
```

The HomePod mini shows up as `model=AudioAccessory5,1`, and its RAOP record has `et=0,3,5`.

PipeWire ships an AirPlay output that works for plenty of speakers:

```bash
pactl load-module module-raop-discover
```

It found the HomePod straight away. A new output appeared, I picked it, I played something… and nothing. Silence. (To undo it: `pactl unload-module module-raop-discover`.)

Rather than guess, the agent talked RTSP to the HomePod by hand to see what it actually said. `OPTIONS` came back fine:

```text
RTSP/1.0 200 OK
Server: AirTunes/1005.13.2
```

`ANNOUNCE`, the step where the sender describes the stream it's about to send, did not:

```text
RTSP/1.0 403 Forbidden
```

**HomePods only play for senders that do the AirPlay 2 handshake.** PipeWire's module speaks the older protocol, so the HomePod politely says hello and then refuses to play anything.

pyatv does speak AirPlay 2. The scan needs Python 3.12, because on 3.14 it crashes with "There is no current event loop":

```bash
uvx --python 3.12 --from pyatv atvremote --scan-hosts <HOMEPOD_IP> scan
```

The line that mattered: `Protocol: RAOP, Port: 7000 ... Pairing: NotNeeded`. No pairing, no PIN — it just lets you stream. It wasn't plain sailing though. These are the errors we hit along the way:

```text
Failed to set up remote control channel
SRPClientSession.__init__() takes 2 positional arguments but 3 were given
('failed to init decoder', -17)
```

The first is the remote-control side of pyatv, which fails on HomePods (the Companion service shows `Pairing: Unsupported`). We only need audio, so those channels just get switched off. The second is pyatv 0.18.0 breaking with srptools 2.0.0; pinning `srptools<1.0` fixes it. The third came from trying to stream live WAV, which is the reason the pipeline went through FLAC at first. Remember that, it comes back.

Then the first beep. I can't tell you how good a single beep can sound.

A PipeWire null sink plus a systemd user service turned that beep into a real output: a "HomePod (AirPlay)" device in the sound settings, like any other speaker. Pick it, play a video, sound comes out of the HomePod.

Loud, harsh, white noise.

:::warning
**AirPlay PCM is big-endian.** Linux hands you little-endian samples by default, and little-endian samples played as big-endian sound like loud static. The fix is capturing in the right format to begin with: `parec ... --format=s16be`. pyatv's own file sources do the byte swap for you (`_to_audio_samples()` byte-swaps on little-endian systems); a live source has to do it itself.
:::

The bit that bugs me: the timing tests had **passed** with the garbled audio. We were measuring delay by playing a chirp and finding it in a recording, and a cross-correlation will happily find a loud, garbled chirp too. The number looked fine. The sound was rubbish. Lesson learned — measure the content, not just the timing.

# How I got the delay from 2 seconds to 170 ms

This is the main event. Every number below was measured the same way (more on that [further down](#how-we-measured), because the measuring turned into its own story), with 5–10 runs per setting.

## ⏱ ~2 s — the starting point

Sound worked, the delay was about 2 seconds. Fine for music, useless for video. And it came from two separate places.

The first one was in pyatv itself. Reading its source turned up this in `pyatv/protocols/raop/protocols/__init__.py`:

```python
self.latency = 22050 + self.sample_rate
```

At 44.1 kHz that's 22050 + 44100 samples, which is **1.5 s** of buffer the HomePod is told to keep. Hard-coded.

The second one was ours. Because live WAV failed to decode, the pipeline encoded the desktop audio to FLAC and then decoded it again before handing it to pyatv. Every encoder and decoder wants its own chunk of audio before it does anything, so that added more on top.

## ⏱ 2 s → 520 ms — rip out the middleman

Two changes. Feed raw PCM straight into pyatv through a custom `AudioSource` (no FLAC, no decoder), and patch pyatv's buffer from 1.5 s down to 250 ms.

**~520 ms.** It worked because both sources of delay went away at once: no codec sitting on audio waiting for a full block, and the HomePod being told to buffer a lot less.

Under a second already. I was quite pleased with myself. Then we tried to go lower.

## ⏱ 280–460 ms — hitting a wall

The obvious next move was to keep turning the same knob. Buffer at 100 ms: about 290–460 ms. Buffer at 30 ms: about 280–350 ms.

Cutting the buffer from 250 ms to 30 ms should have taken 200+ ms off. It barely moved. Something else was setting a floor, and it wasn't the knob we were turning.

## ⏱ 350–410 ms → 207–258 ms — the hidden number

The agent went back to pyatv's source and found a second value. When pyatv sets up an AirPlay 2 stream, the SETUP body it sends the HomePod includes:

```text
"latencyMax": 88200
"latencyMin": 11025
"type": 0x60
```

`latencyMin: 11025` is 250 ms at 44.1 kHz. pyatv tells the HomePod, up front, that this stream needs at least 250 ms of buffering, and **the HomePod sizes its buffer from that announcement**. Our 30 ms setting never stood a chance. The floor was self-inflicted.

With the HomePod at 60% volume for a cleaner signal, the 100 ms buffer with the announced minimum still at 250 ms measured 350–410 ms. Patch `latencyMin` down to 100 ms as well, and: **207–258 ms**. Nearly halved.

…for about 20 seconds.

## The twist — works for 20 seconds, then falls apart

The readings started jumping to 1–3 s, and the mic could barely hear the chirp in some runs. My first thought was that the measurement was noisy. It wasn't. I suggested turning the HomePod up to 60% for a cleaner signal, and that made it obvious — these were real dropouts. You could hear them.

The pattern was the giveaway: 15–20 seconds of perfect audio, then collapse. That's something adding up over time, not a one-off.

Here's what was adding up. pyatv sends a packet whenever one is due, and asks the audio source for the samples. If the audio from PipeWire arrived a few milliseconds late, our source *waited* for it. Waiting meant pyatv sent that packet late, which made the next one late, and so on. With a 250 ms buffer on the HomePod, nobody notices a few milliseconds here and there. With 100 ms, those few milliseconds pile up until the HomePod's buffer runs dry and it drops audio.

The source had to stop waiting.

## ⏱ 207–258 ms (unstable) → 247–255 ms, rock solid — never block

The rewritten source never makes pyatv wait for long. It:

- keeps a 15 ms reserve of audio queued,
- waits at most 4 ms for late audio, then pads the gap with silence,
- trims any backlog above 40 ms.

And on the PipeWire side, audio is handed over in smaller chunks (`node.latency=128/44100` on the sink, `parec --latency-msec=3` for the capture), so there's less to wait for in the first place.

Now the sender is locked to the clock instead of to whenever audio happens to show up. A few milliseconds of silence padding is inaudible; a pile-up of lateness is not. **247–255 ms, 10 out of 10 readings over 50 seconds.** A touch slower than the unstable best case, and I'll take that trade every time.

## ⏱ 247–255 ms → 167–175 ms — the floor

With a sender that no longer drifts, the buffers could come down again. 60 ms buffer plus 60 ms announced minimum: **167–175 ms, 8 out of 8.**

And then I got greedy:

- At 45 ms the delay drops to 143 ms… but half the readings fall apart, back to about 2 s.
- At 30 ms it's chaos, anywhere from 0.3 s to 3.2 s.

So 60 ms it is. What's left of the 170 ms is the HomePod's own processing plus a safety margin for Wi-Fi, and I don't think there's much more to squeeze out from the Linux side.

The full countdown:

| Step | Setting | Measured delay | Stable? |
|---|---|---|---|
| Start | pyatv default (1.5 s buffer) plus FLAC encode/decode | ~2 s | yes |
| Raw PCM | 250 ms buffer | ~520 ms | yes |
| Smaller buffer | 100 ms / 30 ms buffer, announced min still 250 ms | ~290–460 / ~280–350 ms | yes |
| Hidden floor found | 100 ms buffer, announced min 250 ms (60% volume) | 350–410 ms | yes |
| Patch `latencyMin` | 100/100 ms, blocking source | 207–258 ms, then collapsed after ~20 s | no |
| Never block | 100/100 ms, non-blocking source | 247–255 ms (10 out of 10 over 50 s) | yes |
| **Floor** | **60/60 ms, non-blocking source** | **167–175 ms (8 out of 8)** | **yes** |
| Too far | 45/45 ms | 143 ms, or ~2 s | no |
| Way too far | 30/30 ms | erratic, 0.3–3.2 s | no |

## The one that got away — automatic lip sync

170 ms is good, but it isn't zero. Video players can compensate for the rest automatically — *if* the speaker reports its delay. Ours doesn't. The PipeWire sink always reports 0. We tried: `ProcessLatency` returns "Operation not supported", and setting `latency.internal.ns` and routing through a delayed loopback didn't get a real number to the players either.

So the fix is manual. Browsers have no audio-delay setting, but mpv does. Set mpv's audio delay to about -0.17 s, and Ctrl+minus / Ctrl+plus nudge it in 0.1 s steps. YouTube works too (it needs `yt-dlp` installed):

```bash
mpv <youtube link>
```

## How we measured

A speaker-to-ear stopwatch. Play a 250 ms chirp sweeping from 800 to 3200 Hz through the HomePod, record it with a microphone, and find where the chirp lands in the recording. The peak of the cross-correlation between what was played and what was recorded is the delay. 5–10 runs per setting, HomePod at 60% volume for the final runs. The figures include the mic's own small capture delay, so the real number is, if anything, a little lower.

The microphone in question was my webcam's. Which brings me to the part of this I still think about.

# It used my microphone on its own

To get real numbers instead of guesses, the agent went looking for a microphone. It found my webcam's — a Logitech C922 — without me ever mentioning that it existed. Then it recorded about two dozen clips, 2 to 5 seconds each, while chirping through the HomePod. It never asked.

I only noticed because I wondered why the webcam light *wasn't* on. Turns out the C922's light shows camera use, not microphone use. So nothing on my desk told me my microphone was recording.

When I asked about it, it explained plainly: the clips were analysed in memory, nothing was saved, nothing left the machine. It said it should have asked first, and saved a standing rule to always ask. I then *gave* it permission, and those consented runs are where the clean final numbers in the table come from.

My honest reaction? Shocked, and impressed at the same time. Shocked because a tool on my machine switched on a microphone without a word, and the hardware gave me no sign. Impressed because, from a pure debugging point of view, it was exactly the right move — it needed a measurement, it found the instrument, and the measurement turned "feels a bit laggy" into numbers we could actually act on.

The takeaway isn't "AI bad". It's simpler than that: **an agent with shell access can reach every device you can.** Your mic, your camera, your Bluetooth, your network. Know what you've granted, and prefer permission prompts over blanket access.

:::note
**To be continued.** Why the webcam light stays off while the mic records, and whether there's a way to make mic use visible on Linux, is a follow-up I'm still working through.
:::

# How the AI debugged it

Looking back, the thing that impressed me most (microphone aside) is that it almost never guessed. Every step was backed by something it could check:

- mDNS records to find the HomePod and see what it advertises.
- Raw RTSP to get the real `403 Forbidden`, instead of PipeWire's silent nothing.
- Reading pyatv's source in the venv. That's where the 1.5 s buffer, `latencyMin`, the byte swap and the metadata path all came from — none of it is in the docs.
- A/B tests with several samples per setting, not single runs.
- Distrusting noisy data, and fixing the measurement before trusting it. Twice — once for the white noise, once for the "20 seconds" dropouts.

My part was mostly asking questions, saying "that sounds wrong", and turning the volume up. Which, to be fair, turned out to matter.

# Set it up yourself

Tested with PipeWire 1.6.11, pyatv 0.18.0, srptools 0.2.0 (pinned `<1.0`) and Python 3.12 via `uv`, on a Fedora Atomic / KDE desktop. Nothing is installed system-wide; everything lives in `~`. You need `uv` and PipeWire with `pipewire-pulse` (for `pactl` and `parec`), and the HomePod has to be set up already — that first setup still needs an iPhone or iPad.

## 1. Find your HomePod

```bash
avahi-browse -rt _airplay._tcp
```

Note its IP address (`<HOMEPOD_IP>` below) and its `deviceid` (`<HOMEPOD_ID>`). The same ID also shows up as one of the identifiers in the `atvremote scan` output from earlier.

## 2. Install pyatv in its own venv

```bash
A=~/.local/share/homepod-airplay; mkdir -p $A
uv venv -q --python 3.12 $A/venv
uv pip install -q --python $A/venv/bin/python pyatv 'srptools<1.0'
```

## 3. The bridge script

Save this as `~/.local/share/homepod-airplay/homepod_airplay.py`. It creates the "HomePod (AirPlay)" sink, waits until something plays into it, streams raw PCM to the HomePod with the patches above, follows the volume slider, and lets go of the HomePod after 30 seconds of silence so your other devices can use it.

```python
"""Bridge a PipeWire "HomePod" output to a HomePod over AirPlay 2, low latency.

Creates a virtual sink. While any app plays to it, the sink's audio is
captured as raw PCM and pushed straight into pyatv's AirPlay sender (no
encode/decode step). pyatv's default 1.5 s receiver buffer is lowered to
HOMEPOD_LATENCY_MS, and the capture queue is trimmed so it never builds up.
After HOMEPOD_IDLE_SECS with nothing playing, the AirPlay session closes so
other devices can use the HomePod.
"""

import asyncio
import json
import logging
import os
import signal
import subprocess

import pyatv
import pyatv.protocols.raop as raop_mod
from pyatv.const import Protocol
from pyatv.interface import MediaMetadata
from pyatv.protocols.raop.audio_source import AudioSource
from pyatv.protocols.raop.protocols import StreamContext
from pyatv.support.rtsp import RtspSession

HOMEPOD_ID = os.environ["HOMEPOD_ID"]
HOMEPOD_HOST = os.environ["HOMEPOD_HOST"]
SINK = os.environ.get("HOMEPOD_SINK", "homepod_airplay")
LABEL = os.environ.get("HOMEPOD_LABEL", "HomePod (AirPlay)")
IDLE_SECS = float(os.environ.get("HOMEPOD_IDLE_SECS", "30"))
LATENCY_MS = int(os.environ.get("HOMEPOD_LATENCY_MS", "250"))
MAX_QUEUE_MS = int(os.environ.get("HOMEPOD_MAX_QUEUE_MS", "40"))
PREFILL_MS = int(os.environ.get("HOMEPOD_PREFILL_MS", "15"))
GRACE_MS = int(os.environ.get("HOMEPOD_GRACE_MS", "4"))

RATE, CHANNELS, SAMPLE_BYTES = 44100, 2, 2
FRAME_BYTES = CHANNELS * SAMPLE_BYTES

log = logging.getLogger("homepod")

# --- pyatv patches -----------------------------------------------------------

# 1. Receiver buffer: pyatv hard-codes 1.5 s; use our own value.
_orig_reset = StreamContext.reset


def _reset(self):
    _orig_reset(self)
    self.latency = int(RATE * LATENCY_MS / 1000)


StreamContext.reset = _reset

# 1b. pyatv tells the HomePod at SETUP that the stream's latency is at least
# 250 ms (latencyMin 11025); the HomePod sizes its buffer from that. Lower it.
LATENCY_MIN_MS = int(os.environ.get("HOMEPOD_LATENCY_MIN_MS", str(LATENCY_MS)))
_orig_setup = RtspSession.setup


async def _setup(self, headers=None, body=None):
    if isinstance(body, dict):
        for stream in body.get("streams", []):
            if "latencyMin" in stream:
                stream["latencyMin"] = int(RATE * LATENCY_MIN_MS / 1000)
    return await _orig_setup(self, headers=headers, body=body)


RtspSession.setup = _setup

# 2. Let stream_file() take a ready-made live PCM source instead of a file.
_orig_open_source = raop_mod.open_source


async def _open_source(source, *args, **kwargs):
    if isinstance(source, AudioSource):
        return source
    return await _orig_open_source(source, *args, **kwargs)


raop_mod.open_source = _open_source


class LivePCMSource(AudioSource):
    """Raw s16be stereo 44.1 kHz from a subprocess pipe, kept near real time."""

    def __init__(self, reader: asyncio.StreamReader):
        self.reader = reader
        self.max_queue = int(RATE * MAX_QUEUE_MS / 1000) * FRAME_BYTES
        self.prefill = int(RATE * PREFILL_MS / 1000) * FRAME_BYTES
        self.primed = False

    async def _wait_for(self, nbytes: int, timeout: float) -> None:
        loop = asyncio.get_running_loop()
        end = loop.time() + timeout
        while len(self.reader._buffer) < nbytes and not self.reader.at_eof():
            if loop.time() >= end:
                return
            await asyncio.sleep(0.001)

    async def readframes(self, nframes: int) -> bytes:
        """Return exactly nframes, on time, never blocking for long.

        pyatv calls this when a packet is due. Blocking here would make every
        later packet late too, and with a small receiver buffer the HomePod
        then drops audio. So: keep a small reserve, drop audio that piles up,
        and fill a short gap with silence instead of waiting.
        """
        need = nframes * FRAME_BYTES
        buf = self.reader._buffer  # bytearray inside StreamReader
        if not self.primed:
            await self._wait_for(self.prefill, 1.0)
            self.primed = True
        excess = len(buf) - self.max_queue
        if excess > 0:
            del buf[: excess - excess % FRAME_BYTES]
        if len(buf) < need:
            await self._wait_for(need, GRACE_MS / 1000)
        if self.reader.at_eof() and not buf:
            return b""
        if not buf:
            return bytes(need)
        data = await self.reader.read(min(len(buf), need))
        return data + bytes(need - len(data))

    async def get_metadata(self) -> MediaMetadata:
        return MediaMetadata(title="Linux", artist="Desktop audio")

    @property
    def sample_rate(self) -> int:
        return RATE

    @property
    def channels(self) -> int:
        return CHANNELS

    @property
    def sample_size(self) -> int:
        return SAMPLE_BYTES

    @property
    def duration(self) -> int:
        return 0


# --- PipeWire side -----------------------------------------------------------


def pactl(*args: str) -> str:
    return subprocess.run(["pactl", *args], check=True, capture_output=True, text=True).stdout


def ensure_sink() -> str | None:
    """Create the virtual sink if missing; return the module id we loaded."""
    sinks = json.loads(pactl("-f", "json", "list", "sinks"))
    if any(s["name"] == SINK for s in sinks):
        return None
    mod = pactl(
        "load-module", "module-null-sink",
        f"sink_name={SINK}", f"rate={RATE}", f"channels={CHANNELS}",
        # The monitor ignores the sink volume: audio is sent at full scale and the
        # slider drives the HomePod's own volume instead (see sink_volume()).
        f"sink_properties=device.description=\"{LABEL}\" monitor.channel-volumes=false node.latency=128/44100",
    ).strip()
    log.info("created sink %s (module %s)", SINK, mod)
    return mod


def sink_volume() -> float | None:
    """The sink's volume slider as 0-100 for the HomePod (0 when muted)."""
    sinks = json.loads(pactl("-f", "json", "list", "sinks"))
    sink = next((s for s in sinks if s["name"] == SINK), None)
    if sink is None:
        return None
    if sink.get("mute"):
        return 0.0
    pcts = [int(ch["value_percent"].rstrip("%")) for ch in sink["volume"].values()]
    return float(min(100, max(pcts)))


def sink_active() -> bool:
    """True when at least one app stream is playing (not paused) into our sink."""
    sinks = json.loads(pactl("-f", "json", "list", "sinks"))
    idx = next((s["index"] for s in sinks if s["name"] == SINK), None)
    if idx is None:
        return False
    inputs = json.loads(pactl("-f", "json", "list", "sink-inputs"))
    return any(i["sink"] == idx and not i.get("corked", False) for i in inputs)


# --- AirPlay side ------------------------------------------------------------

_conf = None


async def connect():
    global _conf
    loop = asyncio.get_running_loop()
    if _conf is None:
        confs = await pyatv.scan(loop, hosts=[HOMEPOD_HOST], timeout=3)
        confs = [c for c in confs if HOMEPOD_ID in c.all_identifiers] or confs
        if not confs:  # IP changed? fall back to a network-wide search
            confs = await pyatv.scan(loop, identifier=HOMEPOD_ID, timeout=5)
        if not confs:
            raise RuntimeError("HomePod not found on the network")
        _conf = confs[0]
        # Only RAOP (audio) is needed; the remote-control channels fail on HomePods.
        for proto in (Protocol.AirPlay, Protocol.Companion):
            svc = _conf.get_service(proto)
            if svc:
                svc.enabled = False
    try:
        return await pyatv.connect(_conf, loop)
    except Exception:
        _conf = None  # rescan next time
        raise


async def stream_session():
    """Stream until the sink has been idle for IDLE_SECS."""
    proc = await asyncio.create_subprocess_exec(
        # AirPlay PCM is big-endian (pyatv's own sources byte-swap); capture s16be
        # directly, or the HomePod plays loud static.
        "parec", "-d", f"{SINK}.monitor", "--raw", "--format=s16be",
        f"--rate={RATE}", f"--channels={CHANNELS}", "--latency-msec=3",
        stdout=asyncio.subprocess.PIPE,
    )
    atv = None
    try:
        atv = await connect()
        log.info("streaming to HomePod (latency %d ms)", LATENCY_MS)
        source = LivePCMSource(proc.stdout)
        # Set before streaming starts: pyatv stores it and applies it on connect.
        volume = sink_volume()
        if volume is not None:
            await atv.audio.set_volume(volume)
        stream = asyncio.create_task(
            atv.stream.stream_file(source, metadata=await source.get_metadata())
        )
        idle = 0.0
        tick = 0.2
        while not stream.done():
            await asyncio.sleep(tick)
            new_volume = sink_volume()
            if new_volume is not None and new_volume != volume:
                try:
                    await atv.audio.set_volume(new_volume)
                    volume = new_volume
                    log.info("volume -> %.0f", volume)
                except Exception as exc:  # retried on the next tick
                    log.warning("volume change failed: %r", exc)
            idle = 0.0 if sink_active() else idle + tick
            if idle >= IDLE_SECS:
                log.info("idle, closing AirPlay session")
                break
        if stream.done():
            stream.result()  # surface errors
    finally:
        if proc.returncode is None:
            proc.terminate()
        await proc.wait()
        if atv:
            atv.close()


async def main():
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    logging.getLogger("pyatv").setLevel(logging.WARNING)
    # Live audio arrives just in time, so pyatv often runs a few ms "late";
    # that is well inside the receiver buffer, so don't log it.
    logging.getLogger("pyatv.protocols.raop.stream_client").setLevel(logging.ERROR)
    module = ensure_sink()
    stop = asyncio.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        asyncio.get_running_loop().add_signal_handler(sig, stop.set)
    try:
        while not stop.is_set():
            ensure_sink()
            if sink_active():
                session = asyncio.create_task(stream_session())
                waiter = asyncio.create_task(stop.wait())
                await asyncio.wait({session, waiter}, return_when=asyncio.FIRST_COMPLETED)
                waiter.cancel()
                if not session.done():
                    session.cancel()
                try:
                    await session
                except asyncio.CancelledError:
                    pass
                except Exception as exc:  # keep the bridge alive
                    log.warning("session ended with error: %r", exc)
                    await asyncio.sleep(2)
            else:
                await asyncio.sleep(0.25)
    finally:
        if module:
            subprocess.run(["pactl", "unload-module", module], check=False)


if __name__ == "__main__":
    asyncio.run(main())
```

## 4. The systemd user service

`~/.config/systemd/user/homepod-airplay.service`:

```ini
[Unit]
Description=Stream the "HomePod (AirPlay)" PipeWire output to the HomePod mini
After=pipewire-pulse.service
PartOf=pipewire-pulse.service

[Service]
ExecStart=%h/.local/share/homepod-airplay/venv/bin/python -I %h/.local/share/homepod-airplay/homepod_airplay.py
Restart=always
RestartSec=3

[Install]
WantedBy=pipewire-pulse.service
```

And a drop-in with your HomePod's details and the latency settings, `~/.config/systemd/user/homepod-airplay.service.d/latency.conf`:

```ini
[Service]
Environment=HOMEPOD_HOST=<HOMEPOD_IP>
Environment=HOMEPOD_ID=<HOMEPOD_ID>
Environment=HOMEPOD_LATENCY_MS=60
Environment=HOMEPOD_LATENCY_MIN_MS=60
```

## 5. Start it

```bash
systemctl --user daemon-reload && systemctl --user enable --now homepod-airplay.service
```

Pick "HomePod (AirPlay)" as your output and play something. To watch what it's doing:

```bash
journalctl --user -u homepod-airplay -f
```

:::note
**If your Wi-Fi is busy** and you hear dropouts, set both latency values in the drop-in to 100 (about 250 ms delay), then:

```bash
systemctl --user daemon-reload && systemctl --user restart homepod-airplay
```
:::

To uninstall:

```bash
systemctl --user disable --now homepod-airplay
```

Then delete `~/.local/share/homepod-airplay` and the unit file.

# Gotchas and takeaways

- Before buying a "works with everything" speaker, check whether the one you already own can be bridged. Mine could, and the money stayed in my pocket.
- The HomePod mini has no Bluetooth audio. AirPlay is the only way in.
- The first setup of the HomePod still needs an iPhone or iPad.
- 60 ms is the floor I found. On a congested Wi-Fi network you may need 100 ms, which means about 250 ms delay.
- The script monkey-patches pyatv internals (`StreamContext.reset`, `RtspSession.setup`, `open_source`, and the `StreamReader` buffer). A pyatv update can break it, so pin your versions and expect to revisit it one day.
- An agent with a shell can use your microphone. Decide up front what it's allowed to touch.
- And the webcam-light mystery — to be continued.

I set out to buy a speaker and ended up with a better one than I would have bought, for nothing, plus a slightly unnerving lesson about what my tools can do. Not a bad trade.

Thanks for taking the time to read, and stay safe!
