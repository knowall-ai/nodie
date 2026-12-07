const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { WakeWord, detectorCommand } = require('../../lib/wake-word');
const schema = require('../../lib/config-schema');
const copy = require('../../modules/settings-copy');

/** A fake detector process (stdin/stdout). */
function fakeSpawn() {
    const procs = [];
    const spawnImpl = (command, args) => {
        const proc = new EventEmitter();
        Object.assign(proc, { command, args, stdin: new PassThrough(), stdout: new PassThrough(), killed: false, written: [] });
        proc.stdin.on('data', chunk => proc.written.push(chunk));
        proc.kill = () => { proc.killed = true; };
        procs.push(proc);
        return proc;
    };
    return { procs, spawnImpl };
}
function make({ mode = 'all', presence = 'away', installed = true, now } = {}) {
    const state = { mode, presence, installed }, logs = [], spawn = fakeSpawn();
    const wake = new WakeWord({ mode: () => state.mode, presence: () => state.presence, detector: () => state.installed ? { command: 'python', args: ['wake_word.py'] } : null, spawnImpl: spawn.spawnImpl, logger: { write: (level, event, fields) => logs.push({ event, ...fields }) }, ...(now ? { now } : {}) });
    return { wake, state, spawn, logs };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const line = (proc, message) => proc.stdout.write(JSON.stringify(message) + '\n');

test('the wake word is opt-in: Settings default to off, and off refuses every wake request', () => {
    assert.equal(schema.normalize({}).WAKE_WORD, 'off');
    assert.equal(schema.normalize({ wakeWord: 'all' }).WAKE_WORD, 'all');
    assert.equal(schema.normalize({ WAKE_WORD: 'always' }).WAKE_WORD, 'off');
    schema.validateSettingsPatch({ WAKE_WORD: 'home' });
    assert.throws(() => schema.validateSettingsPatch({ WAKE_WORD: 'always' }), /wake word/);
    const html = fs.readFileSync(path.join(__dirname, '../../settings.html'), 'utf8');
    for (const [value, label] of [['off', 'Off'], ['home', 'Sofa home screen only'], ['all', 'All apps']]) assert.match(html, new RegExp(`<option value="${value}">${label}</option>`));
    const { wake } = make({ mode: 'off' });
    assert.equal(wake.refusal(), 'off');
    assert.deepEqual(wake.status(), { mode: 'off', state: 'off', code: 'off' });
    assert.equal(copy.wakeWordStatus(wake.status()), '');
});

test('refusal: on screen, and "Sofa home screen only" without a fresh home report', () => {
    let clock = 1000;
    const { wake, state } = make({ mode: 'home', now: () => clock });
    let changes = 0; wake.onChange = () => changes++;
    assert.equal(wake.refusal(), 'not-home', 'no report yet: fail closed');
    wake.setScreen('home');
    assert.equal(wake.refusal(), null);
    assert.equal(wake.staleIn(), 75000);
    clock += 80000;
    assert.equal(wake.refusal(), 'not-home', 'a stale home report no longer counts');
    wake.setScreen('home'); wake.setScreen('app');
    assert.equal(wake.refusal(), 'not-home');
    assert.equal(changes, 2, 'told on each change, not on repeats');
    wake.setScreen('nonsense'); assert.equal(wake.screen, 'app');
    state.mode = 'all'; assert.equal(wake.refusal(), null, 'all apps ignores the screen');
    assert.equal(wake.staleIn(), null);
    state.presence = 'here'; assert.equal(wake.refusal(), 'on-screen');
    assert.equal(copy.wakeWordStatus(wake.status()), 'Paused while Nodie is on screen: her own microphone is listening.');
});

test('the detector gets the audio through a pipe and reports wake offsets; close stops it', async () => {
    const { wake, spawn } = make();
    assert.equal(wake.status().code, 'waiting');
    const wakes = [], errors = [];
    const handle = wake.start({ onWake: (s, e) => wakes.push([s, e]), onError: code => errors.push(code) });
    const proc = spawn.procs[0];
    assert.equal(wake.status().state, 'listening');
    handle.write(Buffer.alloc(3200));
    await tick();
    assert.equal(Buffer.concat(proc.written).length, 3200);
    line(proc, { type: 'ready', engine: 'vosk' });
    line(proc, { type: 'wake', start: 16000, end: 25600, score: 0.9 });
    line(proc, { type: 'wake', start: 'x', end: 1 });
    await tick();
    assert.deepEqual(wakes, [[16000, 25600]]); assert.deepEqual(errors, []);
    handle.close(); handle.close();
    assert.ok(proc.killed);
    assert.equal(wake.armed, 0);
    assert.equal(wake.status().code, 'waiting');
});

test('a detector that cannot load reports a code once; a missing detector is not-installed', async () => {
    const { wake, spawn, logs } = make();
    const errors = [];
    const handle = wake.start({ onWake: () => {}, onError: code => errors.push(code) });
    line(spawn.procs[0], { type: 'error', code: 'engine-missing' });
    spawn.procs[0].emit('exit', 2);
    await tick();
    assert.deepEqual(errors, ['engine-missing']);
    assert.deepEqual(logs, [{ event: 'wake-word.failed', code: 'engine-missing' }]);
    handle.close();
    assert.equal(wake.status().code, 'engine-missing');
    const missing = make({ installed: false });
    assert.equal(missing.wake.available(), false);
    assert.deepEqual(missing.wake.status(), { mode: 'all', state: 'unavailable', code: 'not-installed' });
    const gone = [];
    missing.wake.start({ onWake: () => {}, onError: code => gone.push(code) });
    assert.deepEqual(gone, ['not-installed']);
    assert.equal(missing.spawn.procs.length, 0);
});

test('Nod.ie never opens a microphone for the wake word herself', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../lib/wake-word.js'), 'utf8');
    for (const recorder of ['pw-record', 'parec', 'arecord', 'getUserMedia']) assert.ok(!source.includes(recorder), recorder);
    const sofa = fs.readFileSync(path.join(__dirname, '../../lib/sofa-screen.js'), 'utf8');
    assert.ok(!sofa.includes("'wake-mic'") && !sofa.includes("cmd: 'voice'"));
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
