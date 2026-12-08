# Nod.ie

[![CodeRabbit Pull Request Reviews](https://img.shields.io/coderabbit/prs/github/knowall-ai/Nod.ie?label=CodeRabbit+Reviews&labelColor=171717&color=FF570A)](https://coderabbit.ai)

Nod.ie is KnowAll AI's local voice assistant. It offers an Electron overlay and a loopback browser interface, with either an Unmute realtime backend or push-to-talk transcription, Ollama and speech synthesis. Optional Reverie integration provides memory recall; the Unmute bridge also supports bounded, confirmed memory saves when asked by name.

## Get started

Requires Node.js 22 or later and separately configured voice services.

```bash
npm ci
cp .env.example .env
# Set your voice mode and service endpoints in .env.
npm test
npm run web
```

Open http://127.0.0.1:8095 on the same computer. In local mode, click the avatar to record and again to send; click during processing or playback to cancel. Use `npm start` for the desktop overlay. Ubuntu may require the application-specific sandbox setup described in [installation](docs/INSTALLATION.adoc).

The optional CPU voice uses Kokoro and two inference threads. Run `bash scripts/setup-cpu-voice.sh`, then `bash scripts/start-voice-service.sh`; configure `LOCAL_TTS_URL=http://127.0.0.1:8104`. No large speech services are started automatically. Voice quality and latency depend on the selected services and available resources.

## What Nod.ie can do

- **Conversation** in two voice modes: Unmute realtime streaming, or local push-to-talk/continuous listening with Whisper, Ollama and local speech synthesis. See [Unmute](docs/UNMUTE.adoc) and [installation](docs/INSTALLATION.adoc).
- **Memory** through Reverie: recall in both modes, bounded confirmed saves in Unmute mode when you ask her by name to remember something, a read-only overview in Settings → Advanced → Memory, and a desktop-only memory connection with the password in the OS keyring. See [memory](docs/MEMORY.adoc).
- **Camera and recognition**: the camera is on while she is on screen, like the mic, and she can see the room (pauses her tools while on; Settings → Privacy turns that off); snapshot questions in Unmute mode when you turn the camera on yourself, local face and voice recognition, and a guided enrolment that learns a face and voice with the remote alone. See [camera and recognition](docs/VISION.adoc).
- **Skills and integrations** (one line each, alphabetical; add yours on its own line):
  - Bitcoin Core and Lightning (LND) node status, read only ([connections](docs/CONNECTIONS.adoc))
  - Lightning node payments, channels and balances, read only, amounts for the owner only ([lightning](docs/LIGHTNING.adoc))
  - BTCPay invoices and LNbits wallet balance, read only ([payments](docs/PAYMENTS.adoc))
  - Docker container status, read only
  - Doorbell and parcel announcements ([doorbell](docs/DOORBELL.adoc))
  - Downloads progress, read only ([downloads](docs/DOWNLOADS.adoc))
  - Family calendar: what's on today and tomorrow, read only ([calendar](docs/CALENDAR.adoc))
  - Family photo slideshows from Immich, read only ([Immich photos](docs/IMMICH.adoc))
  - Frigate door cameras: "Someone's at the front door" with a picture, and door history ([Frigate](docs/FRIGATE.adoc))
  - Home Assistant devices and music in any room ([Home Assistant](docs/HOME-ASSISTANT.adoc))
  - Jellyfin library, read only
  - Jellyseerr film and series requests, only after your yes ([Jellyseerr](docs/JELLYSEERR.adoc))
  - Met Office weather ([weather](docs/WEATHER.adoc))
  - Server health, read only
  - Sofa now playing
- **TV**: `--tv` mode for Sofa Launcher, TV Settings driven by the remote, screen control (open apps and cameras, picture-in-picture, home, search YouTube/Netflix/Prime, watch history and resume; see [TV screen control](docs/SOFA-SCREEN.adoc)), a voice service for Sofa's Home-screen mic ([Sofa voice service](docs/SOFA-VOICE.adoc)), and the TV's volume by voice ("Nodie, turn it up", "set the volume to 30%", "mute"; see [TV volume](docs/VOLUME.adoc)).
- **Google account** (opt-in): sign in from the sofa with a code (YouTube read-only), then pick which subscribed channels Nodie tells you about. See [Google account](docs/GOOGLE.adoc).
- **Thinking before answering**: Settings → Advanced → Thinking → _Think before answering_ chooses Never, Automatic (the default) or Always. Thinking first helps her pick the right skill, but can delay her first word by up to about 3 seconds, so Automatic thinks only when a request needs it, and a thinking pass that has not started answering within 3 seconds is dropped for a fast one. Her hidden reasoning is never spoken, saved or logged. See [Unmute](docs/UNMUTE.adoc#think-before-answering).
- **Updates and diagnostics**: container update monitoring and health alerts (below).

### Things to say

Controls need her name at the start of the sentence; ordinary questions do not. From Sofa's Home-screen mic button the name is optional, but microphone and speaker controls are not available there.

| Say | What happens |
|---|---|
| "Nodie, mute yourself" / "Nodie, stop listening" | Speaker mute / microphone off |
| "Nodie, go full screen" / "Nodie, exit full screen" / "Nodie, hide yourself" | Window controls (compact mode) |
| "Nodie, open settings" / "Nodie, open the faces settings" | Opens Settings, optionally at People |
| "Nodie, learn my face and voice" / "get to know me" / "learn my face" / "learn my voice" | Starts the guided set-up; it asks for consent first. The same guide is the _Set up face and voice_ button at the top of Settings → People |
| "Nodie, open Netflix" / "Nodie, go home" / "Nodie, search YouTube for bluey" | Sofa screen control |
| "Nodie, what was I watching on YouTube?" / "Nodie, put it back on" | Sofa watch history |
| "Will it rain tomorrow?" / "Nodie, turn the lounge lights off" | Weather / Home Assistant, where configured |
| "Nodie, play some jazz in the kitchen" / "pause the music" | Music through Home Assistant speakers, where allowed |
| "What's on tomorrow?" / "When's Sam's dentist appointment?" | Calendar (read only), where configured |
| "Nodie, show photos from last Christmas" / "Nodie, show me pictures of the beach" | Full-screen family photo slideshow from Immich, where configured (Left/Right browse, Back closes) |
| "Was anyone at the door this afternoon?" / "Who is it?" | Frigate door cameras, where configured |
| "Nodie, request Dune Part Two" / "What have we requested?" | Jellyseerr: she says the exact title back and requests it only after your yes |
| "Did that invoice get paid?" / "How much came in today?" | BTCPay / LNbits (read only), where configured |

## Appearance

Settings → Appearance controls how Nodie looks:

- **Show Nodie's face**: her portrait, with lips that move when she talks (see [lip sync](docs/LIP_SYNC.adoc)).
- **Blink and move when quiet**: short blinks, glances and tilts while she listens (see [idle motion](docs/IDLE_MOTION.adoc)).
- **Lip sync**: *Only when Nodie is on screen* (the default), *Always on* or *Off*. Lip sync shares the graphics card with the chat model, so it is loaded only while her full-size face can be seen and freed a minute after she leaves; she answers faster while it is not loaded (see [loading on demand](docs/LIP_SYNC.adoc)).
- **Theme**: *Standard* (her usual look), *Christmas*, or *Automatic*, which picks a seasonal theme while it is in season (Christmas from 1 to 31 December, by this computer's date) and Standard otherwise. In the Christmas theme Nodie wears a Santa hat, and full screen she gets a wintry background. **Christmas background**, shown only when Christmas can appear, chooses between *Snowy night* (the default: moonlit snowy hills, pines and a lit cottage, with snow falling over them), *Falling snow* (the same flakes over the usual backdrop, including Sofa's) and *Snowy evening by the tree* (a dim room by a lit tree, with snow outside the window). Changing the theme takes effect at once and does not interrupt a conversation.

You can also change these by voice, with her name or Sofa's mic button: "Nodie, switch to your Christmas theme", "Nodie, make yourself Christmassy", "Nodie, change your background to the Christmas scene", "Nodie, use your snowy night background", "Nodie, switch to your standard theme". Choosing a Christmas background while the theme is Standard turns the Christmas theme on too ("Christmas theme on, with the snowy night."). Voice changes are saved exactly as Settings saves them, so they persist and Settings shows them the next time it opens. "Your background" means hers and "Sofa's background" means Sofa Launcher's; see [TV screen control](docs/SOFA-SCREEN.adoc) for how a plain "the background" is decided.

The hat is a separate picture layered over her face, so speech and lip sync work exactly as usual; it follows her head during idle glances and tilts. In the small floating window it is cropped by her circle; full screen it sits above it. The Snowy night picture (`assets/christmas/night.webp`) is an original illustration generated with gpt-image for Nodie, with no people, characters or text. It is darkened behind her and towards the bottom, so her face, the controls and captions stay easy to read.

Snow falls only while Nodie fills the screen: it stops while she is off screen (her window hidden or minimised), in Sofa's screen-in-screen corner, and in a hidden browser tab. When the system asks for reduced motion the flakes stay still instead of falling. The flakes are drawn by a worker on one small canvas, 30 times a second, so the page's main thread (which also plays her voice and lip sync) does no work for them, and the GPU's share is one small texture; see [Performance](docs/PERFORMANCE_REVIEW.adoc#snow).

| Standard | Christmas: Snowy night |
|---|---|
| ![Nodie full screen in her usual look](docs/images/theme-standard.jpg) | ![Nodie in a Santa hat in front of a moonlit snowy landscape with a lit cottage, with snow falling](docs/images/christmas-night.jpg) |

| Christmas: Falling snow | Christmas: Snowy evening by the tree |
|---|---|
| ![Nodie in a Santa hat, with snow falling behind her](docs/images/christmas-snow.png) | ![Nodie in a Santa hat in front of a dim room with a lit Christmas tree](docs/images/christmas-scene.png) |

![Settings → Appearance on the TV, with the theme set to Automatic and the Christmas background below it](docs/images/theme-settings.png)

### Adding a theme

A theme is data, a stylesheet and pictures. Add an entry to `THEMES` in `lib/themes.js` with these fields:
- `id` and `name`.
- Optionally a `season` (`['MM-DD', 'MM-DD']`, which may wrap the new year) for Automatic.
- Optionally `headwear`: a picture worn above her face, with its box and contact shadow. It follows her head during idle motion.
- Optionally `particles`: how many snowflakes fall on the full screen (`modules/snowfall.js`; about 48 is plenty).
- Optionally `options`: its own choices, each a stored setting shown under Theme only for that theme.

Then:
1. Put its rules in `themes/<id>.css`, scoped by `body[data-theme="<id>"]`. Each option is also set as `data-theme-<option>` on the body. The stylesheet is loaded only while the theme shows.
2. Put its pictures in `assets/<id>/`.

Settings, the TV section list, validation, web mode and Automatic all pick the new theme up from the registry. Settings saved before themes existed (*Christmas look*: Off / On / Automatic) are moved to Standard / Christmas / Automatic on first start.

## Announcements from local apps

Start Nod.ie normally first, then let Sofa Launcher or another local app announce text:

```bash
nodie --say "Someone's at the front door"
# From this checkout:
npm start -- --say "Someone's at the front door"
```

`--say="Text"` also works. Quote the text as one shell argument, or pass `['--say', text]` in your launcher's process API. The command forwards to the running Electron instance without opening or focusing a window. If Nod.ie is not running, it prints a message and exits with code 1; malformed input exits with code 2. Cold startup normally enables listening, so announcements deliberately require an existing instance. A cold `--say` briefly acquires the single-instance lock to detect an existing instance, then releases it before exiting; a simultaneous normal launch can lose that race and should be retried. A successful forwarding process exits normally; this is best-effort delivery, not a playback acknowledgement.

Text must be a string of 1–200 Unicode characters after newlines/tabs are replaced with spaces, other control characters are stripped and whitespace is trimmed. Speech uses that cleaned text verbatim through TTS; it never goes to an LLM, memory or conversation history. The command does not start or resume listening or open a microphone. Existing realtime microphone audio is withheld from the conversation backend during announcement synthesis/playback. Speaker mute is respected.

At most one command is admitted per five seconds; extras are dropped. Up to five can wait, oldest first; text identical to one already waiting is dropped as a duplicate (`duplicate`), and a sixth is dropped (`queue-full`). A doorbell (or someone seen at the door) is never refused for a full queue: it goes ahead of the ordinary ones, and if five are waiting the oldest ordinary one is dropped to make room (`evicted`). At most three doorbell announcements wait at once; a fourth is dropped (`queue-full`), so one never pushes out another. Recording, user speech, response generation and buffered speech defer playback. While she is on screen, an announcement must begin within ten seconds of receipt, including synthesis time, or is dropped (`expired`). They do not interrupt a current utterance. Unavailable TTS produces a small notice without crashing.

**She waits until she is on screen.** While presence is `away` (see below) announcements are not spoken, so she never talks over whatever Sofa is showing. By default each one is shown as a silent pop-up banner through Sofa (see [docs/SOFA-SCREEN.adoc](docs/SOFA-SCREEN.adoc)). Once Sofa has shown it, she does not say it later. Announcements already waiting when she goes off screen are shown as pop-ups too, oldest first. Pop-ups stay within Sofa's limits: at most 2 in any 10 seconds and 4 in any 60 seconds. If Sofa cannot show it (screen locked, rate limited, an older Sofa, or no Sofa), or Settings → Advanced → Announcements → _When I'm off screen_ is set to *Wait until I'm back*, it is held. The main process will not hand one over while away, and the page's announcement poll does nothing until she is back. An announcement already playing stops when she goes away and is said again when she is back; this happens once (logged `interrupted`), and if it is cut off a second time it is dropped (`interrupted-again`). One the page had been handed but not yet played goes back to the main process and is held too. When she comes back (`here`), held announcements play in order, at least five seconds apart. If more than one was held and she was really away (three seconds or more, not a brief flicker of presence), the first begins "While you were away:". The queue never holds more than five, including announcements put back; if one is put back into a full queue, the newest ordinary one is dropped (`queue-full`). A doorbell waiting is offered as a pop-up before the rest. Each is held for up to 15 minutes from when it arrived, then dropped (`expired-away`); set `ANNOUNCEMENTS_HOLD_MINUTES` (0–1440) in `.env` to change that (blank means the default). Settings → Advanced → Announcements shows how many are waiting ("2 waiting for you"), never their text.

Settings → Advanced → Announcements → **Spoken announcements** defaults ON. When OFF, commands are ignored and logged without their text. This is a local convenience interface for apps running in the same Electron user profile, not an authenticated messaging service.

**New episodes and films.** Optionally, Sonarr and Radarr can tell Nod.ie when an episode or film has been imported ("A new episode of _Series_ is ready: series 2, episode 3."). It is off by default: set `MEDIA_WEBHOOK_SECRET` in `.env`, turn on Settings → Advanced → Announcements → **New episodes and films**, and add a _Webhook_ connection in Sonarr/Radarr. The lines go through the same queue, so while she is off screen they go out as a silent pop-up banner or wait until she is back, per Settings. Setup, addresses for Docker and firewall notes: [installation](docs/INSTALLATION.adoc) (New episodes and films).

**New YouTube videos.** Optionally, Nod.ie can say when a followed channel posts a video ("New video from _Channel_: _Title_."). Off by default: turn on Settings → Advanced → Announcements → **New YouTube videos** and add channels by link or channel ID. She reads each channel's public feed about every 30 minutes (no API key) and announces only videos published after the channel was added. See [installation](docs/INSTALLATION.adoc) (New YouTube videos).

### On screen or not (`--presence`)

**The rule: no live microphone or camera when she is not visible.** Nod.ie is `here` only when both reasons agree:

1. **Her own window is visible.** Hidden (closed or sent to the tray), minimised or destroyed is `away`, whatever the launcher says. Showing or restoring her window re-evaluates. This holds in every mode, including compact and `--fullscreen`, which have no launcher. A window that has not been shown yet counts as hidden.
2. **The launcher says `here`.** Without a launcher (compact and `--fullscreen`) this is always `here`; `--background` starts it `away`.

A TV launcher tells Nod.ie whether she is on screen:

```bash
nodie --presence=away   # off screen: microphone and camera off
nodie --presence=here   # back on screen: turns back on only what `away` turned off
```

Like `--say`, it forwards to the running instance without opening, showing or focusing a window, and never starts Nod.ie: if she isn't running it exits 0 and does nothing (malformed values exit 2). Repeats are ignored.

- The main process holds the value, so reloading the window while away comes back with the microphone off. Her page is told on every change.
- **Fails closed.** Until main has answered, or if it cannot (no presence bridge, a failed or unexpected `presence-get`), the page treats her as away. A `here` from the launcher (socket or `--presence`) while no window is visible is held, not applied: the reply says `away` and the log says `presence.held`; it takes effect when her window is shown.
- **Main enforces it too.** Audio and frames from the page (`voice-turn`, `face-analyse`, `journal-frame`, `vision-analyse`, `speaker-analyse`, `enrol-face-frame`, `enrol-voice-clip`) are dropped while away with a neutral "off screen" result, logged once per source (`capture.dropped`, code only); media permission requests and checks are refused. This is a backstop for a renderer bug; the page should never send them.
- Window occlusion (another window drawn on top of hers) cannot be detected by Electron on Linux, so it is not a reason; on the TV the launcher covers it with `away`.
- An `away` that arrives during start-up, before the microphone has opened, keeps it closed; `here` then opens it.
- While away, only `here` reopens the microphone or camera. Curiosity holds back, `--say` announcements wait until she is back (and never listen), and the page's media permission requests are refused. Switching the mic or camera while away (button, mute shortcut) changes what `here` turns back on, not the device.
- **Camera on when she is on screen** (Settings → Privacy, on by default): the camera comes on with her and she can see the room, which pauses her tools while it is on; it goes off when she is away *or* in Sofa's screen-in-screen corner (stricter than the mic, which stays on in the corner). Switched off by hand, it stays off until she next comes on screen. See [docs/VISION.adoc](docs/VISION.adoc).
- **One gate for new features.** Anything that would open Nod.ie's own microphone or camera (enrolment, curiosity, ...) asks first and does nothing on `false`: `presenceGate.mayCapture('<source>')` in the main process, or `NodieRenderer.mayCapture('mic' | 'camera', '<source>')` in the page. See `lib/presence.js`.
- Guided enrolment obeys the gate: `away` closes an open guide and its camera and microphone, and the guide will not start while she is off screen (Settings shows "Nodie is off screen. Open her from the launcher first, then try again.").
- The Sofa voice service (`ask`, `transcribe`; see [docs/SOFA-VOICE.adoc](docs/SOFA-VOICE.adoc)) is not gated: Sofa supplies the audio from its own push-to-talk mic and Nod.ie's devices stay closed. While away she is never `in-conversation`.
- Sofa can also send presence over Nod.ie's voice socket without spawning a launch: `{"v":1,"type":"presence","value":"away"|"here"}` on `$XDG_RUNTIME_DIR/nodie/voice.sock` applies it the same way (no window shown, repeats are no-ops), and `ping` reports it. See [docs/SOFA-VOICE.adoc](docs/SOFA-VOICE.adoc).
- `--background` starts her away (no window); `--background --presence=here` sets the launcher's reason to here, but with no window she is still away until she is shown. Showing her (a plain launch, the tray, Ctrl+Shift+A) sets here. `--presence` without `--background` still never starts her.

Sofa Launcher sends `away` and `here` when Nod.ie leaves or returns to the screen (foreground, or either window of a screen-in-screen pair), over the voice socket, and re-asserts the value every 30 seconds.

Local voice mode uses the configured `LOCAL_TTS_URL` service. Unmute mode connects directly to moshi at `KYUTAI_TTS_URL` (default `ws://127.0.0.1:8089`), using the selected `VOICE_MODEL`. The TTS port must be reachable from the Nod.ie host. A loopback binding on the speech server is accessible only from that server; other computers need a reachable `KYUTAI_TTS_URL` (for example via an SSH tunnel or private network). Otherwise `--say` falls back to the visible **Announcement unavailable** notice even when conversation works. The Unmute conversation backend on port 8767 does not provide this standalone TTS endpoint, and there is no TTS proxy in unmute-backend yet. No service is started automatically. See [installation](docs/INSTALLATION.adoc).

## Updates and security

Docker monitoring checks running containers at startup and every six hours while Nod.ie runs. It reports available releases, image changes and selected security advisories. Unknown or unreachable sources are reported explicitly; this is not a comprehensive vulnerability scanner. Desktop settings provide review and confirmation before supported Compose updates. Version migrations and managed stacks require their official update procedure.

```bash
npm run security:scan
```

Nod.ie does not expose Docker administration through the browser or execute payments or shell commands through conversation. The one conversational memory write, Unmute mode's `save_memory`, runs only when the current utterance addresses Nod.ie by name and asks her to remember that note, checked fail-closed against the real transcript; voice-written notes are tagged with their source and time. Local mode has no memory-write tool. See [responsible disclosure](SECURITY.md) and [update monitoring](docs/SECURITY_UPDATES.adoc).

## Diagnostics

Health/activity monitoring samples container state and host resource pressure every minute. Settings shows alerts and bounded application logs; local voice can explain a read-only diagnostic snapshot. See [monitoring scope and logging](docs/DIAGNOSTICS.adoc). These signals are not proof of an intrusion.

## Documentation and contributions

Canonical documentation is in [`docs/*.adoc`](docs/TECHNICAL_SOLUTION_DOCUMENT.adoc). Install the gems in `docs/Gemfile`, then run `npm run docs` to build the branded technical solution PDF. Generated PDFs are not committed.

See [contributing](CONTRIBUTE.md), [installation](docs/INSTALLATION.adoc), [testing](docs/TESTING.adoc), [memory](docs/MEMORY.adoc), [Sofa voice service](docs/SOFA-VOICE.adoc) and [troubleshooting](docs/TROUBLESHOOTING.adoc). Older Markdown design notes describe historical implementations.

Public repository: https://github.com/KnowAll-AI/Nod.ie. Licensed under [MIT](LICENSE).
