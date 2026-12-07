const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { WakeWord, detectorCommand, recordersFor, RECORDERS } = require('../../lib/wake-word');
const schema = require('../../lib/config-schema');
const copy = require('../../modules/settings-copy');

/** Fake child processes: the detector (stdin/stdout) and recorders (stdout). */
function fakeSpawn({ failFirstRecorder = false } = {}) {
    const procs = [];
    const spawnImpl = (command, args) => {
        const proc = new EventEmitter();
        Object.assign(proc, { command, args, stdin: new PassThrough(), stdout: new PassThrough(), killed: false, written: [] });
        proc.stdin.on('data', chunk => proc.written.push(chunk));
        proc.kill = () => { proc.killed = true; };
        procs.push(proc);
        if (failFirstRecorder && command === RECORDERS[0][0]) setImmediate(() => proc.emit('exit', 1));
        return proc;
    };
    return { procs, spawnImpl, detector: () => procs.find(p => p.command === 'python'), recorder: () => procs.filter(p => p.command !== 'python').at(-1) };
}
function fakeSofa({ refuse = null } = {}) {
    const calls = [];
    return {
        calls,
        wakeMic: async live => { calls.push(['wake-mic', live]); if (refuse && live) throw Object.assign(new Error(refuse), { code: refuse }); return { ok: true }; },
        startVoice: async ticket => { calls.push(['voice', ticket]); return { ok: true }; }
    };
}
function make({ mode = 'all', presence = 'away', sofa = fakeSofa(), busy = false, spawn = fakeSpawn(), detector = { command: 'python', args: ['wake_word.py'] }, now, timing } = {}) {
    const state = { mode, presence, busy }, logs = [];
    const wake = new WakeWord({ mode: () => state.mode, presence: () => state.presence, sofa, busy: () => state.busy, detector: () => detector, spawnImpl: spawn.spawnImpl, logger: { write: (level, event, fields) => logs.push({ event, ...fields }) }, ...(now ? { now } : {}), timing: { retryMs: 60000, ...timing } });
    return { wake, state, sofa, spawn, logs };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const pcm = (samples, value = 100) => { const b = Buffer.alloc(samples * 2); for (let i = 0; i < samples; i++) b.writeInt16LE(value, i * 2); return b; };
const line = (proc, message) => proc.stdout.write(JSON.stringify(message) + '\n');

test('the wake word is opt-in: Settings default to off, and off never opens a microphone or asks Sofa', async () => {
    assert.equal(schema.normalize({}).WAKE_WORD, 'off');
    assert.equal(schema.normalize({ wakeWord: 'all' }).WAKE_WORD, 'all');
    assert.equal(schema.normalize({ WAKE_WORD: 'always' }).WAKE_WORD, 'off');
    schema.validateSettingsPatch({ WAKE_WORD: 'home' });
    assert.throws(() => schema.validateSettingsPatch({ WAKE_WORD: 'always' }), /wake word/);
    const html = fs.readFileSync(path.join(__dirname, '../../settings.html'), 'utf8');
    for (const [value, label] of [['off', 'Off'], ['home', 'Sofa home screen only'], ['all', 'All apps']]) assert.match(html, new RegExp(`<option value="${value}">${label}</option>`));
    const { wake, sofa, spawn } = make({ mode: 'off' });
    wake.update(); await tick();
    assert.equal(spawn.procs.length, 0); assert.deepEqual(sofa.calls, []);
    assert.deepEqual(wake.status(), { mode: 'off', state: 'off', code: 'off' });
});

test('the mic opens only after Sofa accepts the indicator, and the indicator comes down when it closes', async () => {
    const { wake, state, sofa, spawn, logs } = make();
    wake.update(); await tick(); await tick();
    assert.deepEqual(sofa.calls[0], ['wake-mic', true]);
    assert.ok(spawn.detector(), 'detector started');
    assert.equal(spawn.recorder().command, 'pw-record');
    assert.deepEqual(spawn.recorder().args, RECORDERS[0][1]);
    assert.equal(wake.status().state, 'listening');
    // Nod.ie comes on screen: her own mic is the one listening.
    state.presence = 'here'; wake.update(); await tick();
    assert.ok(spawn.recorder().killed && spawn.detector().killed);
    assert.deepEqual(sofa.calls.at(-1), ['wake-mic', false]);
    assert.deepEqual(wake.status(), { mode: 'all', state: 'paused', code: 'on-screen' });
    assert.ok(logs.some(l => l.event === 'wake-word.closed' && l.code === 'on-screen'));
    wake.stop();
});

test('an older Sofa that cannot show the indicator means no microphone at all', async () => {
    const { wake, spawn } = make({ sofa: fakeSofa({ refuse: 'needs-update' }) });
    wake.update(); await tick(); await tick();
    assert.equal(spawn.procs.length, 0);
    assert.deepEqual(wake.status(), { mode: 'all', state: 'unavailable', code: 'needs-update' });
    assert.equal(copy.wakeWordStatus(wake.status()), 'Needs a newer Sofa, which can show the microphone sign.');
    wake.stop();
});

test('"Sofa home screen only" listens only while Sofa reports its home screen, and closes when an app comes in front', async () => {
    let clock = 1000;
    const { wake, spawn } = make({ mode: 'home', now: () => clock });
    wake.update(); await tick();
    assert.equal(spawn.procs.length, 0, 'no report yet: closed');
    assert.equal(wake.status().code, 'not-home');
    wake.setScreen('home'); await tick(); await tick();
    assert.equal(wake.status().state, 'listening');
    wake.setScreen('app'); await tick();
    assert.ok(spawn.recorder().killed);
    assert.equal(wake.status().code, 'not-home');
    // A stale home report no longer counts.
    wake.setScreen('home'); await tick(); await tick();
    assert.equal(wake.status().state, 'listening');
    clock += 80000; wake.update(); await tick();
    assert.equal(wake.status().code, 'not-home');
    wake.setScreen('nonsense');
    assert.equal(wake.screen, 'home');
    wake.stop();
});

test('a missing recorder is skipped for the next one', async () => {
    const spawn = fakeSpawn({ failFirstRecorder: true });
    const { wake } = make({ spawn });
    wake.update(); await tick(); await tick(); await tick();
    assert.deepEqual([spawn.recorder().command, spawn.recorder().args.at(-1)], ['parec', '--device=echo-cancel-source']);
    assert.equal(wake.status().state, 'listening');
    wake.stop();
});

test('audio goes to the detector and only the last few seconds are held, in memory', async () => {
    const { wake, spawn } = make({ timing: { ringMs: 1000 } });
    wake.update(); await tick(); await tick();
    for (let i = 0; i < 30; i++) spawn.recorder().stdout.write(pcm(1600));
    await tick();
    assert.equal(Buffer.concat(spawn.detector().written).length, 30 * 1600 * 2);
    const held = wake.ring.reduce((n, c) => n + c.data.length, 0) / 2;
    assert.ok(held <= 16000 + 1600, `held ${held} samples`);
    wake.close('test');
    assert.deepEqual(wake.ring, []);
    wake.stop();
});

test('the wake word asks Sofa to pop up its voice bar with a one-time ticket; the voice service claims its audio', async () => {
    const { wake, sofa, spawn } = make();
    wake.update(); await tick(); await tick();
    const rec = spawn.recorder();
    rec.stdout.write(pcm(16000, 1)); rec.stdout.write(pcm(8000, 2)); rec.stdout.write(pcm(8000, 3));
    await tick();
    // The detector heard "Hey Nodie" between 1.0 s and 1.5 s.
    line(spawn.detector(), { type: 'wake', start: 16000, end: 24000, score: 0.9 });
    await tick(); await tick();
    const [kind, ticket] = sofa.calls.at(-1);
    assert.equal(kind, 'voice'); assert.match(ticket, /^[0-9a-f]{32}$/);
    assert.equal(wake.claim('0'.repeat(32)), null, 'a wrong ticket is refused');
    const feed = wake.claim(ticket);
    assert.ok(feed);
    assert.equal(wake.claim(ticket), null, 'single use');
    // The wake phrase starts 300 ms before the detector's start; what follows is kept separately.
    assert.equal(feed.wake.length, (8000 + 4800) * 2);
    assert.equal(feed.wake.readInt16LE(0), 1); assert.equal(feed.wake.readInt16LE(feed.wake.length - 2), 2);
    assert.equal(feed.after.length, 8000 * 2); assert.equal(feed.after.readInt16LE(0), 3);
    const live = []; feed.onAudio(chunk => live.push(chunk));
    let ended = 0; feed.onEnd(() => ended++);
    rec.stdout.write(pcm(1600, 4)); await tick();
    assert.equal(live.length, 1);
    // A second wake while the first is in use is ignored.
    line(spawn.detector(), { type: 'wake', start: 30000, end: 33000, score: 0.9 }); await tick();
    assert.equal(sofa.calls.filter(c => c[0] === 'voice').length, 1);
    // The mic closing ends the claimed request.
    wake.close('on-screen');
    assert.equal(ended, 1);
    wake.stop();
});

test('an unclaimed ticket expires and its audio is dropped; a wake while busy is ignored', async () => {
    const { wake, state, sofa, spawn, logs } = make({ timing: { ticketMs: 30 } });
    wake.update(); await tick(); await tick();
    spawn.recorder().stdout.write(pcm(32000)); await tick();
    line(spawn.detector(), { type: 'wake', start: 16000, end: 24000, score: 0.9 }); await tick(); await tick();
    const ticket = sofa.calls.at(-1)[1];
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(wake.claim(ticket), null);
    assert.ok(logs.some(l => l.event === 'wake-word.unclaimed'));
    state.busy = true;
    line(spawn.detector(), { type: 'wake', start: 40000, end: 44000, score: 0.9 }); await tick(); await tick();
    assert.equal(sofa.calls.filter(c => c[0] === 'voice').length, 1);
    assert.ok(logs.some(l => l.event === 'wake-word.ignored' && l.code === 'busy'));
    // Logs never carry audio or words.
    assert.ok(logs.every(l => Object.keys(l).every(k => ['event', 'code'].includes(k))));
    wake.stop();
});

test('a detector that cannot load reports why and the mic closes', async () => {
    const { wake, spawn, sofa } = make();
    wake.update(); await tick(); await tick();
    line(spawn.detector(), { type: 'error', code: 'engine-missing' }); await tick();
    assert.ok(spawn.recorder().killed);
    assert.deepEqual(sofa.calls.at(-1), ['wake-mic', false]);
    assert.equal(wake.status().code, 'engine-missing');
    wake.stop();
});

test('detectorCommand is null until scripts/setup-wake-word.sh has installed the detector', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-root-'));
    assert.equal(detectorCommand(() => undefined, root), null);
    const exists = () => true;
    const command = detectorCommand((key, fallback) => ({ NODIE_WAKE_US_ACCENT: 'on', NODIE_WAKE_THRESHOLD: '0.6' })[key] ?? fallback, root, exists);
    assert.equal(command.command, path.join(root, '.venv-wake', 'bin', 'python'));
    assert.deepEqual(command.args, ['-I', path.join(root, 'voice', 'wake_word.py'), '--engine', 'vosk', '--model', path.join(root, 'voice-models', 'vosk-model-small-en-us-0.15'), '--threshold', '0.6', '--us-accent']);
    // openWakeWord needs a model you trained yourself: no default.
    assert.equal(detectorCommand((key, fallback) => ({ NODIE_WAKE_ENGINE: 'openwakeword' })[key] ?? fallback, root, exists), null);
});

test('the echo-cancelled PipeWire source is captured by name first, then the default source', () => {
    const source = ([, args]) => args.find(a => a === '--target') ? args[args.indexOf('--target') + 1] : (args.find(a => a.startsWith('--device=')) || '').slice(9) || 'default';
    assert.deepEqual(RECORDERS.map(r => [r[0], source(r)]), [['pw-record', 'echo-cancel-source'], ['parec', 'echo-cancel-source'], ['parec', 'default'], ['arecord', 'default']]);
    assert.deepEqual(recordersFor('default').map(r => r[0]), ['pw-record', 'parec', 'arecord']);
    assert.ok(recordersFor('default').every(([, args]) => !args.some(a => /target|device/.test(a))));
    // A source name is a plain node name, never an option.
    assert.deepEqual(recordersFor('--evil x').map(r => r[0]), ['pw-record', 'parec', 'arecord']);
    const main = fs.readFileSync(path.join(__dirname, '../../main.js'), 'utf8');
    assert.match(main, /recordersFor\(env\.getConfig\('NODIE_WAKE_SOURCE'/);
});
