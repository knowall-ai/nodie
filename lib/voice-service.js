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
const fs = require('node:fs/promises');
const path = require('node:path');

const KIND = { json: 0x4a, audio: 0x41 };
const RATE = 16000, BYTES_PER_SECOND = RATE * 2;
const LIMITS = { json: 4096, audioFrame: BYTES_PER_SECOND, audioTotal: 30 * BYTES_PER_SECOND, minAudio: BYTES_PER_SECOND / 5, connections: 4 };
const TIMEOUTS = { headerMs: 2000, idleMs: 5000, listenMs: 40000, transcribeMs: 20000, askMs: 60000, lingerMs: 1000, contextMs: 120000 };
// Push-to-talk context: the last few ask turns, in memory only, so the next press can answer a question.
const CONTEXT_MESSAGES = 6;
const TYPES = ['ask', 'transcribe', 'ping', 'presence'];
const PRESENCE = ['away', 'here'];
const MESSAGES = {
    busy: "I'm busy with another request. Try again in a moment.",
    'in-conversation': "I'm already listening in my own window. Just talk to me there.",
    invalid: "That request wasn't understood.",
    'too-long': 'That was longer than 30 seconds.',
    timeout: 'That took too long, so I stopped.',
    'no-speech': "I didn't catch anything.",
    unavailable: "My speech services aren't available right now.",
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
const jsonFrame = message => encodeFrame(KIND.json, JSON.stringify(message));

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
    // presence carries only its value; ask/transcribe may describe their audio.
    const allowed = message.type === 'presence' ? ['v', 'type', 'value'] : ['v', 'type', 'format', 'rate', 'channels'];
    if (message.type === 'presence' && !PRESENCE.includes(message.value)) throw new FrameError('invalid');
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
     */
    constructor({ file = voiceSocketPath, voice, sofaScreen, speak, isBusy = () => null, speakerMuted = () => false, presence, logger, debug = () => {}, limits = {}, timeouts = {}, statusHz = 30, now = Date.now } = {}) {
        this.file = typeof file === 'function' ? file : () => file;
        Object.assign(this, { voice, sofaScreen, speak, isBusy, speakerMuted, presence, logger, debug, statusHz, now });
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
            if (type === 'ping') { this.finish(session, { type: 'pong', v: 1, busy: Boolean(this.active || this.isBusy()), ...(this.presence ? { presence: this.presence.get() } : {}) }); return; }
            // Presence (Sofa re-asserts it every 30 s): allowed while busy and never touches an ask in progress.
            if (type === 'presence') {
                if (!this.presence) { this.fail(session, 'unavailable'); return; }
                this.presence.set(frame.message.value);
                this.finish(session, { type: 'ok', presence: this.presence.get() });
                return;
            }
            const reason = this.active ? 'busy' : this.isBusy();
            if (reason) { this.fail(session, reason === 'in-conversation' ? 'in-conversation' : 'busy'); return; }
            this.active = session; session.phase = 'listening';
            session.listenTimer = setTimeout(() => this.fail(session, 'too-long'), this.timeouts.listenMs);
            session.timer = setTimeout(() => this.fail(session, 'timeout'), this.timeouts.idleMs);
            session.ticker = setInterval(() => this.status(session), Math.round(1000 / this.statusHz));
            this.setState(session, 'listening');
            return;
        }
        clearTimeout(session.timer);
        session.timer = setTimeout(() => this.fail(session, 'timeout'), this.timeouts.idleMs);
        if (frame.kind === 'audio') {
            session.bytes += frame.payload.length;
            if (session.bytes > this.limits.audioTotal) { this.fail(session, 'too-long'); return; }
            session.audio.push(frame.payload); session.level = level(frame.payload);
            return;
        }
        if (frame.message.type === 'cancel') { this.cancel(session); return; }
        if (frame.message.type !== 'end' || Object.keys(frame.message).length !== 1) { this.fail(session, 'invalid'); return; }
        clearTimeout(session.timer); clearTimeout(session.listenTimer);
        session.phase = 'working'; session.level = 0;
        void this.run(session);
    }
    async run(session) {
        const deadline = session.type === 'ask' ? this.timeouts.askMs : this.timeouts.transcribeMs;
        session.timer = setTimeout(() => { session.timedOut = true; this.abort(session); }, deadline);
        const signal = session.controller.signal;
        try {
            if (session.bytes < this.limits.minAudio) throw new FrameError('no-speech');
            this.setState(session, 'thinking');
            const wav = pcmToWav(Buffer.concat(session.audio)); session.audio = [];
            let transcript;
            try { transcript = await this.voice.transcribe(wav, { filename: 'speech.wav', signal }); }
            catch (error) { if (signal.aborted) throw error; throw new FrameError('unavailable'); }
            if (signal.aborted) throw new FrameError('cancelled');
            if (!transcript) throw new FrameError('no-speech');
            if (session.type === 'transcribe') { this.finish(session, { type: 'result', text: transcript, final: true }); return; }
            this.debug('Heard', transcript);
            this.setState(session, 'thinking', transcript);
            let reply, action, note;
            // (1) A Sofa screen command. Sofa's mic is push-to-talk, so her name is not required.
            const command = this.sofaScreen ? await this.sofaScreen.voiceCommand(transcript, { addressed: true }) : { handled: false };
            if (signal.aborted) throw new FrameError('cancelled');
            if (command.handled) { reply = command.say; note = command.note; action = { kind: 'sofa', action: command.action, status: command.status }; }
            else {
                // (2) Otherwise an answer from the local voice pipeline (tools, memory recall), not saved to history.
                session.answering = true;
                let answer;
                const history = this.now() - this.contextAt < this.timeouts.contextMs ? this.context : [];
                try { answer = await this.voice.converse(null, { text: transcript, persist: false, speak: false, pushToTalk: true, history }); }
                catch (error) { if (signal.aborted) throw error; throw new FrameError(error.code === 'no-speech' ? 'no-speech' : /in progress/.test(error.message) ? 'busy' : 'unavailable'); }
                finally { session.answering = false; }
                reply = answer.reply; action = answer.action; note = answer.note;
            }
            if (signal.aborted) throw new FrameError('cancelled');
            // Context keeps the title-free note when there is one: watch-history titles in the spoken line are
            // untrusted and must not reach the model, the screen-intent check or Home Assistant authorisation.
            this.remember(transcript, note || reply);
            this.debug('Said', reply);
            // Nod.ie speaks for herself; Sofa only shows the ring and caption.
            this.setState(session, 'speaking', reply);
            let spoken = false;
            if (this.speak && !this.speakerMuted()) {
                try { await this.speak(reply, { signal, level: value => { session.level = value; } }); spoken = !signal.aborted; }
                catch { this.logger?.write('warn', 'voice-service.speech-failed', { code: 'playback' }); }
            }
            if (signal.aborted) throw new FrameError('cancelled');
            this.finish(session, { type: 'result', transcript, reply, ...(action ? { action } : {}), spoken });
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
    setState(session, state, caption = '') { session.state = state; session.caption = caption; this.status(session); }
    status(session) {
        if (session.phase === 'done' || session.socket.writableNeedDrain || session.socket.destroyed) return;
        session.socket.write(jsonFrame({ type: 'status', state: session.state, level: Math.round(session.level * 100) / 100, caption: session.caption }));
    }
    abort(session) {
        if (session.controller.signal.aborted) return;
        session.controller.abort();
        if (session.answering) this.voice.cancel?.();
    }
    cleanup(session) {
        session.phase = 'done';
        clearTimeout(session.timer); clearTimeout(session.listenTimer); clearInterval(session.ticker);
        session.audio = [];
        if (this.active === session) this.active = null;
    }
    log(session, status) {
        if (session.type && session.type !== 'ping') this.logger?.write(status === 'done' ? 'info' : 'warn', 'voice-service.request', { stage: session.type, status, durationMs: Date.now() - session.started });
    }
    finish(session, message) {
        if (session.phase === 'done') return;
        this.cleanup(session);
        if (!['ping', 'presence'].includes(session.type)) session.socket.write(jsonFrame({ type: 'status', state: 'idle', level: 0, caption: '' }));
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

module.exports = { VoiceService, FrameDecoder, FrameError, encodeFrame, jsonFrame, parseHeader, pcmToWav, voiceSocketPath, KIND, LIMITS, TIMEOUTS, MESSAGES };
