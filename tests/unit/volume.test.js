const test = require('node:test');
const assert = require('node:assert/strict');
const { Volume, parseVolume, parseNumber, validateVolumeArgs, volumeTool, wpctlBackend, pactlBackend, parseWpctl, parsePactl, maxSetting, stepSetting, LINES } = require('../../lib/volume');
// On Windows a socket path is not a named pipe, so listen fails with EACCES.
const socketSkip = process.platform === 'win32' ? "the voice service listens on a Unix socket ($XDG_RUNTIME_DIR/nodie/voice.sock), Linux only" : false;

/**
 * A fake PipeWire sink behind a fake execFile runner: records every (file, args) call and answers like
 * wpctl/pactl do. The real machine's volume is never touched.
 */
function fakeSink({ volume = 40, muted = false, programs = ['wpctl', 'pactl'], fail = null } = {}) {
    const state = { volume, muted, calls: [] };
    const missing = () => Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    state.run = async (file, args) => {
        state.calls.push([file, ...args]);
        if (!programs.includes(file)) throw missing();
        if (fail && fail(file, args)) throw Object.assign(new Error('failed'), { code: 1 });
        if (file === 'wpctl') {
            const [cmd] = args;
            if (cmd === 'get-volume') return `Volume: ${(state.volume / 100).toFixed(2)}${state.muted ? ' [MUTED]' : ''}\n`;
            if (cmd === 'set-mute') { const v = args.at(-1); state.muted = v === 'toggle' ? !state.muted : v === '1'; return ''; }
            if (cmd === 'set-volume') {
                const limit = args[1] === '-l' ? Number(args[2]) * 100 : Infinity, m = args.at(-1).match(/^(\d+)%([+-]?)$/);
                const n = Number(m[1]), next = m[2] === '+' ? state.volume + n : m[2] === '-' ? state.volume - n : n;
                state.volume = Math.max(0, Math.min(next, limit)); return '';
            }
        }
        if (file === 'pactl') {
            const [cmd] = args;
            if (cmd === 'get-sink-volume') return `Volume: front-left: 26214 /  ${state.volume}% / -23.88 dB,   front-right: 26214 /  ${state.volume}% / -23.88 dB\n        balance 0.00\n`;
            if (cmd === 'get-sink-mute') return `Mute: ${state.muted ? 'yes' : 'no'}\n`;
            if (cmd === 'set-sink-volume') { state.volume = Number(args.at(-1).replace('%', '')); return ''; }
            if (cmd === 'set-sink-mute') { const v = args.at(-1); state.muted = v === 'toggle' ? !state.muted : v === '1'; return ''; }
        }
        throw new Error(`unexpected ${file} ${args.join(' ')}`);
    };
    return state;
}

// ---- Parsing ----------------------------------------------------------------------------------
test('parses addressed volume requests: directions, percentages, number words and amounts', () => {
    const cases = {
        'Nodie, turn it up': { action: 'up' },
        'Nodie volume down.': { action: 'down' },
        'Nodie, turn the volume up by 10 percent': { action: 'up', step: 10 },
        'Nodie, turn the volume up by 10%': { action: 'up', step: 10 },
        'Nodie, volume up one percent': { action: 'up', step: 1 },
        'Nodie, turn it down by twenty-five per cent': { action: 'down', step: 25 },
        'Nodie, turn it up a bit': { action: 'up', step: 5 },
        'Nodie, turn it down a lot': { action: 'down', step: 15 },
        'Nodie, make it a little bit louder': { action: 'up', step: 5 },
        'Nodie, louder please': { action: 'up' },
        'Nodie, quieter': { action: 'down' },
        'Nodie, could you turn up the volume please?': { action: 'up' },
        'Nodie, increase the volume by 5': { action: 'up', step: 5 },
        'Nodie, lower the sound': { action: 'down' },
        'Nodie, set the volume to 30%': { action: 'set', value: 30 },
        'Nodie, set volume to thirty five percent': { action: 'set', value: 35 },
        'Nodie, turn it up to 50': { action: 'set', value: 50 },
        'Nodie, volume 40 per cent': { action: 'set', value: 40 },
        'Nodie, set the volume to max': { action: 'set', value: 100 },
        'Nodie, set the volume to a hundred percent': { action: 'set', value: 100 },
        'Nodie, mute': { action: 'mute' },
        'Nodie, mute the TV': { action: 'mute' },
        'Nodie, turn the sound off': { action: 'mute' },
        'Nodie, unmute': { action: 'unmute' },
        'Nodie, turn the sound back on': { action: 'unmute' },
        "Nodie, what's the volume?": { action: 'get' },
        'Nodie, how loud is it': { action: 'get' },
        "Nodie, it's too loud": { action: 'down', indirect: true },
        "Nodie, that's way too loud": { action: 'down', indirect: true },
        "Nodie, I can't hear it": { action: 'up', indirect: true },
        'Nodie, the TV is too quiet': { action: 'up', indirect: true }
    };
    for (const [text, expected] of Object.entries(cases)) assert.deepEqual(parseVolume(text), expected, text);
});

test('push-to-talk or a wake word act needs no name; otherwise her name must open the request', () => {
    assert.deepEqual(parseVolume('turn it up', { addressed: true }), { action: 'up' });
    assert.deepEqual(parseVolume('mute', { addressed: true }), { action: 'mute' });
    // Overheard in the room or from the TV: no name, no button.
    for (const text of ['turn it up', 'mute', "it's too loud", 'set the volume to 30', 'Turn it up, Nodie']) assert.equal(parseVolume(text), null, text);
});

test('negation, quotes, conditionals, reported speech and other requests are never volume commands', () => {
    for (const text of [
        "Nodie, don't turn it up", 'Nodie, do not mute', 'Nodie, never turn it down',
        'Nodie, if it gets loud turn it down', 'Nodie, when the film starts turn it up', 'Nodie, he said turn it up',
        'Nodie, turn it up in five minutes', 'Nodie, "turn it up"', 'Nodie, what does turn it up mean',
        // Her own speaker and microphone are spoken controls (modules/spoken-controls.js), not the TV's volume.
        'Nodie, mute yourself', 'Nodie, mute your speaker', 'Nodie, mute the mic', 'Nodie, unmute yourself', 'Nodie, be quiet',
        // Other things that go up and down, and things that are not a level.
        'Nodie, turn up the heating', 'Nodie, turn the lights down', 'Nodie, set the TV to 30', 'Nodie, turn it up by the way',
        'Nodie, set the volume to banana', 'Nodie, open YouTube', 'Nodie, pause', 'Nodie, ' + 'louder '.repeat(30)
    ]) assert.equal(parseVolume(text), null, text);
    for (const bad of [null, undefined, 42, {}]) assert.equal(parseVolume(bad, { addressed: true }), null);
});

test('number words', () => {
    assert.equal(parseNumber('one'), 1); assert.equal(parseNumber('ten'), 10); assert.equal(parseNumber('nineteen'), 19);
    assert.equal(parseNumber('thirty five'), 35); assert.equal(parseNumber('ninety nine'), 99); assert.equal(parseNumber('a hundred'), 100);
    assert.equal(parseNumber('100'), 100); assert.equal(parseNumber('thirty ten'), null); assert.equal(parseNumber('lots'), null);
});

// ---- Backend commands -------------------------------------------------------------------------
test('wpctl: fixed arguments on the default sink, relative steps with a limit, re-read for the reply', async () => {
    const sink = fakeSink({ volume: 40 });
    const volume = new Volume({ run: sink.run });
    let r = await volume.apply({ action: 'up' });
    assert.deepEqual(r, { status: 'done', say: 'Volume 45%', volume: 45, muted: false });
    assert.deepEqual(sink.calls.slice(-2), [['wpctl', 'set-volume', '-l', '1.00', '@DEFAULT_AUDIO_SINK@', '5%+'], ['wpctl', 'get-volume', '@DEFAULT_AUDIO_SINK@']]);
    r = await volume.apply({ action: 'down', step: 10 });
    assert.equal(r.say, 'Volume 35%');
    assert.deepEqual(sink.calls.at(-2), ['wpctl', 'set-volume', '-l', '1.00', '@DEFAULT_AUDIO_SINK@', '10%-']);
    r = await volume.apply({ action: 'set', value: 30 });
    assert.deepEqual(sink.calls.at(-2), ['wpctl', 'set-volume', '-l', '1.00', '@DEFAULT_AUDIO_SINK@', '30%']);
    assert.equal(r.say, 'Volume 30%');
    r = await volume.apply({ action: 'mute' });
    assert.deepEqual([r.say, r.muted], ['Muted.', true]);
    assert.deepEqual(sink.calls.at(-2), ['wpctl', 'set-mute', '@DEFAULT_AUDIO_SINK@', '1']);
    r = await volume.apply({ action: 'unmute' });
    assert.deepEqual(sink.calls.at(-2), ['wpctl', 'set-mute', '@DEFAULT_AUDIO_SINK@', '0']);
    assert.equal(r.say, 'Unmuted, volume 30%');
    const before = sink.calls.length;
    r = await volume.apply({ action: 'get' });
    assert.deepEqual(r, { status: 'ok', say: 'Volume 30%', volume: 30, muted: false });
    assert.deepEqual(sink.calls.slice(before), [['wpctl', 'get-volume', '@DEFAULT_AUDIO_SINK@']]);
    // Every argument is a plain string from a fixed set: no shell, no user text.
    for (const call of sink.calls) for (const arg of call) assert.match(arg, /^(?:wpctl|get-volume|set-volume|set-mute|-l|\d\.\d\d|@DEFAULT_AUDIO_SINK@|\d{1,3}%[+-]?|[01]|toggle)$/);
});

test('clamping: steps 1-25, absolute 0 to the configured maximum (default 100), reported from the re-read', async () => {
    const sink = fakeSink({ volume: 95 });
    const volume = new Volume({ run: sink.run });
    let r = await volume.apply({ action: 'up', step: 80 });
    assert.equal(sink.calls.at(-2).at(-1), '25%+');
    assert.equal(r.say, 'Volume 100%, the maximum');
    r = await volume.apply({ action: 'down', step: 0 });
    assert.equal(sink.calls.at(-2).at(-1), '1%-');
    r = await volume.apply({ action: 'set', value: 250 });
    assert.equal(sink.calls.at(-2).at(-1), '100%');
    r = await volume.apply({ action: 'set', value: -20 });
    assert.equal(sink.calls.at(-2).at(-1), '0%'); assert.equal(r.say, 'Volume 0%');
    // VOLUME_MAX=60: set and step are capped there (wpctl's own --limit too).
    const capped = new Volume({ run: sink.run, max: () => '60' });
    r = await capped.apply({ action: 'set', value: 90 });
    assert.deepEqual(sink.calls.at(-2), ['wpctl', 'set-volume', '-l', '0.60', '@DEFAULT_AUDIO_SINK@', '60%']);
    r = await capped.apply({ action: 'up' });
    assert.deepEqual([sink.calls.at(-2)[3], r.say], ['0.60', 'Volume 60%, the maximum']);
    // VOLUME_STEP=10 changes the default step.
    sink.volume = 40;
    r = await new Volume({ run: sink.run, step: () => '10' }).apply({ action: 'up' });
    assert.equal(r.say, 'Volume 50%');
    assert.equal(maxSetting(''), 100); assert.equal(maxSetting('500'), 100); assert.equal(maxSetting('0'), 1); assert.equal(maxSetting('x'), 100);
    assert.equal(stepSetting(undefined), 5); assert.equal(stepSetting('40'), 25); assert.equal(stepSetting('0'), 1);
});

test('turning it up or setting a level on a muted TV unmutes it; turning it down does not', async () => {
    const sink = fakeSink({ volume: 30, muted: true });
    const volume = new Volume({ run: sink.run });
    let r = await volume.apply({ action: 'down' });
    assert.equal(r.say, 'Volume 25%, muted');
    r = await volume.apply({ action: 'up' });
    assert.deepEqual([r.say, sink.muted], ['Volume 30%', false]);
    sink.muted = true;
    r = await volume.apply({ action: 'set', value: 20 });
    assert.deepEqual([r.say, sink.muted], ['Volume 20%', false]);
    sink.muted = true;
    r = await volume.apply({ action: 'set', value: 0 });
    assert.equal(r.say, 'Volume 0%, muted');
});

test('the reply comes from the re-read, not the request', async () => {
    const sink = fakeSink({ volume: 40 });
    // PipeWire rounds or another app changes it: whatever the sink now says is reported.
    const run = async (file, args) => { const out = await sink.run(file, args); if (args[0] === 'set-volume') sink.volume = 37; return out; };
    const r = await new Volume({ run }).apply({ action: 'set', value: 50 });
    assert.equal(r.say, 'Volume 37%');
});

test('falls back to pactl when wpctl is missing; pactl steps are made absolute and clamped', async () => {
    const sink = fakeSink({ volume: 98, programs: ['pactl'] });
    const volume = new Volume({ run: sink.run });
    let r = await volume.apply({ action: 'up' });
    assert.deepEqual(r, { status: 'done', say: 'Volume 100%, the maximum', volume: 100, muted: false });
    assert.ok(sink.calls.some(c => c.join(' ') === 'pactl set-sink-volume @DEFAULT_SINK@ 100%'));
    r = await volume.apply({ action: 'down', step: 10 });
    assert.equal(r.say, 'Volume 90%');
    r = await volume.apply({ action: 'mute' });
    assert.ok(sink.calls.some(c => c.join(' ') === 'pactl set-sink-mute @DEFAULT_SINK@ 1'));
    assert.equal(r.say, 'Muted.');
    // wpctl was tried once, then pactl stayed chosen.
    assert.equal(sink.calls.filter(c => c[0] === 'wpctl').length, 1);
});

test('neither wpctl nor pactl: an honest reply, nothing run', async () => {
    const sink = fakeSink({ programs: [] }), events = [];
    const volume = new Volume({ run: sink.run, logger: { write: (level, event, fields) => events.push({ level, event, ...fields }) } });
    const r = await volume.apply({ action: 'up' });
    assert.deepEqual(r, { status: 'unavailable', say: LINES.unavailable });
    assert.equal(r.say, "I can't change the volume on this computer.");
    assert.deepEqual(events, [{ level: 'info', event: 'volume.command', status: 'unavailable', code: 'up' }]);
});

test('a failing command is reported honestly and never throws', async () => {
    const sink = fakeSink({ fail: (_file, args) => args[0] === 'set-volume' });
    const r = await new Volume({ run: sink.run }).apply({ action: 'up' });
    assert.deepEqual(r, { status: 'error', say: "I couldn't change the volume." });
    const read = await new Volume({ run: async () => 'garbage' }).apply({ action: 'get' });
    assert.deepEqual(read, { status: 'error', say: "I couldn't read the volume." });
});

test('the backend is swappable (for example a future Sofa volume command)', async () => {
    const calls = [];
    const sofa = { name: 'sofa', read: async () => ({ volume: 50, muted: false }), set: async v => calls.push(['set', v]), mute: async s => calls.push(['mute', s]) };
    const r = await new Volume({ backends: [sofa] }).apply({ action: 'down' });
    assert.deepEqual(calls, [['set', 45]]);
    assert.equal(r.status, 'done');
});

test('output parsers', async () => {
    assert.deepEqual(parseWpctl('Volume: 0.35\n'), { volume: 35, muted: false });
    assert.deepEqual(parseWpctl('Volume: 1.00 [MUTED]\n'), { volume: 100, muted: true });
    assert.throws(() => parseWpctl(''));
    assert.deepEqual(parsePactl('Volume: front-left: 1 /  7% / x', 'Mute: yes'), { volume: 7, muted: true });
    assert.throws(() => parsePactl('', 'Mute: no'));
    // The backends refuse a level that is not a whole percentage before anything runs.
    const calls = [], run = async (...a) => { calls.push(a); return ''; };
    await assert.rejects(wpctlBackend(run).set(12.5, { max: 100 }));
    await assert.rejects(pactlBackend(run).set('5; rm -rf /'));
    assert.equal(calls.length, 0);
});

test('voiceCommand: parsed and run with no model; non-volume speech is not handled', async () => {
    const sink = fakeSink({ volume: 40 });
    const volume = new Volume({ run: sink.run });
    assert.deepEqual(await volume.voiceCommand('Nodie, turn it up by 10 percent'), { handled: true, action: 'volume', intent: 'up', status: 'done', say: 'Volume 50%', volume: 50, muted: false });
    assert.deepEqual(await volume.voiceCommand('set the volume to 30%', { addressed: true }), { handled: true, action: 'volume', intent: 'set', status: 'done', say: 'Volume 30%', volume: 30, muted: false });
    const before = sink.calls.length;
    assert.deepEqual(await volume.voiceCommand('turn it up'), { handled: false });
    assert.deepEqual(await volume.voiceCommand('Nodie, open YouTube'), { handled: false });
    assert.equal(sink.calls.length, before);
});

test('set_volume tool arguments are validated', () => {
    assert.equal(volumeTool.function.name, 'set_volume');
    assert.deepEqual(validateVolumeArgs({ action: 'down' }), { action: 'down' });
    assert.deepEqual(validateVolumeArgs({ action: 'up', step: 10 }), { action: 'up', step: 10 });
    assert.deepEqual(validateVolumeArgs({ action: 'set', value: 30 }), { action: 'set', value: 30 });
    for (const bad of [null, [], {}, { action: 'louder' }, { action: 'set' }, { action: 'set', value: '30' }, { action: 'up', value: 3 }, { action: 'mute', step: 5 }, { action: 'up', step: 2.5 }, { action: 'get', command: 'x' }]) assert.throws(() => validateVolumeArgs(bad), JSON.stringify(bad));
});

// ---- Wiring: Sofa's voice socket, her own screen (local voice) and the Unmute-mode note ------------------
test('voice service: a volume request is a quiet fast command for Sofa\'s voice bar', { skip: socketSkip }, async () => {
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
    const { VoiceService, jsonFrame, encodeFrame, KIND, FrameDecoder } = require('../../lib/voice-service');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nvol-')), file = path.join(dir, 'nodie', 'voice.sock');
    const sink = fakeSink({ volume: 30 });
    let transcript = 'turn it up', converse = 0, spoken = 0;
    const svc = new VoiceService({ file, volume: new Volume({ run: sink.run }), voice: { transcribe: async () => transcript, converse: async () => { converse++; return { reply: 'Hello.' }; } }, speak: async () => { spoken++; } });
    await svc.start();
    const ask = (extra = {}) => new Promise((resolve, reject) => {
        const net = require('node:net'), socket = net.createConnection({ path: file }), decoder = new FrameDecoder({ json: 1 << 20, audioFrame: 0 }), messages = [];
        socket.on('connect', () => { socket.write(jsonFrame({ v: 1, type: 'ask', format: 's16le', rate: 16000, channels: 1, ...extra })); socket.write(encodeFrame(KIND.audio, Buffer.alloc(16000, 1))); socket.write(jsonFrame({ type: 'end' })); });
        socket.on('data', chunk => { for (const f of decoder.push(chunk)) messages.push(f.message); });
        socket.on('error', reject); socket.on('close', () => resolve(messages.at(-1)));
    });
    try {
        assert.deepEqual(await ask(), { type: 'result', transcript: 'turn it up', reply: 'Volume 35%', action: { kind: 'volume', action: 'up', status: 'done' }, spoken: false, quiet: true });
        transcript = 'Nodie, mute';
        assert.deepEqual((await ask({ source: 'wake' })).reply, 'Muted.');
        assert.equal(converse, 0); assert.equal(spoken, 0);
        // A wake-word turn without her name is not addressed, so the volume never changes.
        transcript = 'turn it up'; const calls = sink.calls.length;
        assert.equal((await ask({ source: 'wake' })).code, 'not-addressed');
        assert.equal(sink.calls.length, calls);
        assert.ok(svc.caps().includes('volume'));
    } finally { await svc.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

const { LocalVoice } = require('../../lib/local-voice');
const values = { LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://llm', LOCAL_LLM_MODEL: 'test-model' };
const config = (key, fallback) => values[key] || fallback;
const wav = () => { const b = Buffer.alloc(44); b.write('RIFF'); return b; };
const playingNow = { media: [{ state: 'playing', title: 'A film' }] };

test('local voice: "Nodie, turn it up" runs with no model call and is spoken when nothing plays', async () => {
    const sink = fakeSink({ volume: 40 }), urls = [];
    const voice = new LocalVoice({ config, volume: new Volume({ run: sink.run }), nowPlaying: async () => null, fetchImpl: async url => {
        urls.push(url);
        if (url.includes('transcriptions')) return Response.json({ text: 'Nodie, turn it up' });
        if (url.includes('/api/tts')) return new Response(wav());
        throw new Error('No model call for a volume command');
    } });
    const result = await voice.converse(new Uint8Array(200));
    assert.equal(result.reply, 'Volume 45%');
    assert.deepEqual(result.action, { kind: 'volume', action: 'up', status: 'done' });
    assert.ok(!urls.some(u => u.includes('/api/chat'))); assert.ok(urls.some(u => u.includes('/api/tts')));
    assert.equal(result.quiet, undefined);
});

test('local voice: while something plays the result is shown, not spoken; "Muted." twice is not a repeat', async () => {
    const sink = fakeSink({ volume: 40 }), urls = [];
    let text = 'Nodie, mute';
    assert.ok(require('../../lib/now-playing').somethingPlaying(playingNow));
    const voice = new LocalVoice({ config, volume: new Volume({ run: sink.run }), nowPlaying: async () => playingNow, fetchImpl: async url => {
        urls.push(url);
        if (url.includes('transcriptions')) return Response.json({ text });
        throw new Error('Nothing is spoken over the film');
    } });
    let result = await voice.converse(new Uint8Array(200));
    assert.deepEqual([result.reply, result.silent, result.quiet, result.audio.length], ['Muted.', true, true, 0]);
    result = await voice.converse(new Uint8Array(200));
    assert.equal(result.reply, 'Muted.');
    assert.ok(!urls.some(u => u.includes('/api/tts') || u.includes('/api/chat')));
});

test('local voice: the set_volume tool handles indirect requests, needs her name, and speaks the re-read result', async () => {
    const sink = fakeSink({ volume: 50 });
    let text = 'Nodie, the dialogue is really blaring', tts = 0;
    const toolCall = { message: { tool_calls: [{ function: { name: 'set_volume', arguments: { action: 'down', step: 10 } } }] } };
    const bodies = [];
    const voice = new LocalVoice({ config, volume: new Volume({ run: sink.run }), nowPlaying: async () => null, fetchImpl: async (url, options) => {
        if (url.includes('transcriptions')) return Response.json({ text });
        if (url.includes('/api/tts')) { tts++; return new Response(wav()); }
        if (url.includes('/api/chat')) {
            const body = JSON.parse(options.body); bodies.push(body);
            if (body.tools) return Response.json(toolCall);
            return Response.json({ message: { content: 'Say my name first and I will.' } });
        }
        throw new Error('unexpected ' + url);
    } });
    let result = await voice.converse(new Uint8Array(200));
    assert.ok(bodies[0].tools.some(t => t.function.name === 'set_volume'));
    assert.equal(result.reply, 'Volume 40%');
    assert.deepEqual(result.action, { kind: 'volume', action: 'down', status: 'done' });
    assert.equal(tts, 1);
    // Without her name (overheard, or TV dialogue) the tool is refused and nothing changes.
    const changes = () => sink.calls.filter(c => ['set-volume', 'set-mute'].includes(c[1])).length, before = changes();
    text = 'the dialogue is really blaring';
    result = await voice.converse(new Uint8Array(200));
    assert.equal(changes(), before);
    assert.equal(sink.volume, 40);
    assert.equal(result.reply, 'Say my name first and I will.');
});

test('Unmute mode: the prompt note says the app, not the model, changes the volume', () => {
    const { VOLUME_NOTE } = require('../../modules/spoken-controls');
    assert.match(VOLUME_NOTE, /no volume tool/); assert.match(VOLUME_NOTE, /Never claim the volume changed/);
});

test('voice service + local voice: a set_volume tool result while media plays stays quiet on Sofa\'s voice bar', { skip: socketSkip }, async () => {
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net');
    const { VoiceService, jsonFrame, encodeFrame, KIND, FrameDecoder } = require('../../lib/voice-service');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nvolq-')), file = path.join(dir, 'nodie', 'voice.sock');
    const sink = fakeSink({ volume: 50 }), urls = [];
    let playing = playingNow;
    const voice = new LocalVoice({ config, volume: new Volume({ run: sink.run }), nowPlaying: async () => playing, fetchImpl: async (url, options) => {
        urls.push(url);
        if (url.includes('transcriptions')) return Response.json({ text: 'the dialogue is really blaring' });
        if (url.includes('/api/chat')) return Response.json(JSON.parse(options.body).tools ? { message: { tool_calls: [{ function: { name: 'set_volume', arguments: { action: 'down', step: 10 } } }] } } : { message: { content: 'Done.' } });
        throw new Error('unexpected ' + url);
    } });
    const spoken = [];
    const svc = new VoiceService({ file, voice, volume: new Volume({ run: sink.run }), speak: async text => { spoken.push(text); } });
    await svc.start();
    const ask = () => new Promise((resolve, reject) => {
        const socket = net.createConnection({ path: file }), decoder = new FrameDecoder({ json: 1 << 20, audioFrame: 0 }), messages = [];
        socket.on('connect', () => { socket.write(jsonFrame({ v: 1, type: 'ask', format: 's16le', rate: 16000, channels: 1 })); socket.write(encodeFrame(KIND.audio, Buffer.alloc(16000, 1))); socket.write(jsonFrame({ type: 'end' })); });
        socket.on('data', chunk => { for (const f of decoder.push(chunk)) messages.push(f.message); });
        socket.on('error', reject); socket.on('close', () => resolve(messages));
    });
    try {
        // Not a fast-path phrase, so the model's set_volume runs (push-to-talk addresses her).
        let messages = await ask();
        assert.deepEqual(messages.at(-1), { type: 'result', transcript: 'the dialogue is really blaring', reply: 'Volume 40%', action: { kind: 'volume', action: 'down', status: 'done' }, spoken: false, quiet: true });
        assert.deepEqual(spoken, []);
        assert.ok(!messages.some(m => m.state === 'speaking'));
        // Nothing playing: the same result is spoken as usual.
        playing = null;
        messages = await ask();
        assert.equal(messages.at(-1).reply, 'Volume 30%'); assert.equal(messages.at(-1).quiet, undefined);
        assert.deepEqual(spoken, ['Volume 30%']);
    } finally { await svc.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('local voice: set_volume changes need push-to-talk or her real name first, not a soundalike or a passing mention; reading is fine', async () => {
    const sink = fakeSink({ volume: 50 });
    let text, args;
    const voice = new LocalVoice({ config, volume: new Volume({ run: sink.run }), nowPlaying: async () => null, fetchImpl: async (url, options) => {
        if (url.includes('transcriptions')) return Response.json({ text });
        if (url.includes('/api/tts')) return new Response(wav());
        if (url.includes('/api/chat')) return Response.json(JSON.parse(options.body).tools ? { message: { tool_calls: [{ function: { name: 'set_volume', arguments: args } }] } } : { message: { content: 'Who was that for?' } });
        throw new Error('unexpected ' + url);
    } });
    const changes = () => sink.calls.filter(c => ['set-volume', 'set-mute'].includes(c[1])).length;
    // The conversational gate counts these as addressed; the volume check does not.
    for (const heard of ['Naughty, the dialogue is really blaring', 'the dialogue is really blaring Nodie']) {
        for (const request of [{ action: 'down' }, { action: 'mute' }]) {
            text = heard; args = request;
            const result = await voice.converse(new Uint8Array(200));
            assert.equal(changes(), 0, `${heard} ${request.action}`);
            assert.doesNotMatch(result.reply, /Volume/);
        }
    }
    // Reading the volume stays open.
    text = 'the dialogue is really blaring Nodie'; args = { action: 'get' };
    assert.equal((await voice.converse(new Uint8Array(200))).reply, 'Volume 50%');
    // Push-to-talk (Sofa's mic or a wake act) authorises the change without her name.
    text = 'the dialogue is really blaring'; args = { action: 'down' };
    assert.equal((await voice.converse(null, { text, pushToTalk: true, speak: false, persist: false })).reply, 'Volume 45%');
    assert.equal(changes(), 1);
});

test('wpctl/pactl run in the C locale, so their English output parses on any desktop language', async () => {
    const { execRunner } = require('../../lib/volume');
    const saved = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG };
    process.env.LC_ALL = 'de_DE.UTF-8'; process.env.LANG = 'de_DE.UTF-8';
    try {
        // A harmless child (node itself) reports the locale it was given; nothing touches the real volume.
        const out = await execRunner(process.execPath, ['-e', 'process.stdout.write(`${process.env.LC_ALL} ${process.env.LANG} ${Boolean(process.env.PATH)}`)']);
        assert.equal(out, 'C C true');
    } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
});

test('local voice fast path: no name needed while she is on screen; off screen, no name and no push changes nothing', async () => {
    const sink = fakeSink({ volume: 40 }), chats = [];
    const voice = new LocalVoice({ config, volume: new Volume({ run: sink.run }), nowPlaying: async () => null, fetchImpl: async url => {
        if (url.includes('/api/tts')) return new Response(wav());
        if (url.includes('/api/chat')) { chats.push(url); return Response.json({ message: { content: 'Was that for me?' } }); }
        throw new Error('unexpected ' + url);
    } });
    const changes = () => sink.calls.filter(c => ['set-volume', 'set-mute'].includes(c[1])).length;
    // On screen in a conversation (lib/attention.js): "volume up" alone is hers.
    voice.attention = { addressed: () => 'on-screen' };
    const result = await voice.converse(null, { text: 'volume up' });
    assert.equal(result.reply, 'Volume 45%'); assert.equal(changes(), 1); assert.equal(chats.length, 0);
    // Off screen: no name, no push, so nothing changes.
    voice.attention = { addressed: () => null };
    await voice.converse(null, { text: 'volume up' });
    assert.equal(changes(), 1); assert.equal(sink.volume, 45);
});

test('Unmute mode (main.js): the forwarded transcript needs no name while she is on screen, and her name off screen', async () => {
    const main = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../main.js'), 'utf8');
    // The same attention rule as the screen and photo handlers (lib/attention.js via attentionAddressed).
    assert.match(main, /volume\.voiceCommand\(text, \{ addressed: await attentionAddressed\(heard\) \}\)/);
    assert.ok(main.indexOf('volume.voiceCommand(text') < main.indexOf('sofaScreen.voiceCommand(text'));
    // What that handler gets in each case.
    const sink = fakeSink({ volume: 40 }), volume = new Volume({ run: sink.run });
    assert.equal((await volume.voiceCommand('volume up', { addressed: true })).say, 'Volume 45%');
    assert.deepEqual(await volume.voiceCommand('volume up', { addressed: false }), { handled: false });
    assert.equal(sink.volume, 45);
    assert.equal((await volume.voiceCommand('Nodie, volume up', { addressed: false })).say, 'Volume 50%');
});
