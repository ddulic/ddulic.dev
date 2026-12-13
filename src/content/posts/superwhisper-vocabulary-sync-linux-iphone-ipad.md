---
title: "The Phone Pulls, Linux Decides: Syncing SuperWhisper's Vocabulary to iPhone and iPad"
published: 2026-12-13
description: "How I sync SuperWhisper's vocabulary from Linux to an iPhone and iPad over Tailscale, using Siri Shortcuts and with nothing running between requests."
tags: [Linux, Automation, Productivity]
category: Linux
draft: false
---

I've been a [SuperWhisper](https://superwhisper.com) supporter for years, so when they [announced the Linux app](https://superwhisper.com/blog/linux) in November I was genuinely, unreasonably happy. My desktop runs Linux, and the one dictation tool I actually liked had never run on it. Not any more.

Now I dictate a lot with it, on Linux at my desk and on my iPhone and iPad everywhere else. How much? I only installed it on this PC on 2 December, and in the 12 days since: 270 dictations on 11 of them, about 6,300 words out of an hour of talking — a dozen a day on a normal day, 87 on the busiest. From letting go of the key to the text appearing takes about half a second (483 ms median, all offline). That's just the PC; the phone and iPad don't keep count for me.

Every time it mishears a word on Linux I teach it — `Tailscale`, `Qwen`, the names of things I work on — and then I pick up the phone and it mishears the exact same words all over again. The two sides don't share a vocabulary.

Someone already solved this from a Mac: [superwhisper-ios-config-sync](https://github.com/campbellsmurphy/superwhisper-ios-config-sync) by campbellsmurphy. I don't have a Mac in the loop, so this is the Linux take on it. It started as a port and ended up much smaller, mostly by deleting things.

# TL;DR

:::note
A small builder turns the Linux vocabulary into a tiny JSON file whenever it changes (a systemd `.path` unit). A socket-activated handler serves it over `tailscale serve` — nothing runs between requests. A Siri Shortcut downloads it and merges **two keys** into the device's own `settings.json`. Two more Shortcuts send new words from the phone to the PC, where they go in through the SuperWhisper CLI, so Linux stays the source of truth. If the PC is off, every step simply does nothing and the devices keep their last copy.

The two scripts (and their tests) are in [this gist](https://gist.github.com/ddulic/2044706360e2de49d06333bc028b916b). [Jump to the setup](#the-finished-setup) if that's all you want.
:::

# You can't push to a phone

There is no way to push a file into an iOS app's folder. Not over SSH, not over Tailscale, not with a clever app — the original repo's README lists everything it tried. The phone has to come and get it.

So the phone side is a Siri Shortcut that runs on a schedule, downloads a file, and saves it where SuperWhisper looks: On My iPhone › superwhisper › settings › `settings.json`.

On the original's side, the Mac writes that file into iCloud Drive and the Shortcut copies it over. On my side there's no Mac and no iCloud Drive on Linux, so the file has to come from my PC over the tailnet.

# Version 1, and why it was wrong

I started by copying the original's design. It builds a **whole `settings.json`** for the phone: the vocabulary and replacements from the Mac, plus `modeKeys` and `favoriteModelIDs` taken from a snapshot of the phone's own file. Those two keys are per device — copy another device's and modes quietly disappear from the list. The original handles that with a manual step: you copy the phone's `settings.json` off the device first, and the builder merges it in.

I ported that, ran it, and after the first sync both devices had an **empty dictionary**. The builder had no snapshots of the devices, so it had nothing to build from for them. And getting those snapshots meant sending files *from* the iPhone and iPad, which I didn't want: the vocabulary lives on Linux, and there's nothing on the devices worth sending.

The fix was to stop building the device's file at all. **Merge on the device.** Linux ships only the two keys it owns:

```json
{
  "vocabulary" : ["Tailscale", "Qwen"],
  "replacements" : [
    {"id" : "…UUID…", "original" : "tail scale", "with" : "Tailscale"}
  ]
}
```

The Shortcut reads the device's own `settings.json`, replaces `vocabulary` and `replacements`, and saves it back. Everything device-specific stays exactly as the device has it, nothing has to come off the device, and the snapshot step is gone. (Yes, those are SuperWhisper's own `" : "` separators. I match them.)

# Translating Linux to iOS

The Linux app has something iOS doesn't: `pronunciations`, entries of `{word, sounds_like}`. The closest iOS thing is a replacement, so each pronunciation becomes one `{original: sounds_like, with: word}`. A comma-separated `sounds_like` (`"Quen, Quinn"`) gives one replacement per form.

Two things bit, or would have:

- **iOS decodes `settings.json` strictly.** A replacement without an `id` makes it reject the *whole file* and fall back to defaults. Every replacement gets one.
- **Never publish an empty vocabulary.** The Shortcut treats "no vocabulary" as "the download failed", and the builder refuses to write one.

# Sending words from the phone

So nothing gets sent from the devices… and then I wanted to add a word while I was out. The trick is that the phone never *owns* anything — it just asks Linux to add the word, and the word comes back on the next sync like any other.

There are two Shortcuts for this:

- **Add to SW** sits in the share sheet (or asks for a word when you run it on its own). It appends the text to a queue file, `sw-pending.txt`, in iCloud Drive › Shortcuts (which the iPhone and iPad share), then runs SW Flush.
- **SW Flush** POSTs each line of the queue to the PC's `/add` endpoint, then deletes the queue.

On the PC, the handler runs the SuperWhisper CLI:

```bash
superwhisper vocab add Tailscale
superwhisper vocab replace "tail scale" Tailscale
```

A plain word is `vocab add`; `tail scale -> Tailscale` is `vocab replace`. The CLI edits `settings.json`, the `.path` unit sees the change and rebuilds the payload, and the next sync delivers the word to every device. Linux is still the source of truth — the phone only made a request.

A duplicate add fails in the CLI with `Error: "Duplicate vocabulary term: X"` (exit 1). The handler turns that into a 200 `Already there: X`, so resending the whole queue is harmless. If the PC is off, the POST fails, the Shortcut stops before the delete, and the word stays queued for next time.

# The turning point: a folder share broke all my Tailscale routes

Version 1 served the payload folder with a `tailscale serve` path rule on its own port. It worked fine… until I tried to change any *other* serve rule.

I manage all my dev-server routes with a script that runs `tailscale serve` as my user (an operator, not root). With a path rule in place, every change failed:

```text
must be root, or be an operator and able to run 'sudo tailscale' to serve a path or Unix socket
```

Not just changes to the folder share. Every `tailscale serve` command sends tailscaled the *whole* serve config, and tailscaled checks the whole thing — so **once any path rule exists, every change from a non-root operator needs root.** One convenience route had locked me out of all the others.

The fix: no path rules, ever. Files get served through a loopback backend like everything else. That backend became a systemd socket-activated handler with `Accept=yes` — inetd-style, one short process per request, nothing sitting idle between them. systemd holds the socket, so there's no daemon to crash or keep alive: if the PC is up, the request gets answered, and if it's off, the request fails like any other.

It also follows my port rule: **the port served on the tailnet is never the backend's own number.** tailscaled holds a real socket on the served port, and a backend that binds the same number on all interfaces would collide with it. In the setup below, `<PORT>` is the loopback port the socket listens on and `<SERVE_PORT>` the port `tailscale serve` exposes; pick your own.

# Auth without a password

There's no password or token in any of this. `tailscale serve` adds a `Tailscale-User-Login` header to every request it proxies (and drops one a client tries to send itself), so the handler only answers my own login and returns 403 for anyone else on the tailnet.

The text from `/add` goes to the CLI as an argument, never through a shell. The CLI validates it, and the handler caps the body at 1024 bytes.

# Hardening for when SuperWhisper changes its format

All of this rides on undocumented files, so I assume SuperWhisper will change them eventually. The goal is that when it does, nothing on the devices breaks — they just stop getting updates, and I find out.

The builder doesn't read SuperWhisper's internal file. It reads the CLI's `vocab export` CSV, which I'm betting changes less often, and refuses anything it doesn't recognise:

```text
word,replacement,pronunciation
Tailscale,,
tail scale,Tailscale,
Qwen,,"Quen, Quinn"
```

A different header, or a row shape it doesn't know, stops the build, and the PC keeps serving the last good file. A few more checks:

- It runs `superwhisper vocab show` and checks that the `path` it reports is still the file the `.path` unit watches. If SuperWhisper moves its settings, rebuilds would otherwise just stop, silently.
- Replacement ids are `uuid5` of their own text, so a rebuild doesn't hand the devices a fresh set of ids every time.
- The build service has `OnFailure=`, which pops a desktop notification quoting the builder's own reason ("format changed", say).
- On the device, the Shortcut only saves if the device's file still has a `vocabulary` key. If not, it shows `SW Sync skipped: SuperWhisper changed its settings file. Nothing on this device was changed.`

The honest limit: if iOS starts requiring a new field on each replacement, none of this will notice. The device will reject the file and fall back to defaults, the same way a missing `id` does today.

# What I deliberately don't sync

| Setting | Why not |
|---|---|
| Modes (`modeKeys`) | Linux has none; a wrong list hides modes on the device |
| Favourite models (`favoriteModelIDs`) | Per device |
| Models and processing mode | Per device: offline models are downloaded on each device, and the iPhone and iPad have their own model list |
| Tone, shortcuts, mic, paste keys, launch at login | Linux-only or hardware-specific |

Syncing custom iOS modes between the iPhone and iPad would mean the devices become a source, and I want Linux to stay the only source. So I don't.

# Why it works

Three ideas carry the whole thing:

- **The device merges only what Linux owns.** Two keys. Everything else on the device is the device's business.
- **A stale copy is the safe default.** Every failure — format changed, empty vocabulary, PC off — ends in "do nothing", and the devices keep the last good vocabulary.
- **Nothing runs between requests.** So "the PC is off" isn't a special case. It's just another failure that does nothing.

# The finished setup

Everything you copy lives in [the gist](https://gist.github.com/ddulic/2044706360e2de49d06333bc028b916b): both scripts with their tests, the five systemd user units, and the install steps. In short:

- `sw-ios-sync.path` watches `~/.config/superwhisper/settings/settings.json` and starts `sw-ios-sync.service`, which rebuilds `~/.local/share/sw-ios-sync/deploy/vocabulary.json`. If the build fails, `OnFailure=` sends a desktop notification quoting the builder's reason.
- `sw-ios-endpoint.socket` listens on `127.0.0.1:<PORT>` with `Accept=yes`, so every connection gets its own short `sw-ios-endpoint@.service` run, with the connection as its stdin.
- `sw-ios-sync --marker` adds a word `Marker<MMDD>`, so you can prove a device actually read a deploy — a trick straight from the original repo.

Once the files are in place, enable it and put it on the tailnet:

```bash
systemctl --user daemon-reload
systemctl --user enable --now sw-ios-sync.path sw-ios-endpoint.socket
tailscale serve --bg --yes --https=<SERVE_PORT> http://127.0.0.1:<PORT>
```

`GET /vocabulary.json` returns the payload, and `POST /add` takes a word or `heard -> word`. Both answer 403 to anyone but your own Tailscale login. To test it from any machine on your tailnet:

```bash
curl -X POST -H 'Content-Type: application/json' -d '{"text":"Tailscale"}' https://<HOST>.<TAILNET>.ts.net:<SERVE_PORT>/add
```

`<HOST>` is the PC's Tailscale machine name and `<TAILNET>` your tailnet's DNS name.

## The Shortcuts

Shortcuts doesn't show step numbers; they're only there for reference. On the iPad, "On My iPhone" reads "On My iPad".

**SW Sync** downloads the vocabulary, checks the device's `settings.json` still has a `vocabulary` key, then swaps in the two keys and saves it back.

![The SW Sync Shortcut: download the vocabulary, check the device's settings.json still has a vocabulary key, then replace vocabulary and replacements and save it back](../../assets/images/superwhisper-vocabulary-sync-linux-iphone-ipad/sw-sync-shortcut-actions.png)

I run it every morning: a Personal Automation with a Time of Day trigger, whose action is **Run Shortcut** › `SW Sync`.

**SW Flush** sends each queued word to `/add`, then deletes the queue.

![The SW Flush Shortcut: read sw-pending.txt, POST each line to /add, then delete the queue](../../assets/images/superwhisper-vocabulary-sync-linux-iphone-ipad/sw-flush-shortcut-actions.png)

**Add to SW** lives in the share sheet: it queues the text and runs SW Flush. Run it on its own, with nothing shared, and it asks which word to add instead.

![The Add to SW Shortcut: take text from the share sheet, or ask which word to add when nothing was shared, append it to sw-pending.txt, then run SW Flush](../../assets/images/superwhisper-vocabulary-sync-linux-iphone-ipad/add-to-sw-shortcut-actions.png)

# Shortcuts gotchas

:::note
The Files action you want is **Get File from Folder**. There's no plain "Get file".
:::

:::warning
**Set Dictionary Value fails on an empty value.** With no replacements on Linux, SW Sync died with `No value was provided to the Set Dictionary Value action for the key 'replacements'`. Guard it with an If, as above.
:::

:::note
**Get Contents of URL aborts the whole Shortcut when the host is unreachable.** Normally that would annoy me. Here it's exactly the "keep the old copy" behaviour, for free.
:::

:::note
**SW Flush asks before it deletes the queue, every time** — even with Confirm Before Deleting off. That toggle only covers the action's own prompt; iOS adds its own. Turn it off in the Settings app › Apps › Shortcuts › Advanced › **Allow Deleting Without Confirmation** (on older iOS: Settings › Shortcuts › Advanced).
:::

- After a word is added, the rebuild takes about a second. A sync started in that window gets it on the next run.
- If iCloud Drive is off, put `sw-pending.txt` in On My iPhone › Shortcuts instead. The iPhone and iPad then don't share a queue.

# Takeaways

- **Let the device merge.** Shipping only the keys you own removed the snapshots, the uploads, and the empty-dictionary bug in one go.
- **Make "do nothing" the failure mode.** Each check that refuses to publish is cheap; a device falling back to defaults is not.
- **Don't let one convenience lock up shared config.** A single `tailscale serve` path rule broke every other route I had. A loopback backend is boring, and that's fine.
- **Socket activation is underrated.** For something hit a few times a day, a process per request beats a server that sits there waiting.

Both scripts have their own bash test scripts (a fake CLI for the builder, a socketpair for the handler, both [in the gist](https://gist.github.com/ddulic/2044706360e2de49d06333bc028b916b)), and both pass. A probe word did the full round trip over the tailnet, and it works end to end on the devices: a word sent from the phone lands on Linux and syncs back to both the iPhone and the iPad. Big thanks to campbellsmurphy for [the original](https://github.com/campbellsmurphy/superwhisper-ios-config-sync) and for documenting all the iOS gotchas I'd otherwise have found the hard way.

Thanks for taking the time to read, and have fun!
