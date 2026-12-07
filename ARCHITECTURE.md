# Nod.ie Architecture Guide

> **Historical.** This guide describes the early Unmute-only design. Several files it names (`renderer-common.js`, `renderer-electron.js`, `renderer-web.js`) no longer exist, and the app now uses a preload bridge with context isolation. The current design is in [docs/SOLUTION_DESIGN.adoc](docs/SOLUTION_DESIGN.adoc) and the other chapters of [docs/TECHNICAL_SOLUTION_DOCUMENT.adoc](docs/TECHNICAL_SOLUTION_DOCUMENT.adoc).

This document explains how Nod.ie is built, its components, and how they work together to create a low-latency voice assistant.

## Overview

Nod.ie is an Electron-based desktop application that provides an always-available voice interface to AI models through Kyutai Unmute's real-time voice conversation system. It achieves <200ms response latency through careful architecture choices.

## Core Components

### 1. Electron Framework
- **Main Process** (`main.js`): Manages the application lifecycle, window creation, and system integration
- **Renderer Process**: 
  - `renderer-common.js`: Shared core functionality
  - `renderer-electron.js`: Electron-specific implementation
  - `renderer-web.js`: Web browser version for testing
- **Preload Script**: Not used (direct Node.js integration in renderer)

### 2. Audio Pipeline

#### Input Chain (Your Voice → AI)
```
Microphone → MediaRecorder → opus-recorder → Base64 Opus → WebSocket → Unmute
```

1. **Audio Capture** (`modules/audio-capture.js`)
   - Uses `opus-recorder` library for proper Opus encoding
   - Captures audio in 250ms chunks
   - Outputs Opus audio in OGG container format
   - Base64 encodes for WebSocket transmission

2. **WebSocket Streaming**
   - Sends via `input_audio_buffer.append` messages
   - No commit needed (Unmute processes continuously)
   - Low latency through small chunk sizes

#### Output Chain (AI → Your Ears)
```
Unmute → WebSocket → Base64 Opus → Decoder → AudioWorklet → Speakers
```

1. **Audio Reception** (`renderer.js`)
   - Receives `response.audio.delta` messages
   - Decodes Base64 to Uint8Array
   - Passes to audio playback module

2. **Audio Playback** (`modules/audio-playback.js`)
   - Uses `decoderWorker.min.js` for Opus decoding
   - Requires `decoderWorker.min.wasm` WebAssembly module
   - AudioWorklet (`audio-output-processor.js`) for low-latency playback
   - Direct connection to audio context destination

### 3. WebSocket Protocol

#### Connection Management (`modules/websocket-handler.js`)
- Connects to `ws://localhost:8765/v1/realtime`
- Automatic reconnection with exponential backoff
- Connection cleanup to prevent "too many connections" errors

#### Message Flow
1. **Session Configuration**
   ```javascript
   {
     type: 'session.update',
     session: {
       model: 'llama3.2:3b',
       voice: 'unmute-prod-website/ex04_narration_longform_00001.wav',
       instructions: { type: 'constant', text: systemPrompt }
     }
   }
   ```

2. **Audio Streaming**
   ```javascript
   {
     type: 'input_audio_buffer.append',
     audio: 'base64-encoded-opus-data'
   }
   ```

3. **Response Handling**
   - `response.audio.delta`: Audio chunks to play
   - `response.audio_transcript.delta`: What AI is saying
   - `conversation.item.input_audio_transcription.delta`: What you said

### 4. User Interface

#### Visual Design (`index.html`)
- Frameless, transparent window
- Circular overlay with gradient
- Always-on-top positioning
- Draggable via transparent background

#### State Management (`modules/ui-manager.js`)
- **Loading** (orange pulse): Initializing connections
- **Idle** (purple): Listening for input
- **Muted** (red): Not capturing audio
- **Thinking** (yellow spin): Processing
- **Speaking** (audio ring): Visualizing audio

#### Audio Visualization
- Uses Web Audio API AnalyserNode
- Real-time frequency data visualization
- Canvas-based waveform rendering
- Synchronized with actual audio levels

## Key Architecture Decisions

### 1. Electron Over Web App
- System-wide hotkeys (Ctrl+Shift+Space)
- Always-on-top overlay
- Native audio device access
- No browser security restrictions

### 2. WebSocket Over REST
- Real-time bidirectional streaming
- Low latency audio transmission
- Continuous conversation flow
- No request/response overhead

### 3. Opus Codec Choice
- Optimized for voice
- Low bitrate with high quality
- Hardware acceleration support
- Standard in WebRTC/VoIP

### 4. AudioWorklet Over Audio Element
- Sample-accurate timing
- Low latency playback
- No main thread blocking
- Direct audio graph integration

### 5. Modular Architecture
- Separate concerns (audio, UI, networking)
- Easier testing and debugging
- Reusable components
- Clear data flow

## Loading State Detection

Nod.ie implements intelligent loading state management to ensure a smooth user experience:

### Loading State Components
1. **Visual Feedback**: Orange pulsing animation with "Loading Nod.ie..." text
2. **Connection Detection**: Monitors WebSocket connection to Unmute backend
3. **Resource Loading**: Tracks avatar video/image loading status
4. **User Interaction**: Prevents actions until fully loaded

### Loading State Flow
```javascript
// Initial state
state.isLoading = true
showLoadingText("Loading Nod.ie...")

// WebSocket connection established
ws.onopen → checkIfFullyLoaded()

// All resources ready
state.isLoading = false
hideLoadingText()
setStatus('idle')
```

### Loading Indicators
- **Center Text**: Status messages appear in the center of the circle
- **Pulse Animation**: Gentle scale animation (1.0 → 1.02 → 1.0)
- **Orange Gradient**: Visual distinction from other states
- **10s Timeout**: Fallback if connection fails

### Benefits
- Users know when Nod.ie is ready
- Prevents errors from premature interaction
- Clear feedback during slow connections
- Graceful handling of connection failures

## Performance Optimizations

### Audio Latency Reduction
1. **Small chunk sizes** (250ms) balance latency vs reliability
2. **Direct audio path** through AudioWorklet
3. **Pre-initialized audio contexts** avoid startup delay
4. **Continuous streaming** without buffering entire responses

### Resource Management
1. **Pause when hidden** to save CPU
2. **Single WebSocket connection** properly managed
3. **Cleanup on close** prevents resource leaks
4. **Efficient visualization** with requestAnimationFrame

## Integration Points

### Unmute Backend Services
- **unmute-backend**: Main orchestrator on port 8000 (regular) or 8001 (MCP version)
- **unmute-stt**: Speech-to-text using Moshi models
- **unmute-tts**: Text-to-speech using Moshi models  
- **ollama**: LLM inference backend
- **musetalk** (optional): Lip-sync avatar generation on port 8766

All services run on the `ai-stack` Docker network for inter-service communication.

### Audio gate (who is Nodie listening to?)
Nodie sits by the family TV, so most speech she hears is not for her. The gate decides which
speech becomes a turn. In Unmute mode it runs in the backend, where STT words become model turns:
`unmute-service/audio_gate.py` holds the decisions and `prepare-audio-gate.py` wires them into the
generated `unmute_handler.py` (run by `prepare-backend.py`, mounted by `compose.override.yml`).

| Where in Unmute | Upstream behaviour | With the gate |
|---|---|---|
| `_stt_loop` (each STT word) | first word over her reply interrupts her (not while a tool runs) | held out of history, transcript and speaker attribution; interrupts only on her name, or (nothing playing, no tool running) a stop word ("stop", "wait", "quiet", "enough", "cancel", "pause", "shush", "no no", "no!") or 2+ meaningful words within 3 s; within 2 s of an accepted turn it merges into that turn instead (once per turn, never while a tool runs) |
| `receive` (voice activity) | any speech after 3 s interrupts her | off; the word rule decides |
| `receive` (after the pause flush) | every utterance goes to the model | `_nodie_end_turn`: push-to-talk and addressed speech (her name anywhere, including in a merged fragment) always pass. While Sofa reports media playing, otherwise only a reply within 5 s (10 s after her question) of her answering someone who addressed her, used push-to-talk or interrupted her, at most 12 s long and either ≤12 words or a question (`media-unaddressed`). With nothing playing: an unbroken un-named monologue (25 s+, 50+ words) is dropped (`monologue`). Outside the quiet-room follow-up window, only what is clearly not for her is dropped without calling the model (`unaddressed-idle`): an un-named statement of more than 6 words that does not look aimed at her. Aimed means ≤20 words and second person, a question (including which/whose), an imperative from a short verb list, a first-person request ("I need", "I want", "can we", "let's"), a short on/off/up/down/please command, a greeting ("good morning"), a repeat request ("pardon", "again") or an introduction ("my name is"). Shorter speech goes to the model, which answers, asks "Was that for me?" once, or replies `<silent>`. The quiet-room window is 15 s after her reply to speech that was for her (named, push-to-talk, interruption, merged or aimed); a reply to any other turn does not renew it. A short yes/no within 10 s of "Was that for me?" is always heard. On the toolbench cases, all 43 requests with an expected tool or answer pass this rule, and 6 of the 12 overheard TV/family lines are dropped before the model. Merged and interruption turns get the length checks; while media plays an un-named merged fragment over 6 words is dropped (not answered, saved or attributed: `nodie.trim` tells the client to keep only the original's words) and the original turn answered |
| reply stream | — | the model is told per turn whether something is playing and whether it was addressed by name. A `<silent>` reply (the prompt's sentinel for speech clearly not meant for her) is never spoken: its first tokens are held until they cannot be the sentinel, then the reply and the user turn are dropped (`nodie.turn` outcome `silent`). A turn that used her name or push-to-talk is never silenced: the reply is regenerated once with a nudge, then "Sorry, I didn't catch that." "Was that for me?" is asked at most once until she is next addressed (a second one is treated as silence) and never opens a follow-up window. A sentinel in mid-reply is stripped. A reply repeating the previous one is cut before speech, regenerated once, then "Sorry, was that for me?" (skipped when the person asked her to repeat) |

Media state comes from Sofa's now-playing report, relayed by `modules/now-playing-relay.js` on
speech start and on any session event once 5 s old; a missing or stale (90 s+) report counts as nothing playing. While media plays,
only her name stops her mid-reply. Dropped speech is never sent to the model and never saved
(`modules/streaming-transcript.js` saves user speech only once she starts answering, and discards it on a gated or silent
`nodie.turn` event); its words are also kept out of speaker attribution (`recent_words`, `nodie.attributed_words`), which
records a word only once it joins an accepted user turn. Each turn emits a text-free `nodie.turn` event (outcome, reason,
interrupted, tool, latency, words, duration) that Nod.ie writes to its local `nodie.jsonl` log as `voice.turn`.
Push-to-talk is a session flag (`nodie_push_to_talk`) in Unmute mode and `voice.converse(audio, { pushToTalk: true })` in
local mode; the Sofa remote mic (#118) is its intended source, and there is no keyboard shortcut.
**On screen (`on-screen` reason).** While she is full screen and here (`lib/attention.js`; Settings → Privacy *Listen
without her name while she's on screen*, default on), every turn with nothing playing is addressed without her name, like
push-to-talk: never silenced, and she never asks "Was that for me?". On the desktop (visible, not full screen) only a turn
within 20 s of her finishing a reply counts. Sofa's corner, hidden, away or the setting off: her name is needed. Her page
sends the state as the session flag `nodie_attention` (`on-screen` / `window` / `off`); local mode reads it in-process.
It replaces only her name: command parsers, intent models and the recognised-speaker check are unchanged.
**"Was that for me?"** Off screen she asks it only about speech that clearly looks like a question or request to her
(`looks_aimed` and a question or request), and not again within 3 minutes (`CLARIFY_COOLDOWN_SEC`) unless she was
addressed since; otherwise she stays silent. A spoken refusal ("That wasn't for me") is never spoken: it is silence
(regenerated on an addressed turn). "Yes" / "It is for you" within 10 s of her clarification or of a turn she kept silent
on (nothing playing) counts as addressed, like her name.
**Name soundalikes.** Real-word soundalikes heard on the TV ("Navy", "Naughty", "Nadia", ...; `SOUNDALIKE_PATTERNS` in
`modules/name-variants.js`, copied in `audio_gate.py`) address her only at the very start, followed by a command or a
question; the wake word strips the same list. "Nogi" and "Nadie" are full name variants.
Why deterministic rules: on the deployed 9b model the prompt's `<silent>` was chosen for only **1 of 36** overheard
TV/family cases in the toolbench (0 false silences on 150 real requests), so the model path is safe but nearly inert. Do
not rely on the model for silence; the media, monologue and idle-unaddressed rules do the dropping, and their rates
(`voice.turn` `code`) are what to tune. Speaker-recognition audio for a turn is still sent for analysis while it is
being spoken, before the gate decides (unchanged from master); only its words are kept out of attribution.
Local mode applies the same rules (addressing, follow-up chaining, idle-unaddressed, `<silent>` with the name override, the single
clarification, the repeat fallback) via `lib/audio-gate.js`. Thresholds are constants at the top of `audio_gate.py`
(and `lib/audio-gate.js`); name variants that are also ordinary words ("naughty", "nerdy", "node e", "no d") count only
at the start of an utterance or as a vocative at its end.

#### TV live-test checklist (audio gate test plan)
Run on the TV with Unmute mode, Sofa reporting, and `nodie.jsonl` open (`voice.turn` lines carry no text). Repeat the
media-off items in local mode.
1. **Addressed, media off**: "Nodie, what's the weather?" is answered (`addressed`); "what's the time?" is answered (`open`).
2. **Addressed, media on**: play a programme with dialogue. "Nodie, what's this?" is answered; ten minutes of programme
   dialogue produce no replies (`gated` / `media-unaddressed`, or `silent`), and nothing from it appears in the transcript.
3. **Follow-up windows**: with media on, "Nodie, what's the weather?" then, within 5 s of her finishing, "and tomorrow?" is
   answered (`follow-up`); a second un-named follow-up after that reply is gated. After she asks a question, a reply up to
   10 s later is answered. After "Was that for me?", un-named speech is gated.
4. **Interruptions**: media off, "stop", "no no" or two words over her reply stop her; "okay" or "mm" do not. Media on, only
   her name stops her; programme dialogue (including "stop!") does not. While she runs a tool (weather), only her name stops her.
5. **Merge**: "What's the weather like?" … (pause) … "tomorrow?" within 2 s of the turn ending is answered as one question
   (`merged`, then `replied` / `merged`); a third fragment is not merged again.
6. **`<silent>` and gate rates**: with media on and off, count `voice.turn` lines by `status` / `code` over an evening
   (`gated` with `media-unaddressed`, `unaddressed-idle` or `monologue`; `silent`; `replied`). Expect `silent` to be rare:
   the benchmark had the 9b model choose `<silent>` for 1 of 36 overheard cases, so the deterministic codes carry the
   load. Check no `silent` follows an addressed turn, that longer family statements with the TV off are
   `unaddressed-idle`, and that real requests without her name ("what's the time?", "lights off", "I need the weather")
   are `open`.
7. **"Was that for me?"**: off screen, a short ambiguous question or request ("what about that one?") with nothing
   playing gets it once; a second within 3 minutes gets silence, and a vague fragment ("mm right") gets silence; using
   her name resets this. On screen (full screen, Settings option on) she never asks it.
8. **Sofa report cadence**: confirm the relayed report is refreshed about every 5 s during a session and that pausing or
   stopping media is reflected within a few seconds (an un-named question is then answered).
9. **Name mis-transcriptions**: say her name naturally several times at TV volume; note how Kyutai STT spells it and check
   it counts as addressed. Check "nobody", "you're so naughty" and "a nerdy joke" do not.
10. **Push-to-talk** (once #118 lands): pressing the Sofa remote mic and asking "what's this?" while media plays is
    answered (`push-to-talk`) and never silenced.
11. **Privacy**: grep `nodie.jsonl` for words spoken during the test; none appear.

### External Services
- **n8n webhooks**: Automation and notifications
- **LND (planned)**: Lightning Network integration
- **MCP servers (planned)**: Extended capabilities

## Security Considerations

1. **Local-only by default**: WebSocket to localhost
2. **No cloud dependencies**: All processing local
3. **No audio recording**: When `allow_recording: false`
4. **Mute control**: User controls when listening

## Development Workflow

### Adding Features
1. Identify the component (main/renderer/module)
2. Follow existing patterns
3. Test with appropriate test suite
4. Update documentation

### Debugging
1. **Developer Tools**: Right-click → Inspect
2. **Console Logging**: Extensive throughout
3. **Test Scripts**: Comprehensive test coverage
4. **Audio Test Page**: `tests/browser-test.html`

### Common Issues
- **Missing WASM**: Copy from node_modules
- **Audio Context Suspended**: User interaction required
- **WebSocket Errors**: Check Unmute is running
- **No Audio**: Verify decoder is working

## Testing Architecture

### Test Organization
- All tests located in `tests/` directory
- Playwright for UI testing (cross-platform consistency)
- Screenshots saved to `tests/screenshots/` (gitignored)
- Full console output captured for debugging

### Test Strategy
1. **Unit Tests**: Individual module functionality
2. **Integration Tests**: Component interactions
3. **E2E Tests**: Full voice conversation flow
4. **Visual Tests**: Screenshot-based regression testing

### Web Testing Mode
- Separate web version (`test-web.html` + `renderer-web.js`)
- Allows Playwright automation without Electron complexity
- Shared code via `renderer-common.js`
- Debug UI shows real-time status

## Available Voice Configuration

Nod.ie supports multiple voices through the Unmute system. Voices are configured via the `voice` parameter in the WebSocket session.

### English Voices

1. **Watercooler** (Default VCTK dataset voice)
   - Path: `unmute-prod-website/p329_022.wav`
   - Description: Natural conversational voice
   
2. **Quiz Show** (UK male, skeptical)
   - Path: `unmute-prod-website/freesound/519189_request-42---hmm-i-dont-knowwav.mp3`
   - Description: British male voice with a skeptical tone
   
3. **Gertrude** (Kind and sympathetic)
   - Path: `unmute-prod-website/freesound/440565_why-is-there-educationwav.mp3`
   - Description: Warm female voice, good for advice-giving
   
4. **Dev (news)** (Václav from Kyutai)
   - Path: `unmute-prod-website/developer-1.mp3`
   - Description: Developer voice, good for technical/news content
   
5. **Explanation** (Expresso dataset)
   - Path: `unmute-prod-website/ex04_narration_longform_00001.wav`
   - Description: Clear voice for explanatory content

### French/Multilingual Voices

6. **Charles** (Charles de Gaulle)
   - Path: `unmute-prod-website/degaulle-2.wav`
   - Description: Historical figure voice, speaks French/English
   
7. **Développeuse** (French developer)
   - Path: `unmute-prod-website/developpeuse-3.wav`
   - Description: French female developer voice
   
8. **Fabieng** (French business coach)
   - Path: `unmute-prod-website/fabieng-enhanced-v2.wav`
   - Description: Dynamic French voice with English mixed in

### Voice Configuration

Voice selection is configured in:
- Environment variable: `VOICE_MODEL`
- Config file: `~/.config/nodie/config.json`
- Session update message: `voice` parameter

## Future Architecture Considerations

### Planned Enhancements
1. **Wake word detection**: "Hey Nod.ie"
2. **Multi-model support**: Different LLMs
3. **Plugin system**: Extensible capabilities
4. **Cloud backup**: Settings sync

### Scalability
- Current: Single user, local instance
- Future: Multi-user with proper isolation
- Consideration: Resource pooling for models

## Testing Architecture

### Test Categories
1. **Unit Tests**: Individual modules
2. **Integration Tests**: Component interaction
3. **End-to-End Tests**: Full conversation flow
4. **Browser Tests**: Audio API compatibility

### Test Infrastructure
- `run-all-tests.js`: Complete test suite
- `run-non-electron-tests.js`: Fast feedback
- `serve-browser-test.js`: Interactive testing

## Conclusion

Nod.ie's architecture prioritizes:
- **Low latency** through streaming and direct audio paths
- **Reliability** through proper error handling and reconnection
- **User control** through simple, responsive interface
- **Extensibility** through modular design

The combination of Electron's desktop integration, WebSocket streaming, Opus audio codec, and Unmute's voice processing creates a responsive voice assistant that feels natural to use.