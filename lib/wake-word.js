/**
 * "Hey Nodie" wake word on the TV (opt-in: Settings → Privacy → "Hey Nodie" wake word).
 *
 * The owner chose to allow an open microphone while the wake word is on, as an exception to "no open
 * mic while Nod.ie is off screen", because everything stays on this machine:
 *  - The microphone (PipeWire's echo-cancel-source when present) is captured by a desktop recorder
 *    (pw-record, then parec, then arecord) and piped
 *    to a local detector process (voice/wake_word.py: Vosk with a tiny grammar, or a self-trained
 *    openWakeWord model). Neither touches the network; nothing is written to disk.
 *  - Only the last few seconds are kept, in memory, so the words after "Hey Nodie" are not lost. They
 *    are discarded unless the wake word fires and Sofa claims that audio for one voice request.
 *  - Sofa shows a microphone indicator while the wake mic is live. Nod.ie opens the mic only after Sofa
 *    has accepted {"cmd":"wake-mic","live":true}, re-asserts it every 30 s, and closes the mic if Sofa
 *    stops accepting it. An older Sofa without the indicator means no wake word at all.
 *
 * When it listens (all must hold):
 *  - Settings: 'home' (Sofa home screen only) or 'all' (any app). 'off' (the default) never opens it.
 *  - Nod.ie is off screen (presence away). On screen, her own microphone is the one listening.
 *  - 'home': Sofa has reported its home screen in front within the last 75 s (the voice socket's
 *    `screen` message). Anything else, or no report, keeps the mic closed (fail closed).
 *  - The detector is installed (scripts/setup-wake-word.sh) and Sofa accepts the indicator.
 *
 * When it fires: a one-time ticket is made and Sofa is asked ({"cmd":"voice"}) to pop up its voice bar
 * as if its mic button were pressed, and to open an `ask` with "source":"wake" and the ticket. The voice
 * service claims the ticket (claim()) and is fed this microphone's audio from the wake phrase on, so it
 * behaves like push-to-talk. An unclaimed ticket expires after 4 s and its audio is dropped.
 *
 * Logs record event codes only (wake-word.listening, wake-word.closed, wake-word.heard, ...), never audio
 * or words.
 */
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MODES = ['off', 'home', 'all'];
const RATE = 16000, BYTES_PER_SAMPLE = 2;
// The microphone: PipeWire's echo-cancelled source by node name (webrtc AEC with the TV's own sound as the
// reference, so programme audio and Nod.ie's voice are largely removed before detection), then the default
// source. A recorder that is missing or refuses straight away is skipped for the next one; pw-record links to
// the default source by itself when the named node does not exist. No browser capture is involved, so no
// second echo canceller, gain control or noise suppression is stacked on the source.
const DEFAULT_SOURCE = 'echo-cancel-source';
const RAW = { pw: ['--raw', '--rate', '16000', '--channels', '1', '--format', 's16'], pa: ['--raw', '--rate=16000', '--channels=1', '--format=s16le', '--client-name=Nodie wake word'] };
function recordersFor(source = DEFAULT_SOURCE) {
    const named = typeof source === 'string' && /^[\w.:@-]{1,128}$/.test(source) && source !== 'default' ? source : null;
    return [
        ...(named ? [['pw-record', [...RAW.pw, '--target', named, '-']], ['parec', [...RAW.pa, `--device=${named}`]]] : [['pw-record', [...RAW.pw, '-']]]),
        ['parec', RAW.pa],
        ['arecord', ['-q', '-t', 'raw', '-f', 'S16_LE', '-r', '16000', '-c', '1']]
    ];
}
const RECORDERS = recordersFor();
const TIMING = {
    ringMs: 4000,        // audio kept in memory for the words around the wake phrase
    prerollMs: 300,      // taken from before the detector's start of the wake phrase
    ticketMs: 4000,      // Sofa must claim a ticket within this
    reassertMs: 30000,   // the indicator is re-sent this often while live
    screenStaleMs: 75000,// a home-screen report older than this no longer counts
    retryMs: 30000,      // after Sofa or the recorder failed
    recorderFailMs: 1500 // a recorder that exits this soon is skipped for the next one
};

/** The detector command, or null when it is not installed. env(key, fallback) reads configuration. */
function detectorCommand(env = (key, fallback) => process.env[key] ?? fallback, root = path.join(__dirname, '..'), exists = fs.existsSync) {
    const python = env('NODIE_WAKE_PYTHON', path.join(root, '.venv-wake', 'bin', 'python'));
    const engine = env('NODIE_WAKE_ENGINE', 'vosk') === 'openwakeword' ? 'openwakeword' : 'vosk';
    const model = env('NODIE_WAKE_MODEL', engine === 'vosk' ? path.join(root, 'voice-models', 'vosk-model-small-en-us-0.15') : '');
    const script = path.join(root, 'voice', 'wake_word.py');
    if (!python || !model || !exists(python) || !exists(model) || !exists(script)) return null;
    const args = ['-I', script, '--engine', engine, '--model', model];
    const threshold = Number(env('NODIE_WAKE_THRESHOLD', ''));
    if (Number.isFinite(threshold) && threshold > 0 && threshold < 1) args.push('--threshold', String(threshold));
    if (engine === 'vosk' && /^(?:1|true|yes|on)$/i.test(String(env('NODIE_WAKE_US_ACCENT', '')))) args.push('--us-accent');
    return { command: python, args };
}

const normalizeMode = value => MODES.includes(value) ? value : 'off';

class WakeWord {
    /**
     * mode(): 'off' | 'home' | 'all' (Settings). presence(): 'away' | 'here'.
     * sofa: { wakeMic(live), startVoice(ticket) } (lib/sofa-screen.js). busy(): true while a voice request
     * or a local voice turn is running (a wake then is ignored). detector(): { command, args } or null.
     */
    constructor({ mode = () => 'off', presence = () => 'away', sofa, busy = () => false, detector = () => detectorCommand(), recorders = RECORDERS, spawnImpl = spawn, logger, now = Date.now, timing = {}, randomBytes = crypto.randomBytes } = {}) {
        Object.assign(this, { mode, presence, sofa, busy, detector, recorders, spawnImpl, logger, now, randomBytes });
        this.timing = { ...TIMING, ...timing };
        this.screen = null; this.screenAt = -Infinity;
        this.live = false; this.opening = null; this.state = { state: 'off', code: 'off' };
        this.retryAt = 0; this.failedCode = null; this.ticket = null;
    }
    /** Sofa's screen report from the voice socket: 'home' or 'app'. */
    setScreen(value) {
        if (!['home', 'app'].includes(value)) return;
        this.screen = value; this.screenAt = this.now();
        this.update();
    }
    /** Why the mic must stay closed now, or null when it may listen. */
    blocked() {
        const mode = normalizeMode(this.mode());
        if (mode === 'off') return 'off';
        if (this.presence() !== 'away') return 'on-screen';
        if (mode === 'home' && (this.screen !== 'home' || this.now() - this.screenAt > this.timing.screenStaleMs)) return 'not-home';
        if (!this.detector()) return 'not-installed';
        if (this.failedCode && this.now() < this.retryAt) return this.failedCode;
        return null;
    }
    /** For Settings: { mode, state: 'off' | 'listening' | 'paused' | 'unavailable', code }. */
    status() {
        const mode = normalizeMode(this.mode()), code = this.live ? null : this.blocked();
        if (this.live) return { mode, state: 'listening', code: 'listening' };
        if (code === 'off') return { mode, state: 'off', code };
        return { mode, state: ['on-screen', 'not-home'].includes(code) ? 'paused' : 'unavailable', code: code || 'starting' };
    }
    /** Re-check every condition: open or close the mic to match. Safe to call often. */
    update() {
        const reason = this.blocked();
        if (reason && this.live) this.close(reason);
        else if (!reason && !this.live && !this.opening) this.opening = this.open().finally(() => { this.opening = null; });
        // The screen report goes stale on its own: check again when it would.
        clearTimeout(this.staleTimer);
        if (this.live && normalizeMode(this.mode()) === 'home') this.staleTimer = setTimeout(() => this.update(), Math.max(1000, this.timing.screenStaleMs - (this.now() - this.screenAt) + 50));
        this.staleTimer?.unref?.();
    }
    fail(code) {
        this.failedCode = code; this.retryAt = this.now() + this.timing.retryMs;
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => { this.failedCode = null; this.update(); }, this.timing.retryMs);
        this.retryTimer.unref?.();
    }
    async open() {
        // The indicator first: no live mic unless Sofa is showing it.
        try { await this.sofa.wakeMic(true); }
        catch (error) {
            const code = String(error?.code || 'failed');
            this.logger?.write('warn', 'wake-word.indicator-refused', { code });
            this.fail(code);
            return;
        }
        if (this.blocked()) { this.indicator(false); return; }
        const detector = this.detector();
        let proc;
        try { proc = this.spawnImpl(detector.command, detector.args, { stdio: ['pipe', 'pipe', 'ignore'] }); }
        catch { this.indicator(false); this.fail('detector-failed'); return; }
        this.proc = proc; this.live = true; this.samples = 0; this.ring = []; this.lineBuffer = '';
        proc.on('error', () => this.close('detector-failed'));
        proc.on('exit', () => { if (this.proc === proc) this.close('detector-exited'); });
        proc.stdin.on('error', () => {});
        proc.stdout.on('data', chunk => this.detectorOutput(proc, chunk));
        this.startRecorder(0);
        this.reassert = setInterval(() => {
            Promise.resolve().then(() => this.sofa.wakeMic(true)).catch(error => {
                this.logger?.write('warn', 'wake-word.indicator-refused', { code: String(error?.code || 'failed') });
                this.close('indicator-lost'); this.fail(String(error?.code || 'failed'));
            });
        }, this.timing.reassertMs);
        this.reassert.unref?.();
        this.logger?.write('info', 'wake-word.listening', { code: normalizeMode(this.mode()) });
        this.update();
    }
    startRecorder(index) {
        if (!this.live) return;
        const entry = this.recorders[index];
        if (!entry) { this.close('no-recorder'); this.fail('no-recorder'); return; }
        let rec;
        try { rec = this.spawnImpl(entry[0], entry[1], { stdio: ['ignore', 'pipe', 'ignore'] }); }
        catch { this.startRecorder(index + 1); return; }
        const started = this.now();
        let heard = false;
        this.recorder = rec;
        rec.on('error', () => {});
        rec.stdout.on('data', chunk => { heard = true; if (this.recorder === rec) this.audio(chunk); });
        rec.on('exit', () => {
            if (this.recorder !== rec) return;
            this.recorder = null;
            // Missing or refused straight away: try the next recorder. Later: the mic went away.
            if (!heard && this.now() - started < this.timing.recorderFailMs) this.startRecorder(index + 1);
            else { this.close('mic-failed'); this.fail('mic-failed'); }
        });
    }
    /** One chunk of microphone audio: to the detector, into the short ring, and to a claimed ticket. */
    audio(chunk) {
        if (!this.live) return;
        if (this.odd) { chunk = Buffer.concat([this.odd, chunk]); this.odd = null; }
        if (chunk.length % 2) { this.odd = chunk.subarray(chunk.length - 1); chunk = chunk.subarray(0, chunk.length - 1); }
        if (!chunk.length) return;
        const start = this.samples;
        this.samples += chunk.length / BYTES_PER_SAMPLE;
        this.ring.push({ start, data: chunk });
        const keep = this.samples - this.timing.ringMs * RATE / 1000;
        while (this.ring.length > 1 && this.ring[0].start + this.ring[0].data.length / BYTES_PER_SAMPLE < keep) this.ring.shift();
        if (this.proc?.stdin.writable) this.proc.stdin.write(chunk);
        if (this.ticket?.claimed && this.ticket.listener) this.ticket.listener(chunk);
    }
    /** Audio from sample `from` up to now, from the ring (memory only). */
    since(from) {
        const parts = [];
        for (const { start, data } of this.ring) {
            const end = start + data.length / BYTES_PER_SAMPLE;
            if (end <= from) continue;
            parts.push(start >= from ? data : data.subarray((from - start) * BYTES_PER_SAMPLE));
        }
        return Buffer.concat(parts);
    }
    detectorOutput(proc, chunk) {
        if (this.proc !== proc) return;
        this.lineBuffer += chunk.toString('utf8');
        if (this.lineBuffer.length > 65536) this.lineBuffer = '';
        let newline;
        while ((newline = this.lineBuffer.indexOf('\n')) !== -1) {
            const line = this.lineBuffer.slice(0, newline); this.lineBuffer = this.lineBuffer.slice(newline + 1);
            let message;
            try { message = JSON.parse(line); } catch { continue; }
            if (message?.type === 'error') { const code = ['engine-missing', 'model-failed'].includes(message.code) ? message.code : 'detector-failed'; this.close(code); this.fail(code); return; }
            if (message?.type === 'wake' && Number.isInteger(message.start) && Number.isInteger(message.end)) this.wake(message.start, message.end);
        }
    }
    /** The detector heard the wake phrase between samples start and end. */
    wake(start, end) {
        if (!this.live) return;
        if (this.ticket || this.busy()) { this.logger?.write('info', 'wake-word.ignored', { code: this.ticket ? 'pending' : 'busy' }); return; }
        const from = Math.max(0, start - this.timing.prerollMs * RATE / 1000);
        const ticket = { id: this.randomBytes(16).toString('hex'), from, end: Math.min(end, this.samples), claimed: false, listener: null, endListeners: [] };
        ticket.timer = setTimeout(() => { if (this.ticket === ticket && !ticket.claimed) { this.logger?.write('info', 'wake-word.unclaimed'); this.dropTicket(); } }, this.timing.ticketMs);
        ticket.timer.unref?.();
        this.ticket = ticket;
        this.logger?.write('info', 'wake-word.heard');
        Promise.resolve().then(() => this.sofa.startVoice(ticket.id)).catch(error => {
            this.logger?.write('warn', 'wake-word.voice-refused', { code: String(error?.code || 'failed') });
            if (this.ticket === ticket && !ticket.claimed) this.dropTicket();
        });
    }
    dropTicket() {
        const ticket = this.ticket; if (!ticket) return;
        this.ticket = null; clearTimeout(ticket.timer);
        for (const listener of ticket.endListeners) { try { listener(); } catch { /* the request is ending anyway */ } }
        ticket.listener = null; ticket.endListeners = [];
    }
    /**
     * The voice service claims a ticket from an ask header. Returns null for an unknown, used or expired
     * ticket. Otherwise { wake: Buffer (the wake phrase, with a little before it), after: Buffer (since the
     * wake phrase), onAudio(fn), onEnd(fn), close() }: later microphone audio goes to onAudio until close()
     * or the mic closes (onEnd).
     */
    claim(id) {
        const ticket = this.ticket;
        if (!this.live || !ticket || ticket.claimed || typeof id !== 'string' || id.length !== ticket.id.length || !crypto.timingSafeEqual(Buffer.from(id), Buffer.from(ticket.id))) return null;
        ticket.claimed = true; clearTimeout(ticket.timer);
        const all = this.since(ticket.from), split = Math.max(0, (ticket.end - ticket.from) * BYTES_PER_SAMPLE);
        this.logger?.write('info', 'wake-word.claimed');
        return {
            wake: all.subarray(0, Math.min(split, all.length)), after: all.subarray(Math.min(split, all.length)),
            onAudio: fn => { ticket.listener = fn; },
            onEnd: fn => { ticket.endListeners.push(fn); },
            close: () => { if (this.ticket === ticket) { ticket.endListeners = []; this.dropTicket(); } }
        };
    }
    indicator(live) {
        Promise.resolve().then(() => this.sofa.wakeMic(live)).catch(() => {});
    }
    /** Close the microphone and detector, drop every byte held, and take the indicator down. */
    close(reason = 'closed') {
        clearInterval(this.reassert); clearTimeout(this.staleTimer);
        const wasLive = this.live;
        this.live = false;
        const rec = this.recorder, proc = this.proc;
        this.recorder = null; this.proc = null;
        try { rec?.kill('SIGTERM'); } catch { /* already gone */ }
        try { proc?.stdin.end(); proc?.kill('SIGTERM'); } catch { /* already gone */ }
        this.dropTicket();
        this.ring = []; this.odd = null; this.lineBuffer = '';
        if (wasLive) { this.indicator(false); this.logger?.write('info', 'wake-word.closed', { code: reason }); }
    }
    stop() { clearTimeout(this.retryTimer); this.close('quit'); }
}

module.exports = { WakeWord, detectorCommand, recordersFor, normalizeMode, MODES, RECORDERS, DEFAULT_SOURCE, TIMING };
