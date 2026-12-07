/**
 * "Hey Nodie" wake word on the TV (opt-in: Settings → Privacy → "Hey Nodie" wake word).
 *
 * Sofa owns the microphone. While it wants the wake word, it opens a `wake` request on Nod.ie's voice
 * socket and streams audio from its echo-cancelled source (lib/voice-service.js). Nod.ie never opens a
 * microphone for the wake word herself. This module decides whether she accepts that audio, and runs
 * the local detector on it:
 *  - Settings: 'home' (Sofa home screen only) or 'all' (any app). 'off' (the default) refuses every wake request.
 *  - Nod.ie must be off screen (presence away). On screen, her own microphone is the one listening.
 *  - 'home': Sofa must have reported its home screen (the voice socket's `screen` message) within the
 *    last 75 s. Anything else, or no report, refuses or disarms (fail closed).
 *  - The detector must be installed (scripts/setup-wake-word.sh): voice/wake_word.py, Vosk with a tiny
 *    grammar, or a self-trained openWakeWord model. It runs on this machine's CPU with no network access.
 *
 * The detector gets the audio through a pipe and writes back only event lines (no words). The voice service
 * keeps only a rolling ~8 s in memory, for the words around the wake phrase, and drops it on disarm.
 * Logs record codes only.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const MODES = ['off', 'home', 'all'];
const SCREEN_STALE_MS = 75000;
// Memory stays bounded even if the detector stalls: audio is dropped (not queued) until it is ready, and once
// more than STALL_BYTES (about 2 s) is waiting for it, or it is not ready within READY_MS, it is stopped.
const STALL_BYTES = 64 * 1024, READY_MS = 20000;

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
     * detector(): { command, args } or null. onChange(): set by the voice service; told when the screen
     * report changes so it can disarm a wake request that is no longer allowed.
     */
    constructor({ mode = () => 'off', presence = () => 'away', detector = () => detectorCommand(), spawnImpl = spawn, logger, now = Date.now, screenStaleMs = SCREEN_STALE_MS, stallBytes = STALL_BYTES, readyMs = READY_MS } = {}) {
        Object.assign(this, { mode, presence, detector, spawnImpl, logger, now, screenStaleMs, stallBytes, readyMs });
        this.screen = null; this.screenAt = -Infinity; this.armed = 0; this.failed = null; this.onChange = () => {};
    }
    /** Sofa's screen report from the voice socket: 'home' or 'app'. */
    setScreen(value) {
        if (!['home', 'app'].includes(value)) return;
        const changed = value !== this.screen;
        this.screen = value; this.screenAt = this.now();
        if (changed) this.onChange();
    }
    /** Is the detector installed? (pong.caps lists `wake` only then.) */
    available() { return Boolean(this.detector()); }
    /** Why a wake request must be refused or disarmed now, or null when it is allowed. */
    refusal() {
        const mode = normalizeMode(this.mode());
        if (mode === 'off') return 'off';
        if (this.presence() !== 'away') return 'on-screen';
        if (mode === 'home' && (this.screen !== 'home' || this.now() - this.screenAt > this.screenStaleMs)) return 'not-home';
        return null;
    }
    /** Milliseconds until a home report goes stale (the voice service disarms then), or null. */
    staleIn() { return normalizeMode(this.mode()) === 'home' && this.screen === 'home' ? Math.max(0, this.screenStaleMs - (this.now() - this.screenAt)) : null; }
    /**
     * Start the detector for one armed request. Returns { write(pcm), close() }. onWake(start, end) gets
     * sample offsets counted from the first byte passed to write(); onError(code) is called once if it fails
     * (detector-stalled when it stops reading, or is not ready in time).
     */
    start({ onWake, onError }) {
        const command = this.detector();
        if (!command) { this.failed = 'not-installed'; onError('not-installed'); return { write() {}, close() {} }; }
        let proc, buffer = '', done = false, ready = false, dropped = 0, readyTimer = null;
        const fail = code => {
            if (done) return;
            done = true; this.failed = code; clearTimeout(readyTimer);
            try { proc?.stdin.destroy(); proc?.kill('SIGKILL'); } catch { /* already gone */ }
            this.logger?.write('warn', 'wake-word.failed', { code });
            onError(code);
        };
        try { proc = this.spawnImpl(command.command, command.args, { stdio: ['pipe', 'pipe', 'ignore'] }); }
        catch { fail('detector-failed'); return { write() {}, close() {} }; }
        this.armed++;
        readyTimer = setTimeout(() => { if (!ready) fail('detector-stalled'); }, this.readyMs);
        readyTimer.unref?.();
        proc.on('error', () => fail('detector-failed'));
        proc.on('exit', () => fail('detector-exited'));
        proc.stdin.on('error', () => {});
        proc.stdout.on('data', chunk => {
            buffer += chunk.toString('utf8');
            if (buffer.length > 65536) buffer = '';
            let newline;
            while ((newline = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
                let message;
                try { message = JSON.parse(line); } catch { continue; }
                if (message?.type === 'ready') { ready = true; this.failed = null; clearTimeout(readyTimer); }
                if (message?.type === 'error') fail(['engine-missing', 'model-failed'].includes(message.code) ? message.code : 'detector-failed');
                if (message?.type === 'wake' && Number.isInteger(message.start) && Number.isInteger(message.end) && !done) onWake(message.start + dropped, message.end + dropped);
                // A miss (voice/wake_word.py): logged as its reason code, best score and phrase length only, never words.
                if (message?.type === 'near' && ['low-confidence', 'no-match'].includes(message.reason) && Number.isFinite(message.score) && !done) {
                    const span = Number.isInteger(message.start) && Number.isInteger(message.end) && message.end >= message.start ? Math.round((message.end - message.start) / 16) : undefined;
                    this.logger?.write('info', 'wake-word.near', { code: message.reason, score: Math.round(Math.min(1, Math.max(0, message.score)) * 1000) / 1000, ...(span !== undefined ? { durationMs: span } : {}) });
                }
            }
        });
        let closed = false;
        return {
            write: pcm => {
                if (done) return;
                // Not loaded yet: drop, don't queue (it could not hear the wake word yet anyway).
                if (!ready) { dropped += pcm.length / 2; return; }
                if (proc.stdin.writableLength > this.stallBytes) { fail('detector-stalled'); return; }
                if (proc.stdin.writable) proc.stdin.write(pcm);
            },
            close: () => {
                if (closed) return;
                closed = true; done = true; clearTimeout(readyTimer); this.armed = Math.max(0, this.armed - 1);
                try { proc.stdin.end(); proc.kill('SIGTERM'); } catch { /* already gone */ }
            }
        };
    }
    /** For Settings: { mode, state: 'off' | 'listening' | 'waiting' | 'paused' | 'unavailable', code }. */
    status() {
        const mode = normalizeMode(this.mode()), refusal = this.refusal();
        if (refusal === 'off') return { mode, state: 'off', code: 'off' };
        if (!this.available()) return { mode, state: 'unavailable', code: 'not-installed' };
        if (refusal) return { mode, state: 'paused', code: refusal };
        if (this.armed) return { mode, state: 'listening', code: 'listening' };
        if (this.failed) return { mode, state: 'unavailable', code: this.failed };
        return { mode, state: 'waiting', code: 'waiting' };
    }
}

module.exports = { WakeWord, detectorCommand, normalizeMode, MODES, SCREEN_STALE_MS, STALL_BYTES, READY_MS };
