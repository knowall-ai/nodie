/**
 * Main-process speech output for the voice service: Nod.ie speaks with her own voice even when her
 * window is hidden or was never opened (--background). The WAV is piped to the desktop's audio
 * player on stdin, so it never touches the disk. PipeWire's pw-play is tried first, then paplay
 * (PulseAudio or pipewire-pulse), then ALSA's aplay.
 */
const { spawn } = require('node:child_process');

// pw-play (PipeWire 1.0) reads stdin ("-") as raw audio at its defaults (48 kHz stereo) and ignores a
// WAV header there, so 24 kHz mono speech played four times too fast. It gets the raw samples with the
// WAV's own rate and channels instead ('raw'); paplay and aplay read the header from stdin correctly.
const PLAYERS = [['pw-play', ['-'], 'raw'], ['paplay', []], ['aplay', ['-q', '-']]];
const MAX_PLAY_MS = 35000, FRAME_MS = 33, PARTIAL_MS = 1000;

/** { rate, channels, samples: Int16Array } for 16-bit PCM WAV; throws on anything else. */
function parseWav(bytes) {
    const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw Error('Not a WAV file');
    let at = 12, format;
    while (at + 8 <= b.length) {
        const id = b.toString('ascii', at, at + 4), size = b.readUInt32LE(at + 4), body = at + 8;
        if (id === 'fmt ') format = { code: b.readUInt16LE(body), channels: b.readUInt16LE(body + 2), rate: b.readUInt32LE(body + 4), bits: b.readUInt16LE(body + 14) };
        if (id === 'data') {
            if (!format || format.code !== 1 || format.bits !== 16 || !format.channels || !format.rate) throw Error('Unsupported WAV format');
            const end = Math.min(b.length, body + size), count = Math.floor((end - body) / 2);
            const samples = new Int16Array(count);
            for (let i = 0; i < count; i++) samples[i] = b.readInt16LE(body + i * 2);
            return { rate: format.rate, channels: format.channels, samples };
        }
        at = body + size + (size & 1);
    }
    throw Error('WAV has no data');
}

/** Loudness (0..1) for each 33 ms of speech, to animate Sofa's ring while Nod.ie talks. */
function envelope(wav, frameMs = FRAME_MS) {
    let parsed;
    try { parsed = parseWav(wav); } catch { return []; }
    const step = Math.max(1, Math.round(parsed.rate * parsed.channels * frameMs / 1000)), levels = [];
    for (let i = 0; i < parsed.samples.length; i += step) {
        let sum = 0; const end = Math.min(parsed.samples.length, i + step);
        for (let j = i; j < end; j++) sum += parsed.samples[j] * parsed.samples[j];
        levels.push(Math.min(1, Math.sqrt(sum / (end - i)) / 8192));
    }
    return levels;
}

/** Split a reply into speakable pieces of at most max characters, at sentence then word boundaries. */
function speechChunks(text, max = 200) {
    const chunks = [];
    let rest = String(text).replace(/\s+/g, ' ').trim();
    while (rest.length > max) {
        const window = rest.slice(0, max + 1);
        let cut = Math.max(window.lastIndexOf('. '), window.lastIndexOf('! '), window.lastIndexOf('? '));
        cut = cut > max / 3 ? cut + 1 : window.lastIndexOf(' ');
        if (cut <= 0) cut = max;
        chunks.push(rest.slice(0, cut).trim()); rest = rest.slice(cut).trim();
    }
    if (rest) chunks.push(rest);
    return chunks;
}

/** Play one WAV through the first player that works. Rejects when none does; resolves early when aborted. */
function playWav(wav, { signal, players = PLAYERS, spawnImpl = spawn, maxMs = MAX_PLAY_MS } = {}) {
    return new Promise((resolve, reject) => {
        let index = 0, child, settled = false, timer;
        const finish = error => {
            if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', stop);
            if (child && child.exitCode === null) child.kill('SIGTERM');
            error ? reject(error) : resolve();
        };
        const stop = () => finish();
        if (signal?.aborted) return resolve();
        signal?.addEventListener('abort', stop, { once: true });
        timer = setTimeout(() => finish(Error('Playback timed out')), maxMs);
        const next = () => {
            if (settled) return;
            if (index >= players.length) return finish(Error('No audio player available'));
            const [command, baseArgs, mode] = players[index++];
            let args = baseArgs, input = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength);
            if (mode === 'raw') {
                let parsed = null;
                try { parsed = parseWav(wav); } catch { /* not a WAV we can read: pass the bytes through as before */ }
                if (parsed) {
                    args = ['--rate', String(parsed.rate), '--channels', String(parsed.channels), '--format', 's16', ...baseArgs];
                    input = Buffer.from(parsed.samples.buffer, parsed.samples.byteOffset, parsed.samples.byteLength);
                }
            }
            const own = spawnImpl(command, args, { stdio: ['pipe', 'ignore', 'ignore'] });
            child = own;
            // A missing player (ENOENT), or one that exists but fails (no sound server, no device),
            // falls through to the next one. Each child moves on at most once (error and exit can both fire).
            let done = false, started = false, spawnedAt = 0;
            const moveOn = () => { if (done || own !== child) return; done = true; if (!signal?.aborted) next(); };
            own.on('spawn', () => { started = true; spawnedAt = Date.now(); });
            own.on('error', moveOn);
            // A player that fails after playing for a while has probably spoken part of the line: report it
            // rather than replaying the whole line from the start on the next player.
            own.on('exit', code => {
                if (!started || done || own !== child) return;
                if (code === 0) { done = true; finish(); }
                else if (Date.now() - spawnedAt > PARTIAL_MS) { done = true; finish(Error('Playback failed partway')); }
                else moveOn();
            });
            own.stdin.on('error', () => {});
            own.stdin.end(input);
        };
        next();
    });
}

/**
 * Speak text: synthesize each chunk with Nod.ie's configured voice and play it, reporting loudness
 * through level(). synthesize(text, timeoutMs) returns WAV bytes (lib/announcement-tts).
 */
async function speak(text, { synthesize, signal, level = () => {}, play = playWav, now = Date.now } = {}) {
    for (const chunk of speechChunks(text)) {
        if (signal?.aborted) return;
        const wav = await synthesize(chunk, 8000);
        if (signal?.aborted) return;
        const levels = envelope(wav), started = now();
        const ticker = setInterval(() => level(levels[Math.floor((now() - started) / FRAME_MS)] ?? 0), FRAME_MS);
        try { await play(wav, { signal }); } finally { clearInterval(ticker); level(0); }
    }
}

module.exports = { parseWav, envelope, speechChunks, playWav, speak, PLAYERS };
