/**
 * Nod.ie voice service for Sofa Launcher (and other same-user apps on the TV).
 *
 * Sofa's mic button on its Home screen streams the user's speech here; Nod.ie transcribes it, runs
 * a Sofa screen command or answers with her local voice pipeline, and speaks the reply herself.
 * Sofa's on-screen keyboard uses the same socket for dictation (transcribe only). The protocol is
 * documented in docs/SOFA-VOICE.adoc; keep the two in step.
 *
 * Transport: Unix socket $XDG_RUNTIME_DIR/nodie/voice.sock, directory 0700 and socket 0600, so
 * only processes of the TV user can connect (the same model as Sofa's own control socket). Every
 * message in both directions is a frame: 1 kind byte ('J' JSON or 'A' audio), a 4-byte big-endian
 * payload length, then the payload.
 *
 * Privacy: audio and transcripts stay in memory. They are sent only to the local speech services
 * and to the client that sent the audio; the logger records event codes and durations only. A
 * transcript of an ask may appear in Nod.ie's on-screen debug stream, which shows nothing unless
 * Debug is switched on there (the existing rule for her own conversations). Dictation never does.
 */
const net = require('node:net');
const { EndOfSpeech, endsDangling } = require('../modules/end-of-speech');
// A pause after a dangling word ("search Netflix for") is someone still choosing the words: the turn waits this long, once.
const DANGLING_SILENCE_MS = 2500;
const { isAddressed, parseMedia } = require('./sofa-screen');
const NodieNames = require('../modules/name-variants');
const fs = require('node:fs/promises');
const path = require('node:path');
const { SURE_WAKE } = require('./home-assist');
const { wakeScore } = require('./wake-word');

const KIND = { json: 0x4a, audio: 0x41 };
const RATE = 16000, BYTES_PER_SECOND = RATE * 2;
const LIMITS = { json: 4096, audioFrame: BYTES_PER_SECOND, audioTotal: 30 * BYTES_PER_SECOND, minAudio: BYTES_PER_SECOND / 5, connections: 6 };
// askMs bounds listening + thinking; speaking has its own bound (speakBaseMs + reply chars at speakCharsPerSec, at most speakMaxMs).
// Endpointing: after speech, endpointSilenceMs of quiet ends listening; no speech within endpointNoSpeechMs is no-speech;
// endpointCapMs of listening ends it regardless.
// Wake: an "armed" heartbeat every heartbeatMs; wakeRingMs of audio held in memory, so a late report (or a long
// "Hey Nodie, open YouTube" in one breath) still finds the command; wakePrerollMs kept before the wake phrase. At most
// wakeSpanMaxMs after its start counts as the wake phrase (the rest goes to the endpointer, so a command a detector
// folded into the phrase is still heard). After the wake, wakeNoSpeechMs to start speaking (instead of endpointNoSpeechMs).
const TIMEOUTS = { headerMs: 2000, idleMs: 5000, transcribeMs: 20000, askMs: 60000, lingerMs: 1000, contextMs: 120000, speakBaseMs: 10000, speakCharsPerSec: 12, speakMaxMs: 120000, endpointSilenceMs: 1000, endpointNoSpeechMs: 4000, endpointUnclearCapMs: 8000, endpointCapMs: 15000, partialMs: 400, partialMinNewMs: 300, partialMaxAudioMs: 10000, partialQuietMs: 300, heartbeatMs: 5000, wakeRingMs: 8000, wakePrerollMs: 300, wakeSpanMaxMs: 2000, wakeNoSpeechMs: 6000 };
const VAD_FRAME_MS = 20, VAD_FRAME_BYTES = RATE * 2 * VAD_FRAME_MS / 1000;
// Sound: a frame above half the endpointer's voiced threshold (soft or far-field speech), and above twice the
// line's floor. no-speech is only given when there was no sound in the last second and under 250 ms of it
// overall; otherwise Whisper decides. The floor is the quietest second's 20th-percentile frame: speech has gaps
// between syllables, so its floor stays low, while a steady hum's floor is the hum, which then stops counting.
// Clear speech is 3x the floor (at least 0.012); with under 250 ms of it by unclearCapMs, listening stops. Then
// every frame is recounted against the final floor: only a flat line (under FLAT_MS at 1.5x the floor, at least
// 0.006) is no-speech; anything else, such as a short request over a hum, is transcribed.
const SOUND_LEVEL = 0.006, SOUND_RECENT_MS = 1000, SOUND_ENOUGH_MS = 250, CLEAR_LEVEL = 0.012, FLAT_MS = 120, FRAMES_PER_SECOND = 1000 / VAD_FRAME_MS;
// After the wake phrase the line is calibrated from the audio Nod.ie already holds, not from the first second after
// it (which may be the command itself, said in one breath): the floor from the ambient line before the wake
// (at least AMBIENT_MIN_MS of it), and the speaker's own level from the wake phrase. Sofa's echo-cancelled mic can be
// far quieter than a room mic, so a woken request's sound and clear-speech levels are these fractions of the wake
// phrase's level (never above SOUND_LEVEL / CLEAR_LEVEL, never below WAKE_MIN_LEVEL), not fixed room-mic levels.
const AMBIENT_MIN_MS = 500, WAKE_SOUND_RATIO = 0.15, WAKE_CLEAR_RATIO = 0.3, WAKE_MIN_LEVEL = 0.001;
// A no-command transcript keeps this much audio after the last sound heard (the tail of the last word).
const TAIL_MS = 300;
const SOURCES = ['push', 'wake'];
// Push-to-talk context: the last few ask turns, in memory only, so the next press can answer a question.
const CONTEXT_MESSAGES = 6;
const TYPES = ['ask', 'transcribe', 'ping', 'presence', 'screen', 'wake'];
const PRESENCE = ['away', 'here'];
// Sofa's screen report for the wake word's "home screen only" setting (lib/wake-word.js).
const SCREENS = ['home', 'app'];
// The wake phrase at the start of a woken request, when speech-to-text did not write it as her name: a greeting
// and/or a known soundalike ("Hey naughty", "Okay, no D", "Naughty,"). Never "greeting + any word".
// The one soundalike list (modules/name-variants.js SOUNDALIKE_PATTERNS, "node e" first), shared with the audio gate.
const WAKE_SOUNDALIKE = NodieNames.SOUNDALIKE_SOURCE;
const WAKE_PREFIX = new RegExp(`^\\W*(?:(?:hey|hi|ok|okay)\\b[\\s,.!?]*)?(?:${WAKE_SOUNDALIKE}\\b[\\s,.!?:;-]*)?`, 'i');
/** Remove the wake phrase from a woken transcript (her real name is left for the address parsers). */
const stripWake = text => isAddressed(text) ? text : (text.replace(WAKE_PREFIX, '').trim() || text);
/**
 * A woken turn's wake phrase as speech-to-text heard it but WAKE_PREFIX does not list ("no dear, go home", "Hey
 * noted, go home.", "nadia open YouTube"). Only ever used on a turn her own detector woke, where the wake phrase is
 * known to be there. The lead is the first 1-3 words (an optional greeting and one or two name words, with no comma
 * or full stop before its last word, and no negation in it). With speech-to-text word timings, it must end inside
 * the wake phrase the detector heard (spanEnd seconds into the audio, plus LEAD_MARGIN_S) and its sound skeleton (see
 * skeleton()) be within two edits of "nodie"'s (nVdV). Without timings, within one edit and at least as long.
 * Returns the command, '' when the lead is all there is.
 */
const LEAD_MARGIN_S = 0.25, LEAD_GREETING = /^(?:hey|hay|hi|ok|okay|a|eh)$/, NAME_SKELETON = 'nVdV';
// Never part of a misheard name, whatever the timings say: the whole negative family must reach the parsers' guards
// ("never go home", "Hey nobody go home" are not "go home"). The one exception is "no" followed by one of the second
// halves speech-to-text writes for "Nodie" ("no dear", "no dee"), never any other word ("no turn …", "No TV").
const LEAD_NEGATION = /^(?:no|not|nor|none|nobody|nothing|nowhere|noone|never|neither|nope|nah|naw|nay|cannot|do|[a-z]+n't|(?:do|does|did|is|are|was|were|has|have|had|wo|ca|could|would|should|must|need|ai|might|sha)nt)$/;
const NAME_SECOND_HALF = /^(?:dear|deer|dee|de|di|die|dy|d)$/;
const negativeLead = words => words.some((word, i) => LEAD_NEGATION.test(word) && !(word === 'no' && i === 0 && words.length === 2 && NAME_SECOND_HALF.test(words[1])));
/** Rough sound shape of a word: "kn" is "n", "gh" is silent, t and d sound alike, an r after a vowel is silent (non-rhotic), doubled letters and vowel runs collapse. */
const skeleton = word => word.toLowerCase().replace(/[^a-z]/g, '').replace(/^kn/, 'n').replace(/gh/g, '').replace(/ph/g, 'f')
    .replace(/([aeiouy])r(?=[^aeiouy]|$)/g, '$1').replace(/t/g, 'd').replace(/(.)\1+/g, '$1').replace(/[aeiouy]+/g, 'V');
function editDistance(a, b) {
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const next = [i];
        for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        row = next;
    }
    return row[b.length];
}
function stripWakeLead(text, { words = null, spanEnd = null } = {}) {
    const tokens = String(text ?? '').trim().replace(/^\W+/, '').split(/\s+/).filter(Boolean);
    const timed = Array.isArray(words) && words.length === tokens.length && Number.isFinite(spanEnd) && words.every(w => Number.isFinite(w?.start) && Number.isFinite(w?.end)) ? words : null;
    if (!tokens.length || (timed && timed[0].start > spanEnd + LEAD_MARGIN_S)) return tokens.join(' ');
    for (let n = Math.min(3, tokens.length); n >= 1; n--) {
        const lead = tokens.slice(0, n);
        if (lead.slice(0, -1).some(t => /[,.!?;:]$/.test(t))) continue;
        const names = LEAD_GREETING.test(lead[0].toLowerCase().replace(/[^a-z]/g, '')) ? lead.slice(1) : lead;
        if (!names.length || names.length > 2) continue;
        const plain = names.map(t => t.toLowerCase().replace(/[^a-z']/g, ''));
        if (negativeLead(plain)) continue;
        // With timings the whole lead must lie inside the wake phrase; without them only a close match counts.
        if (timed && timed[n - 1].end > spanEnd + LEAD_MARGIN_S) continue;
        // Two name words split at her name's "d" ("no dear", "node e"), never elsewhere ("no go home").
        if (names.length === 2 && !(skeleton(names[0]).endsWith('d') || skeleton(names[1]).startsWith('d'))) continue;
        const shape = skeleton(names.join('')), distance = editDistance(shape, NAME_SKELETON);
        if (shape[0] === 'n' && (timed ? distance <= 2 : shape.length >= NAME_SKELETON.length && distance <= 1)) return tokens.slice(n).join(' ').replace(/^\W+/, '');
    }
    return tokens.join(' ');
}
/**
 * A woken turn's command: the wake phrase removed as WAKE_PREFIX knows it, else as stripWakeLead() hears it. Her real
 * name is left for the address parsers. '' when there is nothing but the wake phrase.
 */
function stripWoken(text, timing = {}) {
    text = String(text ?? '').trim();
    if (isAddressed(text)) return text;
    // WAKE_PREFIX found a name (not just a greeting such as the "Hey" of "Hey noted, go home"): that is the phrase.
    const matched = text.match(WAKE_PREFIX)?.[0] || '';
    if (/\w/.test(matched) && !/^\W*(?:hey|hi|ok|okay)\b\W*$/i.test(matched)) return text.slice(matched.length).trim();
    const lead = stripWakeLead(text, timing);
    // No name heard in the lead: as before, only a greeting is removed.
    return lead !== text.replace(/^\W+/, '') ? lead : stripWake(text);
}
// Nothing but the wake phrase (or nothing at all): "Hey Nodie.", "Nodie?", "Hey naughty", "".
const WAKE_ONLY = new RegExp(`^\\W*(?:(?:hey|hi|ok|okay)\\b\\W*)?(?:(?:${NodieNames.NAME_SOURCE}|${NodieNames.START_PATTERNS.join('|')}|${WAKE_SOUNDALIKE})\\b\\W*)?$`, 'i');
const wakeOnly = text => WAKE_ONLY.test(String(text ?? ''));
// A partial caption that opens with the wake phrase as speech-to-text heard it ("hey naughty, open YouTube") reads
// "Hey Nodie, open YouTube" on Sofa's voice bar. Woken by her detector: her name or any known soundalike, with or
// without a greeting. Otherwise (Record) only with a greeting, so "Naughty dog games" is left alone. Display only.
const WAKE_LEAD = new RegExp(`^\\W*(?:(hey|hi|ok|okay)\\b[\\s,.!?]*)?(?:${NodieNames.NAME_SOURCE}|${NodieNames.START_PATTERNS.join('|')}|${WAKE_SOUNDALIKE})\\b[\\s,.!?:;-]*`, 'i');
const wakeCaption = (text, woke) => {
    const match = text.match(WAKE_LEAD);
    if (!match || (!woke && !match[1])) return text;
    const rest = text.slice(match[0].length);
    return rest ? `Hey Nodie, ${rest}` : 'Hey Nodie';
};
// The reply when "Hey Nodie" is followed by nothing: shown on Sofa's voice bar (quiet), not an error.
const WAKE_PROMPT = 'Yes?';
const MESSAGES = {
    busy: "I'm busy with another request. Try again in a moment.",
    'in-conversation': "I'm already listening in my own window. Just talk to me there.",
    invalid: "That request wasn't understood.",
    'too-long': 'That was longer than 30 seconds.',
    timeout: 'That took too long, so I stopped.',
    'no-speech': "I didn't catch anything.",
    unavailable: "My speech services aren't available right now.",
    'not-addressed': 'Say my name first, like "Nod.ie, open Netflix".',
    ignored: 'That sounded like the TV, so I ignored it.',
    'wake-unavailable': "The wake word isn't available right now.",
    failed: 'Something went wrong. Try again.'
};

class FrameError extends Error { constructor(code) { super(code); this.code = code; } }

const runtimeDir = () => process.env.XDG_RUNTIME_DIR || (typeof process.getuid === 'function' ? `/run/user/${process.getuid()}` : '');
const voiceSocketPath = () => { const dir = runtimeDir(); return dir ? path.join(dir, 'nodie', 'voice.sock') : null; };
const uid = () => typeof process.getuid === 'function' ? process.getuid() : null;

function encodeFrame(kind, payload) {
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const head = Buffer.alloc(5); head[0] = kind; head.writeUInt32BE(body.length, 1);
    return Buffer.concat([head, body]);
}
// Every outgoing JSON frame must fit LIMITS.json (4096 bytes, UTF-8, after JSON encoding): Sofa aborts the
// request on a bigger one. Text fields get byte budgets (a result carries both transcript and reply), then a
// final check shrinks the largest string until the frame fits. It never throws and never drops the frame.
const TEXT_BUDGET = { reply: 2400, transcript: 1000, text: 3000, caption: 1500, message: 400 };
const ELLIPSIS = '…';
const graphemes = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
/** Cut text to at most maxBytes of UTF-8, ending in "…", never splitting a character or grapheme cluster. */
const utf8Bytes = text => Buffer.byteLength(text);
/** Bytes a string takes inside a JSON frame (escapes such as \u0001 included, quotes not). */
const encodedBytes = text => Buffer.byteLength(JSON.stringify(text)) - 2;
/**
 * size: how to measure (UTF-8 bytes by default, or encodedBytes for the room a string takes once JSON-escaped).
 * The text is walked lazily and the walk stops at the budget, so a huge string costs only what is kept.
 */
function truncateBytes(text, maxBytes, size = utf8Bytes) {
    if (typeof text !== 'string' || size(text) <= maxBytes) return text;
    const room = maxBytes - size(ELLIPSIS);
    if (room < 0) return '';
    let out = '', used = 0;
    for (const item of graphemes ? graphemes.segment(text) : text) {
        const part = graphemes ? item.segment : item, bytes = size(part);
        if (used + bytes > room) break;
        out += part; used += bytes;
    }
    return out.trimEnd() + ELLIPSIS;
}
function capMessage(message) {
    const capped = { ...message };
    for (const [key, budget] of Object.entries(TEXT_BUDGET)) if (typeof capped[key] === 'string') capped[key] = truncateBytes(capped[key], budget);
    let body = JSON.stringify(capped);
    for (let round = 0; Buffer.byteLength(body) > LIMITS.json && round < 64; round++) {
        // Shrink the longest string (top level, or one level down such as action.status) by the excess.
        let target = null;
        const consider = (holder, key) => { const value = holder[key]; if (typeof value === 'string' && value && value !== ELLIPSIS && (!target || Buffer.byteLength(value) > Buffer.byteLength(target.holder[target.key]))) target = { holder, key }; };
        for (const key of Object.keys(capped)) {
            consider(capped, key);
            if (capped[key] && typeof capped[key] === 'object' && !Array.isArray(capped[key])) { capped[key] = { ...capped[key] }; for (const inner of Object.keys(capped[key])) consider(capped[key], inner); }
        }
        if (!target) break;
        // Measured as encoded bytes, so a heavily escaped string shrinks once by the right amount, to text plus "…".
        const current = encodedBytes(target.holder[target.key]);
        target.holder[target.key] = truncateBytes(target.holder[target.key], Math.max(encodedBytes(ELLIPSIS), current - (Buffer.byteLength(body) - LIMITS.json) - 16), encodedBytes);
        body = JSON.stringify(capped);
    }
    return body;
}
const jsonFrame = message => encodeFrame(KIND.json, capMessage(message));

/** Incremental frame reader. Throws FrameError('invalid' | 'too-long') on anything outside the contract. */
class FrameDecoder {
    constructor(limits = LIMITS) { this.limits = limits; this.buffer = Buffer.alloc(0); }
    push(chunk) {
        this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
        const frames = [];
        while (this.buffer.length >= 5) {
            const kind = this.buffer[0], length = this.buffer.readUInt32BE(1);
            if (kind === KIND.json ? length > this.limits.json : kind === KIND.audio ? length > this.limits.audioFrame || length % 2 : true) throw new FrameError(kind === KIND.audio && length > this.limits.audioFrame ? 'too-long' : 'invalid');
            if (this.buffer.length < 5 + length) break;
            const payload = this.buffer.subarray(5, 5 + length);
            this.buffer = this.buffer.subarray(5 + length);
            if (kind === KIND.audio) { frames.push({ kind: 'audio', payload: Buffer.from(payload) }); continue; }
            let message;
            try { message = JSON.parse(payload.toString('utf8')); } catch { throw new FrameError('invalid'); }
            if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.type !== 'string') throw new FrameError('invalid');
            frames.push({ kind: 'json', message });
        }
        return frames;
    }
}

/** Validate the first frame. Unknown fields are refused, as Sofa's own socket does. */
function parseHeader(message) {
    // presence and screen carry only their value; ask, transcribe and wake may describe their audio; ask may say
    // where it came from.
    const allowed = ['presence', 'screen'].includes(message.type) ? ['v', 'type', 'value'] : ['v', 'type', 'format', 'rate', 'channels', ...(message.type === 'ask' ? ['source'] : [])];
    if (message.source !== undefined && !SOURCES.includes(message.source)) throw new FrameError('invalid');
    if (message.type === 'presence' && !PRESENCE.includes(message.value)) throw new FrameError('invalid');
    if (message.type === 'screen' && !SCREENS.includes(message.value)) throw new FrameError('invalid');
    if (message.v !== 1 || !TYPES.includes(message.type) || Object.keys(message).some(key => !allowed.includes(key))) throw new FrameError('invalid');
    if (message.format !== undefined && message.format !== 's16le') throw new FrameError('invalid');
    if (message.rate !== undefined && message.rate !== RATE) throw new FrameError('invalid');
    if (message.channels !== undefined && message.channels !== 1) throw new FrameError('invalid');
    return message.type;
}

/** 16 kHz mono s16le PCM in a WAV container for the Whisper service (in memory only). */
function pcmToWav(pcm) {
    const out = Buffer.alloc(44 + pcm.length);
    out.write('RIFF'); out.writeUInt32LE(36 + pcm.length, 4); out.write('WAVEfmt ', 8);
    out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
    out.writeUInt32LE(RATE, 24); out.writeUInt32LE(BYTES_PER_SECOND, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34);
    out.write('data', 36); out.writeUInt32LE(pcm.length, 40); pcm.copy(out, 44);
    return new Uint8Array(out.buffer, out.byteOffset, out.length);
}
/** Endpointer levels (full scale) of each 20 ms frame of a buffer. */
function frameLevels(pcm) {
    const out = [];
    for (let at = 0; at + VAD_FRAME_BYTES <= pcm.length; at += VAD_FRAME_BYTES) out.push(level(pcm.subarray(at, at + VAD_FRAME_BYTES)) * 8192 / 32768);
    return out;
}
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))];
/** Loudness (0..1) of one audio frame, for the listening ring. */
function level(pcm) {
    const count = Math.floor(pcm.length / 2); if (!count) return 0;
    let sum = 0; for (let i = 0; i < count; i++) { const s = pcm.readInt16LE(i * 2); sum += s * s; }
    return Math.min(1, Math.sqrt(sum / count) / 8192);
}

async function prepareDirectory(dir) {
    try { await fs.mkdir(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || (uid() !== null && stat.uid !== uid())) throw new Error('Voice socket directory is not ours');
    await fs.chmod(dir, 0o700);
}
/** Remove a stale socket left by a crash; refuse a live one or anything that is not our socket. */
async function removeStale(file) {
    let stat;
    try { stat = await fs.lstat(file); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (!stat.isSocket() || (uid() !== null && stat.uid !== uid())) throw new Error('Voice socket path is not ours');
    const live = await new Promise(resolve => {
        const probe = net.createConnection({ path: file });
        const done = value => { probe.destroy(); resolve(value); };
        probe.once('connect', () => done(true)); probe.once('error', () => done(false));
        setTimeout(() => done(false), 500).unref();
    });
    if (live) throw Object.assign(new Error('Voice socket is already in use'), { code: 'EADDRINUSE' });
    await fs.unlink(file);
}

class VoiceService {
    /**
     * voice: LocalVoice (transcribe(wav, {filename, signal}), converse(null, {text, persist, speak, pushToTalk}), cancel()).
     * sofaScreen: SofaScreen (voiceCommand(text, {addressed})). speak(text, {signal, level}): Nod.ie speaks the reply.
     * isBusy(): null when free, or 'busy' / 'in-conversation' when Nod.ie's own window owns the voice.
     * speakerMuted(): true when her speaker is muted (her window's speaker button); replies are then not spoken.
     * presence: { get() → 'away' | 'here', set(value) } — the same path as a --presence launch (never shows a window).
     * endpointCheck(type): resolves null when every AI service this request uses is local, else a reason code (lib/ai-endpoints.js).
     * recallCheck(): the same for Reverie memory recall; when refused the answer is given without recall.
     * partials: re-transcribe while listening and send partial captions (main turns them on unless NODIE_VOICE_PARTIALS=0;
     *   see partialsEnabled). Never for Sofa's own wake audio; on for a request her wake word woke.
     * audioGate(pcm, {source}): wake-word audio check, resolves { allowed, code? }. Until one is given (#121), `wake` is not in caps.
     * wake: Nod.ie's own wake word (lib/wake-word.js): { available(), refusal(), staleIn(), setScreen(value),
     *   start({onWake, onError}) → { write(pcm), close() } }. A `wake` request streams Sofa's mic to the detector;
     *   when it fires, the same connection becomes an ask, addressed like push-to-talk. Use attachWake().
     */
    constructor({ file = voiceSocketPath, voice, sofaScreen, volume = null, speak, isBusy = () => null, speakerMuted = () => false, presence, endpointCheck = async () => null, recallCheck = async () => null, partials = false, audioGate = null, wake = null, logger, debug = () => {}, limits = {}, timeouts = {}, statusHz = 30, now = Date.now } = {}) {
        this.file = typeof file === 'function' ? file : () => file;
        Object.assign(this, { voice, sofaScreen, volume, speak, isBusy, speakerMuted, presence, endpointCheck, recallCheck, partials, audioGate, logger, debug, statusHz, now });
        this.attachWake(wake); this.armedSession = null;
        this.context = []; this.contextAt = -Infinity;
        this.limits = { ...LIMITS, ...limits }; this.timeouts = { ...TIMEOUTS, ...timeouts };
        this.sockets = new Set(); this.active = null;
    }
    async start() {
        const file = this.file();
        if (!file) throw new Error('No runtime directory for the voice socket');
        await prepareDirectory(path.dirname(file));
        await removeStale(file);
        const server = net.createServer(socket => this.accept(socket));
        server.maxConnections = this.limits.connections;
        await new Promise((resolve, reject) => { server.once('error', reject); server.listen(file, () => { server.off('error', reject); resolve(); }); });
        await fs.chmod(file, 0o600);
        this.server = server; this.path = file; this.inode = (await fs.lstat(file)).ino;
        server.on('error', () => this.logger?.write('error', 'voice-service.failed', { code: 'server-error' }));
        this.logger?.write('info', 'voice-service.started');
        return file;
    }
    async close() {
        const server = this.server; this.server = null;
        for (const socket of this.sockets) socket.destroy();
        if (!server) return;
        await new Promise(resolve => server.close(() => resolve()));
        // Only remove the socket we created, never one a newer instance put in its place.
        try { if ((await fs.lstat(this.path)).ino === this.inode) await fs.unlink(this.path); } catch { /* already gone */ }
    }
    accept(socket) {
        this.sockets.add(socket);
        const session = { socket, decoder: new FrameDecoder(this.limits), phase: 'header', audio: [], bytes: 0, state: 'idle', level: 0, caption: '', controller: new AbortController(), started: Date.now() };
        session.timer = setTimeout(() => this.fail(session, 'timeout'), this.timeouts.headerMs);
        socket.on('data', chunk => {
            if (session.phase === 'done') return;
            let frames;
            try { frames = session.decoder.push(chunk); }
            catch (error) { if (session.phase !== 'working') this.fail(session, error.code || 'invalid'); return; }
            for (const frame of frames) {
                if (session.phase === 'done') break;
                // While working, only a cancel counts (it also stops her speaking); late audio is ignored.
                if (session.phase === 'working') { if (frame.kind === 'json' && frame.message.type === 'cancel') this.cancel(session); continue; }
                this.frame(session, frame);
            }
        });
        socket.on('error', () => {});
        // The client closing the connection cancels whatever is in progress.
        socket.on('close', () => { this.sockets.delete(socket); if (session.phase !== 'done') this.cancel(session); });
    }
    frame(session, frame) {
        if (session.phase === 'header') {
            clearTimeout(session.timer);
            let type;
            try { if (frame.kind !== 'json') throw new FrameError('invalid'); type = parseHeader(frame.message); } catch (error) { this.fail(session, error.code || 'invalid'); return; }
            session.type = type;
            if (type === 'ping') { this.finish(session, { type: 'pong', v: 1, busy: Boolean(this.active || this.isBusy()), ...(this.presence ? { presence: this.presence.get() } : {}), caps: this.caps() }); return; }
            // Presence (Sofa re-asserts it every 30 s): allowed while busy and never touches an ask in progress.
            if (type === 'presence') {
                if (!this.presence) { this.fail(session, 'unavailable'); return; }
                this.presence.set(frame.message.value);
                this.finish(session, { type: 'ok', presence: this.presence.get() });
                return;
            }
            // Screen (Sofa re-asserts it every 30 s, and on every change): only the wake word uses it.
            if (type === 'screen') {
                if (!this.wake) { this.fail(session, 'unavailable'); return; }
                this.wake.setScreen(frame.message.value);
                this.finish(session, { type: 'ok', screen: frame.message.value });
                return;
            }
            // Wake (Sofa streams its echo-cancelled mic for "Hey Nodie"): armed until the wake word, end or close.
            if (type === 'wake') { this.arm(session); return; }
            const reason = this.active ? 'busy' : this.isBusy();
            if (reason) { this.fail(session, reason === 'in-conversation' ? 'in-conversation' : 'busy'); return; }
            session.source = type === 'ask' ? frame.message.source || 'push' : null;
            this.listen(session);
            return;
        }
        if (session.phase === 'armed') { this.armedFrame(session, frame); return; }
        clearTimeout(session.timer);
        session.timer = setTimeout(() => this.fail(session, 'timeout'), this.timeouts.idleMs);
        if (frame.kind === 'audio') {
            session.bytes += frame.payload.length;
            if (session.bytes > this.limits.audioTotal) { this.fail(session, 'too-long'); return; }
            session.audio.push(frame.payload); session.level = level(frame.payload);
            const heard = this.detect(session, frame.payload);
            if (heard === 'no-speech' && session.woke) this.noCommand(session);
            else if (heard === 'no-speech') this.fail(session, 'no-speech'); else if (heard) this.endpoint(session);
            return;
        }
        if (frame.message.type === 'cancel') { this.cancel(session); return; }
        if (frame.message.type !== 'end' || Object.keys(frame.message).length !== 1) { this.fail(session, 'invalid'); return; }
        this.endListening(session);
    }
    /** Start listening for an ask or transcribe (or a wake request that has just heard "Hey Nodie"). */
    listen(session) {
        const type = session.type;
        this.active = session; session.phase = 'listening';
        // Refuse before any audio leaves this process if a service is not local (checked once per request).
        session.check = Promise.resolve().then(() => this.endpointCheck(type)).catch(() => 'check-failed');
        session.check.then(code => { if (!code || session.phase === 'done') return; this.logger?.write('warn', 'voice-service.endpoint-refused', { code }); this.fail(session, 'unavailable'); });
        // Server-side endpointing on the incoming audio (energy, as in Nod.ie's own local voice session). A woken
        // request is calibrated from the audio held at the wake (see AMBIENT_MIN_MS); its no-speech window runs from
        // the wake report, so audio the detector reported late (already after the phrase) does not shorten it.
        const voice = session.wakeLevels?.voice, ambient = session.wakeLevels?.ambient ?? null;
        session.soundLevel = voice ? Math.min(SOUND_LEVEL, Math.max(WAKE_MIN_LEVEL, WAKE_SOUND_RATIO * voice)) : SOUND_LEVEL;
        session.clearLevel = voice ? Math.min(CLEAR_LEVEL, Math.max(2 * WAKE_MIN_LEVEL, WAKE_CLEAR_RATIO * voice)) : CLEAR_LEVEL;
        session.seedFloor = ambient;
        const noSpeechMs = session.woke ? this.timeouts.wakeNoSpeechMs + (session.lateMs || 0) : this.timeouts.endpointNoSpeechMs;
        session.vad = new EndOfSpeech(0, { trailingMs: this.timeouts.endpointSilenceMs, noSpeechMs, gapMs: 100, minVoiced: session.clearLevel, noiseFloor: ambient === null ? Math.min(0.003, session.clearLevel / 3) : Math.min(0.01, ambient) }); session.audioMs = 0; session.vadRest = Buffer.alloc(0); session.soundMs = 0; session.lastSoundAt = -Infinity; session.lastLoudAt = -Infinity; session.clearMs = 0; session.second = []; session.floor = ambient ?? 0; session.levels = [];
        session.listenTimer = setTimeout(() => this.endpoint(session), this.timeouts.endpointCapMs);
        if (type === 'ask') session.deadline = setTimeout(() => { session.timedOut = true; this.fail(session, 'timeout'); }, this.timeouts.askMs);
        session.timer = setTimeout(() => this.fail(session, 'timeout'), this.timeouts.idleMs);
        session.ticker = setInterval(() => this.status(session), Math.round(1000 / this.statusHz));
        // Never for Sofa's own wake audio: it would be transcribed and shown before the name check and the audio gate.
        // A request woken by Nod.ie's detector was addressed by the wake word itself, like a press of the mic button.
        if (this.partials && (session.source !== 'wake' || session.woke)) { session.partialStats = { runs: 0, captions: 0, ms: 0 }; this.schedulePartial(session, this.timeouts.partialMs); }
        this.setState(session, 'listening');
    }
    /** Attach Nod.ie's own wake word (lib/wake-word.js); a screen change then re-checks an armed request. */
    attachWake(wake) {
        this.wake = wake;
        if (wake) wake.onChange = () => this.checkArmed();
    }
    /**
     * A `wake` request: refuse (woke:false) when Settings or the screen do not allow it, else start the
     * detector and stay armed. Only an "armed" status now and every heartbeatMs, no 30 Hz stream.
     */
    arm(session) {
        // Off (the default) is a refusal even when the detector is not installed.
        if (this.wake?.refusal() === 'off') { this.disarm(session, 'off'); return; }
        if (!this.wake?.available()) { this.fail(session, 'wake-unavailable'); return; }
        if (this.armedSession) { this.fail(session, 'busy'); return; }
        const refusal = this.wake.refusal();
        if (refusal) { this.disarm(session, refusal); return; }
        session.phase = 'armed'; session.source = 'wake'; session.ring = []; session.samples = 0;
        this.armedSession = session;
        session.detector = this.wake.start({ onWake: (start, end, score) => this.woke(session, start, end, score), onError: () => this.fail(session, 'wake-unavailable') });
        if (session.phase !== 'armed') return;
        const armed = () => { if (!session.socket.destroyed && !session.socket.writableNeedDrain) session.socket.write(jsonFrame({ type: 'status', state: 'armed' })); };
        armed();
        session.heartbeat = setInterval(armed, this.timeouts.heartbeatMs);
        session.timer = setTimeout(() => this.fail(session, 'timeout'), this.timeouts.idleMs);
        this.scheduleStale(session);
        this.logger?.write('info', 'wake-word.armed');
    }
    /** "Sofa home screen only": disarm when the last home report goes stale. */
    scheduleStale(session) {
        clearTimeout(session.staleTimer);
        const stale = this.wake?.staleIn();
        if (stale !== null && stale !== undefined) { session.staleTimer = setTimeout(() => this.checkArmed(), stale + 50); session.staleTimer.unref?.(); }
    }
    /** Settings, presence or the screen changed: disarm an armed request that is no longer allowed. */
    checkArmed() {
        const session = this.armedSession;
        if (!session || session.phase !== 'armed') return;
        const refusal = this.wake?.refusal();
        if (refusal) this.disarm(session, refusal); else this.scheduleStale(session);
    }
    disarm(session, code) {
        this.logger?.write('info', 'wake-word.disarmed', { code, durationMs: Date.now() - session.started });
        this.finish(session, { type: 'result', woke: false });
    }
    armedFrame(session, frame) {
        clearTimeout(session.timer);
        session.timer = setTimeout(() => this.fail(session, 'timeout'), this.timeouts.idleMs);
        if (frame.kind === 'audio') {
            const start = session.samples;
            session.samples += frame.payload.length / 2;
            // Rolling buffer in memory only: just enough for the words around the wake phrase.
            session.ring.push({ start, data: frame.payload });
            const keep = session.samples - this.timeouts.wakeRingMs * RATE / 1000;
            while (session.ring.length > 1 && session.ring[0].start + session.ring[0].data.length / 2 <= keep) session.ring.shift();
            session.detector.write(frame.payload);
            return;
        }
        if (['end', 'cancel'].includes(frame.message.type) && Object.keys(frame.message).length === 1) { this.disarm(session, frame.message.type); return; }
        this.fail(session, 'invalid');
    }
    /**
     * The detector heard "Hey Nodie" between samples start and end: the same connection becomes an ask. score: its
     * confidence (0-1), or null when it reported none; Home Assistant's Assist path needs a sure wake to confirm a cover.
     */
    woke(session, start, end, score = null) {
        if (session.phase !== 'armed') return;
        // Something else is talking to her: stay armed, this one is ignored.
        if (this.active || this.isBusy() || this.wake.refusal()) { this.logger?.write('info', 'wake-word.ignored', { code: this.active || this.isBusy() ? 'busy' : 'refused' }); return; }
        clearInterval(session.heartbeat); clearTimeout(session.staleTimer); clearTimeout(session.timer);
        session.detector.close(); session.detector = null;
        if (this.armedSession === session) this.armedSession = null;
        // A wake phrase is short: anything the detector reported past wakeSpanMaxMs is treated as what followed it.
        end = Math.min(end, start + this.timeouts.wakeSpanMaxMs * RATE / 1000);
        const from = Math.max(0, start - this.timeouts.wakePrerollMs * RATE / 1000), parts = [];
        let first = null;
        for (const { start: at, data } of session.ring) {
            const stop = at + data.length / 2;
            if (stop <= from) continue;
            first ??= Math.max(at, from);
            parts.push(at >= from ? data : data.subarray((from - at) * 2));
        }
        // The split is measured from the first sample actually kept (the pre-roll may have left the ring already).
        const held = Buffer.concat(parts), split = first === null ? 0 : Math.min(held.length, Math.max(0, (Math.min(end, session.samples) - first) * 2));
        // Calibration: the ambient line before the pre-roll (its 20th-percentile frame) and the speaker's level in
        // the wake phrase (its 80th-percentile frame). A phrase no louder than twice the line calibrates nothing.
        const before = [];
        for (const { start: at, data } of session.ring) { if (at >= from) break; before.push(at + data.length / 2 <= from ? data : data.subarray(0, (from - at) * 2)); }
        const ambientLevels = frameLevels(Buffer.concat(before)), phraseLevels = frameLevels(held.subarray(first === null ? 0 : Math.min(split, Math.max(0, (start - first) * 2)), split));
        const ambient = ambientLevels.length * VAD_FRAME_MS >= AMBIENT_MIN_MS ? percentile(ambientLevels, 0.2) : null;
        const voice = phraseLevels.length >= 10 ? percentile(phraseLevels, 0.8) : null;
        session.wakeLevels = { ambient, voice: voice !== null && voice > 2 * (ambient ?? 0) ? voice : null };
        session.ring = []; session.held = held; session.wakeBytes = split; session.lateMs = (held.length - split) / BYTES_PER_SECOND * 1000;
        // The armed time is logged here; the ask's own durationMs starts now.
        session.wakeScore = wakeScore(score);
        // Only a bucket of the score, never the value: sure (0.8 and up, as lib/home-assist.js SURE_WAKE), unsure, or none.
        this.logger?.write('info', 'wake-word.heard', { durationMs: Date.now() - session.started, score: session.wakeScore === null ? 'none' : session.wakeScore >= SURE_WAKE ? 'sure' : 'unsure' });
        session.started = Date.now();
        session.socket.write(jsonFrame({ type: 'status', state: 'wake' }));
        session.type = 'ask'; session.woke = true;
        this.listen(session);
        // The wake phrase counts towards the transcript but not the endpointer (a pause after "Hey Nodie"
        // while the voice bar appears must not end listening); what followed it goes through as audio.
        if (split) { session.audio.push(Buffer.from(held.subarray(0, split))); session.bytes += split; }
        // Sofa shows "Yes?" as a live caption while she keeps listening for the command (a pause after the wake
        // phrase is fine); a partial caption with the command replaces it.
        session.caption = WAKE_PROMPT; session.partial = true; this.status(session);
        const after = held.subarray(split);
        for (let at = 0; at < after.length && session.phase === 'listening'; at += this.limits.audioFrame) this.frame(session, { kind: 'audio', payload: Buffer.from(after.subarray(at, at + this.limits.audioFrame)) });
    }
    /**
     * Woken, but the endpointer heard no speech after the wake phrase in the wake window. Never drop words: transcribe
     * what was held at the wake (pre-roll, the phrase and what followed it then) plus the audio after it up to the
     * last sound heard (and a short tail), or up to the end of the audio a partial caption heard words beyond the
     * wake phrase in, whichever is later (capped at endpointCapMs). The trailing silence is left out, as speech-to-text
     * can turn it into words. A command the detector folded into the phrase still goes through, and if there is
     * nothing but the wake phrase the reply is the "Yes?" prompt (run()), never a no-speech error.
     */
    noCommand(session) {
        session.noCommand = true;
        const all = Buffer.concat(session.audio), held = session.held?.length || 0;
        // levels[i] is the 20 ms frame at wakeBytes + i * VAD_FRAME_BYTES (the audio after the wake phrase).
        const sound = Math.max(session.soundLevel, 2 * session.floor);
        let last = -1;
        session.levels.forEach((value, i) => { if (value >= sound) last = i; });
        const heard = last < 0 ? 0 : (session.wakeBytes || 0) + (last + 1) * VAD_FRAME_BYTES + TAIL_MS * BYTES_PER_SECOND / 1000;
        const keep = Math.min(all.length, Math.max(held, Math.min(this.timeouts.endpointCapMs * BYTES_PER_SECOND / 1000, Math.max(heard, session.wordsBytes || 0))));
        session.audio = keep ? [all.subarray(0, keep)] : []; session.bytes = keep;
        this.logger?.write('info', 'wake-word.no-command', { code: keep > held ? 'after' : 'held' });
        this.endpoint(session);
    }
    /** "Hey Nodie" and nothing else: a quiet "Yes?" for Sofa's voice bar. */
    prompt(session) {
        this.finish(session, { type: 'result', transcript: '', reply: WAKE_PROMPT, spoken: false, quiet: true, prompt: true, source: 'wake' });
    }
    /** Feed audio to the endpointer in 20 ms steps (audio time): 'finished' once speech has ended or the cap is reached, 'no-speech' if none was heard in time. */
    detect(session, pcm) {
        let data = session.vadRest.length ? Buffer.concat([session.vadRest, pcm]) : pcm, ended = null;
        while (data.length >= VAD_FRAME_BYTES && !ended) {
            const frame = data.subarray(0, VAD_FRAME_BYTES); data = data.subarray(VAD_FRAME_BYTES);
            session.audioMs += VAD_FRAME_MS;
            const rms = level(frame) * 8192 / 32768;
            if (rms >= Math.max(session.soundLevel, 2 * session.floor)) { session.soundMs += VAD_FRAME_MS; session.lastSoundAt = session.audioMs; }
            if (rms >= Math.max(session.clearLevel, 3 * session.floor)) session.clearMs += VAD_FRAME_MS;
            // Partials only: clearly loud on its own, even when a first second of solid speech set the floor high.
            if (rms >= session.clearLevel) session.lastLoudAt = session.audioMs;
            session.second.push(rms); session.levels.push(rms);
            if (session.second.length === FRAMES_PER_SECOND) {
                const frames = session.second, floor = [...frames].sort((a, b) => a - b)[Math.floor(FRAMES_PER_SECOND / 5)];
                if (session.audioMs <= 1000) {
                    // The first second was scored with no floor yet: score it again against its own floor, or the
                    // ambient floor measured before the wake when that is lower (the first second may be all speech).
                    const first = session.floor = session.seedFloor === null ? floor : Math.min(session.seedFloor, floor);
                    session.soundMs = 0; session.clearMs = 0; session.lastSoundAt = -Infinity;
                    frames.forEach((value, i) => {
                        if (value >= Math.max(session.soundLevel, 2 * first)) { session.soundMs += VAD_FRAME_MS; session.lastSoundAt = (i + 1) * VAD_FRAME_MS; }
                        if (value >= Math.max(session.clearLevel, 3 * first)) session.clearMs += VAD_FRAME_MS;
                    });
                } else session.floor = Math.min(session.floor, floor);
                session.second = [];
            }
            // The hold ends as soon as more words come in: the normal silence applies again.
            if (session.danglingWait && session.caption !== session.danglingCaption) { session.danglingWait = false; session.vad.trailingMs = this.timeouts.endpointSilenceMs; }
            ended = session.audioMs >= this.timeouts.endpointCapMs ? 'finished' : session.vad.observe(rms, session.audioMs);
            if (ended === 'finished' && !session.danglingWait && session.audioMs < this.timeouts.endpointCapMs && endsDangling(session.caption)) {
                session.danglingWait = true; session.danglingCaption = session.caption; session.vad.trailingMs = DANGLING_SILENCE_MS; ended = null;
            }
            // Never any clear speech (steady noise, a hum the endpointer counts as voiced): stop early.
            if (!ended && session.audioMs >= this.timeouts.endpointUnclearCapMs && session.clearMs < SOUND_ENOUGH_MS) {
                // Recount against the floor as it is now (frames heard before a quieter second were scored too high).
                const above = Math.max(session.soundLevel, 1.5 * session.floor);
                // Not flat: end only once the line has been quiet for a second, so a far-field talker or someone
                // talking over the TV is not cut off mid-sentence (the 15 s cap still bounds it).
                ended = session.levels.filter(value => value >= above).length * VAD_FRAME_MS < FLAT_MS ? 'no-speech'
                    : session.audioMs - session.lastSoundAt >= SOUND_RECENT_MS ? 'finished' : null;
            }
            // The endpointer heard no clear speech in time: keep listening while there is still sound, end
            // listening (and transcribe) if there was some earlier, and only fail when it has all been quiet.
            // Sound is recounted against the floor as it is now first: frames scored while the floor was too high
            // (a first second of solid speech, said in one breath with the wake phrase) count after all.
            if (ended === 'no-speech') {
                const sound = Math.max(session.soundLevel, 2 * session.floor);
                let count = 0, last = -1;
                session.levels.forEach((value, i) => { if (value >= sound) { count++; last = i; } });
                session.soundMs = Math.max(session.soundMs, count * VAD_FRAME_MS);
                if (last >= 0) session.lastSoundAt = Math.max(session.lastSoundAt, (last + 1) * VAD_FRAME_MS);
                ended = session.audioMs - session.lastSoundAt < SOUND_RECENT_MS ? null : session.soundMs >= SOUND_ENOUGH_MS ? 'finished' : 'no-speech';
            }
        }
        session.vadRest = Buffer.from(data);
        return ended;
    }
    /** The server decided listening is over: tell the client, then carry on as if it had sent end. */
    endpoint(session) {
        if (session.phase !== 'listening') return;
        session.endpointed = true;
        if (!session.socket.destroyed) session.socket.write(jsonFrame({ type: 'status', state: 'endpoint', level: 0, caption: '' }));
        this.endListening(session);
    }
    endListening(session) {
        clearTimeout(session.timer); clearTimeout(session.listenTimer); clearTimeout(session.partialTimer);
        session.partialController?.abort(); session.partial = false;
        // A later end or audio is ignored (phase working); only cancel still counts.
        session.phase = 'working'; session.level = 0;
        void this.run(session);
    }
    /**
     * Partial captions run as a chain, not a fixed interval: the next one is due partialMs after the previous one
     * started, or as soon as it returns when the speech-to-text service is slower than that. So there is never more
     * than one in flight, each covers the latest audio, and a busy GPU just makes them less frequent.
     */
    schedulePartial(session, delay) {
        clearTimeout(session.partialTimer);
        if (session.phase === 'listening') session.partialTimer = setTimeout(() => { void this.partial(session); }, Math.max(0, delay));
    }
    async partial(session) {
        if (session.phase !== 'listening' || session.partialBusy) return;
        const started = Date.now();
        try { await this.partialOnce(session); }
        finally { this.schedulePartial(session, this.timeouts.partialMs - (Date.now() - started)); }
    }
    /** Optional partial caption: re-transcribe what has been heard so far (one at a time). */
    async partialOnce(session) {
        if (!session.audio.length) return;
        // Cost: each partial re-transcribes all audio so far, so wait for partialMinNewMs of new audio and stop
        // after the first partialMaxAudioMs (the final transcript still covers everything).
        const fresh = session.bytes - (session.partialBytes || 0);
        if (fresh < this.timeouts.partialMinNewMs * BYTES_PER_SECOND / 1000 || session.bytes > this.timeouts.partialMaxAudioMs * BYTES_PER_SECOND / 1000) return;
        // Not once the line has gone quiet (listening is about to end, and Whisper can invent words from silence),
        // unless there was speech since the last partial: one more catches the last words up.
        const heardAt = Math.max(session.lastSoundAt, session.lastLoudAt);
        if (session.audioMs - heardAt >= this.timeouts.partialQuietMs && heardAt <= (session.partialAudioMs ?? -Infinity)) return;
        session.partialBusy = true; session.partialBytes = session.bytes; session.partialAudioMs = session.audioMs;
        const controller = session.partialController = new AbortController(), started = Date.now();
        try {
            if (await session.check || session.phase !== 'listening') return;
            session.partialSent = true; session.partialStats.runs++;
            let text = await this.voice.transcribe(pcmToWav(Buffer.concat(session.audio)), { filename: 'speech.wav', signal: AbortSignal.any([controller.signal, session.controller.signal]) });
            if (session.phase !== 'listening' || controller.signal.aborted || !text) return;
            // Words beyond the wake phrase: a no-command end must transcribe at least this much audio (noCommand()).
            // Until then a woken request keeps showing "Yes?".
            const words = !session.woke || !(wakeOnly(text) || wakeOnly(stripWake(text)));
            if (session.woke && words) session.wordsBytes = Math.max(session.wordsBytes || 0, session.partialBytes);
            text = truncateBytes(!words ? WAKE_PROMPT : session.type === 'ask' ? wakeCaption(text, session.woke) : text, TEXT_BUDGET.caption);
            // Sent at once when the words change; the 30 Hz status stream carries it after that.
            if (text !== session.caption || !session.partial) { session.caption = text; session.partial = true; session.partialStats.captions++; this.status(session); }
        } catch { /* A partial is best effort; the final transcript decides. */ }
        finally {
            session.partialBusy = false;
            // Every run that reached the STT service, including ones aborted when listening ended (cost on the GPU).
            const aborted = controller.signal.aborted || session.controller.signal.aborted;
            if (started && session.partialSent) { session.partialStats.ms += Date.now() - started; this.logger?.write('info', 'voice-service.partial', { status: aborted ? 'aborted' : 'done', durationMs: Date.now() - started }); }
            session.partialSent = false;
        }
    }
    // partials apply to push, transcribe and asks her own wake word woke (not source:"wake" audio).
    // wake: the `wake` request works (the detector is installed; or an audio gate for source:"wake" is wired);
    // screen: the wake word is wired; media: "pause" / "play" for the app in front; volume: system volume commands.
    caps() { return ['ask', 'transcribe', 'presence', 'endpoint', 'expectsReply', ...(this.audioGate || this.wake?.available() ? ['wake'] : []), ...(this.partials ? ['partials'] : []), ...(this.wake ? ['screen'] : []), ...(this.sofaScreen?.media ? ['media'] : []), ...(this.volume ? ['volume'] : [])]; }
    async run(session) {
        // ask: one 60 s bound from the header covers listening and thinking; transcribe: 20 s to transcribe.
        if (session.type !== 'ask') session.timer = setTimeout(() => { session.timedOut = true; this.abort(session); }, this.timeouts.transcribeMs);
        const signal = session.controller.signal;
        try {
            if (await session.check || session.phase === 'done') return;
            if (session.bytes < this.limits.minAudio) { if (session.woke) { this.prompt(session); return; } throw new FrameError('no-speech'); }
            this.setState(session, 'thinking');
            const pcm = Buffer.concat(session.audio); session.audio = [];
            // Wake-word audio is checked before transcription. TODO(#121): the audio gate (TV audio, repeats) plugs in here.
            if (session.source === 'wake' && !session.woke && this.audioGate) {
                const verdict = await this.audioGate(pcm, { source: 'wake' });
                if (!verdict?.allowed) throw new FrameError('ignored');
            }
            const wav = pcmToWav(pcm);
            let transcript, words = null;
            // A woken turn asks for word timings when the voice offers them, to tell the wake phrase from the command.
            try {
                if (session.woke && typeof this.voice.transcribeWords === 'function') ({ text: transcript, words } = await this.voice.transcribeWords(wav, { filename: 'speech.wav', signal }));
                else transcript = await this.voice.transcribe(wav, { filename: 'speech.wav', signal });
            }
            catch (error) { if (signal.aborted) throw error; throw new FrameError('unavailable'); }
            if (signal.aborted) throw new FrameError('cancelled');
            if (!transcript && session.woke) { this.prompt(session); return; }
            if (!transcript) throw new FrameError('no-speech');
            if (session.type === 'transcribe') { this.finish(session, { type: 'result', text: transcript, final: true }); return; }
            // A wake-word turn must open with her name, like her own room microphone; push-to-talk needs no name,
            // and neither does a turn her own wake word started (the wake phrase may be heard as "hey naughty").
            const push = session.source === 'push' || Boolean(session.woke);
            // Only the wake phrase: checked on the transcript as heard, before the phrase is stripped.
            // The command (never the wake lead) goes on to every parser, so their negation guards see only the command:
            // "no dear, go home" is "go home", not a "no".
            // The transcript as heard, wake phrase and all: Home Assistant's Assist path (lib/home-assist.js) reads its
            // misheard lead itself ("Hey, no dear, …"), and whether that lead was her name.
            const heard = transcript;
            if (session.woke) {
                const command = stripWoken(transcript, { words, spanEnd: (session.wakeBytes || 0) / BYTES_PER_SECOND });
                if (!command || wakeOnly(transcript) || wakeOnly(command)) { this.prompt(session); return; }
                transcript = command;
            }
            // A Home Assistant change waiting for "yes" belongs to this turn only: taken after a wake-only prompt (which keeps it for the answer)
            // and before the fast paths below (volume,
            // pause and play, Sofa commands), so "volume down" in between leaves nothing for a later yes to confirm.
            const assistPending = typeof this.voice.takeAssistPending === 'function' ? this.voice.takeAssistPending() : undefined;
            if (!push && !isAddressed(transcript)) throw new FrameError('not-addressed');
            this.debug('Heard', transcript);
            this.setState(session, 'thinking', transcript);
            let reply, action, note, quiet = false;
            // (0) "Turn it up", "volume down", "mute" (lib/volume.js): the system volume, with no model turn. Like
            // pause and play the reply is a brief line for Sofa's voice bar ("Volume 35%"), never spoken.
            const volume = this.volume ? await this.volume.voiceCommand(transcript, { addressed: push }) : null;
            if (signal.aborted) throw new FrameError('cancelled');
            if (volume?.handled) {
                this.finish(session, { type: 'result', transcript, reply: volume.say, action: { kind: 'volume', action: volume.intent, status: volume.status }, spoken: false, quiet: true, ...(session.woke ? { source: 'wake' } : {}) });
                return;
            }
            // (0) "Pause" / "play": a fast command for the app in front, never a model turn and never spoken over
            // the programme. The reply is a brief acknowledgement for Sofa's voice bar ("quiet": true). A watch-history
            // list, question or offer waiting for an answer goes first; nothing in front (no_base) falls through.
            const media = this.sofaScreen?.media ? parseMedia(transcript, { addressed: push }) : null;
            let command = null;
            if (media && this.sofaScreen.followUpPending?.()) {
                command = await this.sofaScreen.voiceCommand(transcript, { addressed: push });
                if (signal.aborted) throw new FrameError('cancelled');
            }
            if (media && !command?.handled) {
                const result = await this.sofaScreen.media(media.action);
                if (signal.aborted) throw new FrameError('cancelled');
                if (result.code !== 'no_base') {
                    this.finish(session, { type: 'result', transcript, reply: result.say, action: { kind: 'sofa', action: 'media', status: result.status }, spoken: false, quiet: true, ...(session.woke ? { source: 'wake' } : {}) });
                    return;
                }
            }
            // (1) A Sofa screen command (addressed by the button press for push; by her name for wake).
            if (!command) command = this.sofaScreen ? await this.sofaScreen.voiceCommand(transcript, { addressed: push }) : { handled: false };
            if (signal.aborted) throw new FrameError('cancelled');
            // A picture-in-picture change ("Cot camera on", "Camera closed") is a brief acknowledgement on Sofa's voice
            // bar, like pause and play, so she never talks over the programme. Questions and refusals are spoken.
            if (command.handled && ['pip', 'pip_close'].includes(command.action) && command.status === 'done') {
                this.finish(session, { type: 'result', transcript, reply: command.say, action: { kind: 'sofa', action: command.action, status: command.status }, spoken: false, quiet: true, ...(session.woke ? { source: 'wake' } : {}) });
                return;
            }
            if (command.handled) { reply = command.say; note = command.note; action = { kind: 'sofa', action: command.action, status: command.status }; }
            else {
                // (2) Otherwise an answer from the local voice pipeline (tools, memory recall), not saved to history.
                session.answering = true;
                let answer;
                const history = this.now() - this.contextAt < this.timeouts.contextMs ? this.context : [];
                // Memory recall sends the transcript to Reverie's database: skip it unless that is local too.
                const recallRefused = await Promise.resolve().then(() => this.recallCheck()).catch(() => 'check-failed');
                if (recallRefused) this.logger?.write('warn', 'voice-service.recall-skipped', { code: recallRefused });
                if (signal.aborted) throw new FrameError('cancelled');
                try { answer = await this.voice.converse(null, { text: transcript, persist: false, speak: false, pushToTalk: push, ...(session.woke ? { woken: true, heard, wakeScore: session.wakeScore ?? null } : {}), ...(assistPending !== undefined ? { assistPending } : {}), controls: false, history, commandTried: true, ...(recallRefused ? { recall: false } : {}) }); }
                catch (error) { if (signal.aborted) throw error; throw new FrameError(error.code === 'no-speech' ? 'no-speech' : /in progress/.test(error.message) ? 'busy' : 'unavailable'); }
                finally { session.answering = false; }
                // quiet: the model's set_volume ran while something plays; the result goes to the voice bar, unspoken.
                reply = answer.reply; action = answer.action; note = answer.note; quiet = answer.quiet === true;
            }
            if (signal.aborted) throw new FrameError('cancelled');
            // Context keeps the title-free note when there is one: watch-history titles in the spoken line are
            // untrusted and must not reach the model, the screen-intent check or Home Assistant authorisation.
            this.remember(transcript, note || reply);
            this.debug('Said', reply);
            // Nod.ie speaks for herself; Sofa only shows the ring and caption. Speaking has its own bound.
            clearTimeout(session.deadline);
            if (quiet) { this.finish(session, { type: 'result', transcript, reply, ...(action ? { action } : {}), spoken: false, quiet: true, ...(session.woke ? { source: 'wake' } : {}) }); return; }
            this.setState(session, 'speaking', reply);
            let spoken = false;
            if (this.speak && !this.speakerMuted()) {
                const speaking = new AbortController(), bound = Math.min(this.timeouts.speakMaxMs, this.timeouts.speakBaseMs + reply.length / this.timeouts.speakCharsPerSec * 1000);
                session.speakTimer = setTimeout(() => { speaking.abort(); this.logger?.write('warn', 'voice-service.speech-failed', { code: 'speech-timeout' }); }, bound);
                try { await this.speak(reply, { signal: AbortSignal.any([signal, speaking.signal]), level: value => { session.level = value; } }); spoken = !signal.aborted && !speaking.signal.aborted; }
                catch { this.logger?.write('warn', 'voice-service.speech-failed', { code: 'playback' }); }
                finally { clearTimeout(session.speakTimer); }
            }
            if (signal.aborted) throw new FrameError('cancelled');
            this.finish(session, { type: 'result', transcript, reply, ...(action ? { action } : {}), spoken, ...(session.woke ? { source: 'wake' } : {}) });
        } catch (error) {
            this.fail(session, session.timedOut ? 'timeout' : signal.aborted ? 'cancelled' : error instanceof FrameError ? error.code : 'failed');
        }
    }
    /** Keep the last few ask turns for two minutes (memory only) so a follow-up press has context. */
    remember(transcript, reply) {
        if (this.now() - this.contextAt >= this.timeouts.contextMs) this.context = [];
        this.context = [...this.context, { role: 'user', content: transcript }, { role: 'assistant', content: reply }].slice(-CONTEXT_MESSAGES);
        this.contextAt = this.now();
    }
    // The caption is capped once here, not on every ~30 Hz status tick.
    setState(session, state, caption = '') { session.state = state; session.caption = truncateBytes(caption, TEXT_BUDGET.caption); this.status(session); }
    status(session) {
        if (session.phase === 'done' || session.socket.writableNeedDrain || session.socket.destroyed) return;
        session.socket.write(jsonFrame({ type: 'status', state: session.state, level: Math.round(session.level * 100) / 100, caption: session.caption, ...(session.partial && session.state === 'listening' ? { partial: true } : {}) }));
    }
    abort(session) {
        if (session.controller.signal.aborted) return;
        session.controller.abort();
        if (session.answering) this.voice.cancel?.();
    }
    cleanup(session) {
        session.phase = 'done';
        clearTimeout(session.timer); clearTimeout(session.listenTimer); clearInterval(session.ticker);
        clearTimeout(session.deadline); clearTimeout(session.speakTimer); clearTimeout(session.partialTimer); session.partialController?.abort();
        session.audio = []; session.held = null;
        // Armed: stop the detector and drop the rolling buffer.
        clearInterval(session.heartbeat); clearTimeout(session.staleTimer);
        session.detector?.close(); session.detector = null; session.ring = [];
        if (this.armedSession === session) this.armedSession = null;
        if (this.active === session) this.active = null;
    }
    log(session, status) {
        if (session.type && !['ping', 'screen'].includes(session.type)) this.logger?.write(status === 'done' ? 'info' : 'warn', 'voice-service.request', { stage: session.type, status, durationMs: Date.now() - session.started, ...(session.partialStats ? { partials: session.partialStats.runs, partialCaptions: session.partialStats.captions, partialMs: session.partialStats.ms } : {}) });
    }
    finish(session, message) {
        if (session.phase === 'done') return;
        // She asked something: Sofa opens the follow-up window for the answer (pong.caps lists expectsReply).
        if (message?.type === 'result' && typeof message.reply === 'string' && /\?["')\]]*\s*$/.test(message.reply.trim())) message = { ...message, expectsReply: true };
        this.cleanup(session);
        if (!['ping', 'presence', 'screen', 'wake'].includes(session.type)) session.socket.write(jsonFrame({ type: 'status', state: 'idle', level: 0, caption: '' }));
        this.endSession(session, jsonFrame(message));
        this.log(session, 'done');
    }
    fail(session, code) {
        if (session.phase === 'done') return;
        const wasActive = this.active === session;
        this.abort(session); this.cleanup(session);
        this.log(session, code);
        if (code === 'cancelled' || session.socket.destroyed) { session.socket.destroy(); return; }
        if (wasActive) session.socket.write(jsonFrame({ type: 'status', state: 'idle', level: 0, caption: '' }));
        this.endSession(session, jsonFrame({ type: 'error', code, message: MESSAGES[code] || MESSAGES.failed }));
    }
    /** Send the last frame and end; a client that never closes its side is dropped after lingerMs. */
    endSession(session, last) {
        session.socket.end(last);
        setTimeout(() => session.socket.destroy(), this.timeouts.lingerMs).unref?.();
    }
    cancel(session) { this.fail(session, 'cancelled'); }
}

/** NODIE_VOICE_PARTIALS: partial captions are on unless it is 0, false, no or off. */
const partialsEnabled = value => !['0', 'false', 'no', 'off'].includes(String(value ?? '').trim().toLowerCase());
/** NODIE_VOICE_PARTIAL_MS: how often partial captions are due (ms, 200 to 5000); the default otherwise. */
const partialInterval = value => { const ms = Number(String(value ?? '').trim() || NaN); return Number.isFinite(ms) ? Math.min(5000, Math.max(200, Math.round(ms))) : TIMEOUTS.partialMs; };

module.exports = { WAKE_PREFIX, WAKE_PROMPT, stripWake, stripWoken, stripWakeLead, wakeOnly, wakeCaption, partialInterval, truncateBytes, capMessage, partialsEnabled, VoiceService, FrameDecoder, FrameError, encodeFrame, jsonFrame, parseHeader, pcmToWav, voiceSocketPath, KIND, LIMITS, TIMEOUTS, MESSAGES };
