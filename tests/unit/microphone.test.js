const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const mic = require('../../modules/microphone');
const { normalize, validate, validateSettingsPatch, aliases } = require('../../lib/config-schema');

const input = (deviceId, label, groupId = deviceId) => ({ kind: 'audioinput', deviceId, label, groupId });
const ECHO = input('echo1', 'Echo-cancelled microphone (Kinect)');
const KINECT = input('kinect1', 'Xbox NUI Sensor Multichannel');
const USB = input('usb1', 'USB Audio Microphone');
const devices = (defaultLabel = 'Default') => [input('default', defaultLabel, 'g-default'), ECHO, KINECT, USB, { kind: 'videoinput', deviceId: 'cam', label: 'Camera' }];
// Each capture site's own constraints, as before this change.
const CONVERSATION = { echoCancellation: true, noiseSuppression: false, autoGainControl: true, channelCount: 1 };
const LOCAL = { echoCancellation: true, channelCount: 1 };

test('the echo-cancelled microphone turns off the browser processing PipeWire already does', () => {
    const { audio, device, missing } = mic.constraints(CONVERSATION, devices(), 'echo1');
    assert.equal(device, ECHO); assert.equal(missing, false);
    assert.deepEqual(audio, { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1, deviceId: { exact: 'echo1' } });
    assert.ok(mic.isEchoCancel({ label: 'echo-cancel-source' }));
    assert.ok(!mic.isEchoCancel({ label: '' }) && !mic.isEchoCancel(null));
});

test('any other microphone keeps each capture site\'s constraints exactly', () => {
    assert.deepEqual(mic.constraints(CONVERSATION, devices(), 'usb1').audio, { ...CONVERSATION, deviceId: { exact: 'usb1' } });
    assert.deepEqual(mic.constraints(LOCAL, devices(), 'kinect1').audio, { ...LOCAL, deviceId: { exact: 'kinect1' } });
    // Automatic on an ordinary default: exactly today's request, no deviceId.
    assert.deepEqual(mic.constraints(CONVERSATION, [input('default', 'Default - USB Audio Microphone'), USB], '').audio, CONVERSATION);
    assert.deepEqual(mic.constraints(LOCAL, [], '').audio, LOCAL);
    // channelCount stays 1 even if a site forgot it.
    assert.equal(mic.constraints({ echoCancellation: true }, [], '').audio.channelCount, 1);
});

test('a chosen microphone that is missing falls back to Automatic (the system default)', () => {
    const plan = mic.constraints(CONVERSATION, [input('default', 'Default - USB Audio Microphone'), USB], 'echo1');
    assert.equal(plan.missing, true); assert.equal(plan.chosen, false); assert.equal(plan.device, USB);
    assert.deepEqual(plan.audio, CONVERSATION);
    // Missing, but the default is the echo-cancel node: its processing is still turned off.
    const onEcho = mic.constraints(CONVERSATION, [input('default', 'Default - Echo-cancelled microphone (Kinect)'), ECHO, USB], 'gone');
    assert.equal(onEcho.missing, true); assert.equal(onEcho.audio.echoCancellation, false); assert.equal(onEcho.audio.deviceId, undefined);
    // Before any permission grant there are no ids, so it cannot be told missing: asked for, not demanded.
    const unnamed = mic.constraints(LOCAL, [{ kind: 'audioinput', deviceId: '', label: '', groupId: '' }], 'usb1');
    assert.equal(unnamed.missing, false); assert.deepEqual(unnamed.audio, { ...LOCAL, deviceId: { ideal: 'usb1' } });
});

test('Automatic resolves the system default by its "Default - <name>" label, a shared groupId, or the first input', () => {
    assert.equal(mic.systemDefault(devices('Default - Echo-cancelled microphone (Kinect)')), ECHO);
    assert.equal(mic.systemDefault([input('default', 'Default', 'usb1'), ECHO, USB]), USB);
    assert.equal(mic.systemDefault([USB, ECHO]), USB);
    assert.equal(mic.systemDefault(devices('Default')), null, 'a bare "Default" with no shared group cannot be told');
    assert.equal(mic.systemDefault([]), null);
    // Automatic on the echo-cancel default: processing off, still no deviceId.
    const auto = mic.constraints(CONVERSATION, devices('Default - Echo-cancelled microphone (Kinect)'), '');
    assert.deepEqual(auto.audio, { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 });
});

test('open() asks for the planned constraints, and falls back to the default if the device vanished meanwhile', async () => {
    const asked = [];
    const media = (fail) => ({ enumerateDevices: async () => devices(), getUserMedia: async request => { asked.push(request); if (fail && asked.length === 1) throw Object.assign(new Error('gone'), { name: 'OverconstrainedError' }); return { request }; } });
    await mic.open(CONVERSATION, { mediaDevices: media(false), choice: 'echo1' });
    assert.deepEqual(asked[0], { audio: { ...CONVERSATION, echoCancellation: false, autoGainControl: false, deviceId: { exact: 'echo1' } }, video: false });
    asked.length = 0;
    await mic.open(CONVERSATION, { mediaDevices: media(true), choice: 'usb1' });
    assert.equal(asked.length, 2); assert.deepEqual(asked[1], { audio: CONVERSATION, video: false });
    // No enumerateDevices (an old browser or a test stand-in): today's request.
    asked.length = 0;
    await mic.open(LOCAL, { mediaDevices: { getUserMedia: async request => asked.push(request) }, choice: '' });
    assert.deepEqual(asked[0], { audio: LOCAL, video: false });
    // Other errors (permission refused) are not hidden by a retry.
    await assert.rejects(mic.open(LOCAL, { mediaDevices: { enumerateDevices: async () => devices(), getUserMedia: async () => { throw Object.assign(new Error('no'), { name: 'NotAllowedError' }); } }, choice: 'usb1' }), /no/);
});

test('the picker: Automatic shows the resolved device, the echo-cancelled one is recommended, a missing choice is said', () => {
    const view = mic.describe(devices('Default - USB Audio Microphone'), '');
    assert.deepEqual(view.options.map(option => option.text), ['Automatic (system default): USB Audio Microphone', 'Echo-cancelled microphone (Kinect) (recommended)', 'Xbox NUI Sensor Multichannel', 'USB Audio Microphone']);
    assert.equal(view.value, '');
    assert.match(view.status, /^In use: USB Audio Microphone \(the system default\)\. Echo-cancelled microphone \(Kinect\) is recommended/);
    const chosen = mic.describe(devices(), 'echo1');
    assert.equal(chosen.status, 'In use: Echo-cancelled microphone (Kinect).');
    const missing = mic.describe([input('default', 'Default - USB Audio Microphone'), USB], 'echo1');
    assert.equal(missing.value, 'echo1', 'kept, so it is used again when plugged back in');
    assert.equal(missing.options.at(-1).text, 'Not connected (chosen microphone)'); assert.equal(missing.missing, true); assert.equal(view.missing, false);
    assert.match(missing.status, /^The chosen microphone isn't connected, so Nodie is using the system default: USB Audio Microphone\./);
    // No permission yet: empty labels are numbered, never blank, and the line says why.
    const unnamed = mic.describe([{ kind: 'audioinput', deviceId: 'a', label: '', groupId: '' }, { kind: 'audioinput', deviceId: 'b', label: '', groupId: '' }], '');
    assert.deepEqual(unnamed.options.map(option => option.text), ['Automatic (system default)', 'Microphone 1', 'Microphone 2']);
    assert.match(unnamed.status, /names appear once Nodie has been allowed/);
    assert.match(mic.describe([], '').status, /No microphone found/);
});

test('the microphone choice is a stored setting: saved by key, read back, validated', () => {
    assert.equal(normalize({}).MICROPHONE_DEVICE, '');
    assert.equal(aliases.MICROPHONE_DEVICE, 'microphoneDevice');
    // main.js stores each saved key under its alias and reads config() back from the store the same way.
    const store = {};
    const next = validate({ VOICE_MODE: 'local', ...validateSettingsPatch({ MICROPHONE_DEVICE: 'echo1' }) });
    store[aliases.MICROPHONE_DEVICE] = next.MICROPHONE_DEVICE;
    assert.equal(normalize({ VOICE_MODE: 'local', ...Object.fromEntries(Object.entries(aliases).map(([key, alias]) => [key, store[alias]])) }).MICROPHONE_DEVICE, 'echo1');
    assert.doesNotThrow(() => validateSettingsPatch({ MICROPHONE_DEVICE: '' }));
    for (const bad of [1, null, 'x'.repeat(513), 'a\nb']) assert.throws(() => validateSettingsPatch({ MICROPHONE_DEVICE: bad }), /Invalid microphone/);
    assert.equal(normalize({ microphoneDevice: 42 }).MICROPHONE_DEVICE, '');
    // Saved on the desktop's Save and on the TV as soon as it changes.
    assert.match(fs.readFileSync('settings.js', 'utf8'), /MICROPHONE_DEVICE: el\('microphoneDevice'\)\.value/);
    assert.match(fs.readFileSync('modules/settings-tv.js', 'utf8'), /microphoneDevice: 'MICROPHONE_DEVICE'/);
});

test('all three capture sites open the microphone through the shared helper', () => {
    for (const file of ['modules/audio-capture-web.js', 'modules/local-voice-session.js', 'modules/enrolment-overlay.js']) {
        const source = fs.readFileSync(file, 'utf8');
        assert.match(source, /globalThis\.NodieMicrophone\.open\(audio\)/, file);
        assert.ok(!/getUserMedia\(\{ audio: \{/.test(source), `${file} still builds its own request`);
    }
    assert.ok(fs.readFileSync('index.html', 'utf8').indexOf('modules/microphone.js') < fs.readFileSync('index.html', 'utf8').indexOf('modules/audio-capture-web.js'));
});

test('the Settings window may use audio only, and only behind the presence gate', () => {
    const main = fs.readFileSync('main.js', 'utf8');
    assert.match(main, /types\.every\(type => type === 'audio'\)/);
    assert.match(main, /settingsAudio\(contents, details\?\.mediaTypes \|\| \[\]\)\) && permission === 'media' && presenceGate\.mayCapture\('permission'\)/);
});

/*
 * Both ways Nodie runs: standalone (our scripts/setup-echo-cancel.sh node, "Echo-cancelled microphone")
 * and under Sofa Launcher on the TV (Sofa's node, "Echo-cancelled microphone (Kinect)"). Same node.name,
 * so the same picker and constraints; only the hint differs when there is no such node.
 */
const OURS = input('ours', 'Echo-cancelled microphone');
const SOFA = input('sofa', 'Echo-cancelled microphone (Kinect)');
const NAMED_BY_NODE = input('bare', 'echo-cancel-source');
for (const [mode, node, sofa] of [['standalone', OURS, false], ['under Sofa', SOFA, true]]) {
    test(`${mode}: the echo-cancel node is recommended and used without browser processing`, () => {
        const list = [input('default', `Default - ${node.label}`), node, USB];
        const view = mic.describe(list, '', { sofa });
        assert.ok(view.options.some(option => option.text === `${node.label} (recommended)`));
        assert.equal(view.status, `In use: ${node.label} (the system default).`);
        assert.equal(mic.constraints(CONVERSATION, list, '').audio.echoCancellation, false);
        assert.equal(mic.constraints(LOCAL, list, node.deviceId).audio.noiseSuppression, false);
        // Another microphone chosen: today's constraints, and the node is pointed out.
        assert.deepEqual(mic.constraints(CONVERSATION, list, 'usb1').audio, { ...CONVERSATION, deviceId: { exact: 'usb1' } });
        assert.match(mic.describe(list, 'usb1', { sofa }).status, /is recommended: it stops Nodie hearing herself/);
    });
    test(`${mode}: when the echo-cancel node goes (PipeWire restart, its drop-in removed) Nodie falls back quietly`, async () => {
        const gone = [input('default', 'Default - USB Audio Microphone'), USB];
        for (const choice of ['', node.deviceId]) {
            const plan = mic.constraints(CONVERSATION, gone, choice);
            assert.deepEqual(plan.audio, CONVERSATION, 'today\'s constraints on the default source');
            assert.equal(plan.missing, Boolean(choice));
            const asked = [];
            await mic.open(CONVERSATION, { mediaDevices: { enumerateDevices: async () => gone, getUserMedia: async request => { asked.push(request); return {}; } }, choice });
            assert.deepEqual(asked, [{ audio: CONVERSATION, video: false }]);
        }
        const status = mic.describe(gone, '', { sofa }).status;
        assert.match(status, sofa ? /^In use: USB Audio Microphone \(the system default\)\. Set up echo cancellation \(see Sofa → Settings → Microphone\)\.$/ : /No echo-cancelled microphone/);
        assert.ok(!/Sofa/.test(mic.describe(gone, '').status), 'standalone never mentions Sofa');
    });
}
test('the node is recognised by its node.name when PipeWire gives no description', () => {
    assert.ok(mic.isEchoCancel(NAMED_BY_NODE));
    assert.equal(mic.constraints(CONVERSATION, [NAMED_BY_NODE], 'bare').audio.autoGainControl, false);
});
test('Settings learns whether Sofa is there from the existing presentation (launch mode), not by guessing', () => {
    assert.match(fs.readFileSync('settings.js', 'utf8'), /api\.settingsPresentation\?\.\(\)\.then\(presentation => \{ microphone\.sofa = Boolean\(presentation\?\.sofa\)/);
    assert.match(fs.readFileSync('main.js', 'utf8'), /sofa: launchMode === 'tv' \? sofaAppearance : null/);
});

test('a microphone that vanishes mid-conversation is reopened on what is there now', async () => {
    const Capture = require('../../modules/audio-capture-web.js');
    let ended;
    const track = { stop() {}, addEventListener: (type, fn) => { if (type === 'ended') ended = fn; } };
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
    const capture = new Capture(() => {});
    let lost = 0; capture.onReopen = () => lost++;
    globalThis.navigator ??= {};
    const saved = globalThis.window;
    globalThis.window = { AudioContext: class { createMediaStreamSource() { return { connect() {}, disconnect() {} }; } createAnalyser() { return { disconnect() {} }; } resume() { return Promise.resolve(); } close() { return Promise.resolve(); } }, location: { pathname: '/' }, Recorder: class { start() { return Promise.resolve(); } close() {} } };
    const mediaDevices = { getUserMedia: async () => stream };
    Object.defineProperty(globalThis, 'navigator', { value: { mediaDevices }, configurable: true, writable: true });
    try {
        await capture.start();
        ended(); assert.equal(lost, 1);
        capture.stop(); ended(); assert.equal(lost, 1, 'not after Nodie stopped it herself');
    } finally { globalThis.window = saved; }
    assert.match(fs.readFileSync('renderer.js', 'utf8'), /capture\.onReopen = \(\) => \{ if \(this\.state\.audioCapture !== capture\) return;[^\n]*this\.stopMicrophone\(\); void this\.startMicrophone\(\); \};/);
});

/*
 * First capture of a session: before the permission grant the list has no names, so the echo-cancel
 * default is only recognisable once the stream is open. open() then turns the browser processing off.
 */
function firstGrant({ label = 'Echo-cancelled microphone (Kinect)', deviceId = 'default', apply = 'works' } = {}) {
    let granted = false;
    const log = { opened: [], applied: [], stopped: 0 };
    const named = [input('default', `Default - ${label}`), input('dev1', label), USB];
    const unnamed = named.map(device => ({ ...device, deviceId: '', label: '' }));
    const makeStream = audio => {
        const settings = { deviceId, echoCancellation: audio.echoCancellation, autoGainControl: audio.autoGainControl, noiseSuppression: audio.noiseSuppression };
        const track = {
            label, stopped: false,
            stop() { if (!this.stopped) { this.stopped = true; log.stopped++; } },
            getSettings: () => ({ ...settings }),
            applyConstraints: async wanted => {
                log.applied.push(wanted);
                if (apply === 'throws') throw Object.assign(new Error('not supported'), { name: 'OverconstrainedError' });
                if (apply === 'works') Object.assign(settings, { echoCancellation: wanted.echoCancellation, autoGainControl: wanted.autoGainControl, noiseSuppression: wanted.noiseSuppression });
            },
        };
        return { track, getTracks: () => [track], getAudioTracks: () => [track] };
    };
    const mediaDevices = {
        enumerateDevices: async () => granted ? named : unnamed,
        getUserMedia: async ({ audio }) => { granted = true; log.opened.push(audio); const stream = makeStream(audio); log.last = stream; return stream; },
    };
    return { mediaDevices, log };
}

test('first grant, unnamed list: the echo-cancel default is recognised once open and its processing turned off on the track', async () => {
    const { mediaDevices, log } = firstGrant();
    const stream = await mic.open(CONVERSATION, { mediaDevices, choice: '' });
    assert.deepEqual(log.opened, [CONVERSATION], 'opened with today\'s request, since nothing was named yet');
    assert.deepEqual(log.applied, [{ ...CONVERSATION, echoCancellation: false, autoGainControl: false, noiseSuppression: false }]);
    assert.equal(log.stopped, 0, 'the same stream is kept');
    assert.deepEqual(stream.track.getSettings(), { deviceId: 'default', echoCancellation: false, autoGainControl: false, noiseSuppression: false });
});

test('first grant: when the track cannot change (throws, or ignores it) the stream is reopened once and the first is stopped', async () => {
    for (const apply of ['throws', 'ignored']) {
        const { mediaDevices, log } = firstGrant({ apply, deviceId: 'dev1' });
        const stream = await mic.open(LOCAL, { mediaDevices, choice: '' });
        assert.equal(log.opened.length, 2, apply);
        assert.deepEqual(log.opened[1], { ...LOCAL, echoCancellation: false, autoGainControl: false, noiseSuppression: false });
        assert.equal(log.stopped, 1, `${apply}: the first stream is stopped, never leaked`);
        assert.equal(stream, log.last); assert.equal(stream.track.stopped, false);
        assert.equal(log.applied.length, 1, 'no loop: the reopened stream is not corrected again');
    }
});

test('first grant on any other microphone: the stream is left exactly as opened', async () => {
    const { mediaDevices, log } = firstGrant({ label: 'USB Audio Microphone' });
    const stream = await mic.open(CONVERSATION, { mediaDevices, choice: '' });
    assert.deepEqual(log.opened, [CONVERSATION]);
    assert.deepEqual(log.applied, []); assert.equal(log.stopped, 0);
    assert.equal(stream.track.getSettings().echoCancellation, true);
});

test('already opened without processing (names known): nothing more is done', async () => {
    const { mediaDevices, log } = firstGrant();
    await mediaDevices.getUserMedia({ audio: {} }); log.opened.length = 0; log.stopped = 0; // the grant happened earlier
    await mic.open(CONVERSATION, { mediaDevices, choice: '' });
    assert.deepEqual(log.opened, [{ ...CONVERSATION, echoCancellation: false, autoGainControl: false }]);
    assert.deepEqual(log.applied, []);
});

/*
 * The chosen microphone was unplugged when a conversation started (so it opened on the default) and is
 * plugged back in: capture switches back to it. Settings' line says what is actually capturing.
 */
function changingDevices(present) {
    const listeners = new Set();
    let devices = present;
    return {
        set(next) { devices = next; for (const fn of listeners) fn(); },
        enumerateDevices: async () => devices,
        addEventListener: (type, fn) => { if (type === 'devicechange') listeners.add(fn); },
        removeEventListener: (type, fn) => listeners.delete(fn),
        listeners,
    };
}
const liveTrack = deviceId => ({ readyState: 'live', label: '', stop() { this.readyState = 'ended'; }, getSettings: () => ({ deviceId }), addEventListener() {} });
const streamOf = audio => ({ getTracks: () => [audio], getAudioTracks: () => [audio] });
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));

test('watch: the chosen microphone reconnecting switches back once, after the changes settle', async () => {
    const media = changingDevices([input('default', 'Default - USB Audio Microphone'), USB]);
    let calls = 0;
    const dispose = mic.watch(streamOf(liveTrack('default')), () => calls++, { mediaDevices: media, choice: () => 'echo1', delay: 20 });
    media.set([input('default', 'Default - USB Audio Microphone'), USB]); await tick(40);
    assert.equal(calls, 0, 'an unrelated change: nothing');
    media.set([input('default', 'Default - USB Audio Microphone'), USB, ECHO]); media.set([input('default', 'Default - USB Audio Microphone'), USB, ECHO]);
    await tick(10); assert.equal(calls, 0, 'debounced');
    await tick(40); assert.equal(calls, 1);
    media.set([input('default', 'Default - USB Audio Microphone'), USB]); media.set([USB, ECHO]); await tick(40);
    assert.equal(calls, 1, 'one-shot: never loops'); assert.equal(media.listeners.size, 0, 'stops listening');
    dispose();
});

test('watch: nothing when already on the chosen one, with Automatic, or once stopped', async () => {
    const media = changingDevices([USB, ECHO]);
    let calls = 0;
    mic.watch(streamOf(liveTrack('echo1')), () => calls++, { mediaDevices: media, choice: () => 'echo1', delay: 5 });
    mic.watch(streamOf(liveTrack('default')), () => calls++, { mediaDevices: media, choice: () => '', delay: 5 });
    const dispose = mic.watch(streamOf(liveTrack('default')), () => calls++, { mediaDevices: media, choice: () => 'echo1', delay: 5 });
    dispose();
    media.set([USB, ECHO]); await tick(30);
    assert.equal(calls, 0);
});

test('conversation capture: reconnect reopens through the owner; paused waits for resume; stopped (muted) never reopens', async () => {
    const Capture = require('../../modules/audio-capture-web.js');
    const media = changingDevices([input('default', 'Default - USB Audio Microphone'), USB]);
    const saved = { window: globalThis.window, navigator: globalThis.navigator, nodie: globalThis.NodieConfig };
    globalThis.window = { AudioContext: class { createMediaStreamSource() { return { connect() {}, disconnect() {} }; } createAnalyser() { return { disconnect() {} }; } resume() { return Promise.resolve(); } close() { return Promise.resolve(); } }, location: { pathname: '/' }, Recorder: class { start() { return Promise.resolve(); } close() {} } };
    globalThis.NodieConfig = { MICROPHONE_DEVICE: 'echo1' };
    media.getUserMedia = async () => streamOf(liveTrack('default'));
    Object.defineProperty(globalThis, 'navigator', { value: { mediaDevices: media }, configurable: true, writable: true });
    const realWatch = mic.watch;
    mic.watch = (stream, fn, options = {}) => realWatch(stream, fn, { ...options, delay: 5 });
    try {
        const open = async () => { const capture = new Capture(() => {}); let reopened = 0; capture.onReopen = () => reopened++; await capture.start(); return { capture, count: () => reopened }; };
        const a = await open();
        media.set([input('default', 'Default - USB Audio Microphone'), USB, ECHO]); await tick(30);
        assert.equal(a.count(), 1, 'switched back');
        a.capture.stop();
        media.set([USB]);
        const b = await open();
        b.capture.pause();
        media.set([USB, ECHO]); await tick(30);
        assert.equal(b.count(), 0, 'not while paused');
        b.capture.resume(); assert.equal(b.count(), 1, 'on resume');
        b.capture.stop();
        media.set([USB]);
        const c = await open();
        c.capture.stop(); // muted: the renderer stops capture
        media.set([USB, ECHO]); await tick(30);
        assert.equal(c.count(), 0, 'a closed microphone is never reopened');
    } finally {
        mic.watch = realWatch; globalThis.window = saved.window; globalThis.NodieConfig = saved.nodie;
        Object.defineProperty(globalThis, 'navigator', { value: saved.navigator, configurable: true, writable: true });
    }
    // The owner's reopen is its usual start, which does nothing while muted, disconnected or off screen.
    const renderer = fs.readFileSync('renderer.js', 'utf8');
    assert.match(renderer, /async startMicrophone\(\) \{\n\s+if \(this\.state\.isMuted \|\| !this\.state\.isConnected \|\| this\.state\.audioCapture\) return;\n\s+if \(this\.mayCapture\?\.\('mic', 'unmute'\) === false\) return;/);
});

test('"In use" is the device actually capturing, reported when it opens and when it stops', async () => {
    const reports = [];
    globalThis.nodie = { reportMicrophone: value => reports.push(value) };
    try {
        const media = changingDevices([input('default', 'Default - USB Audio Microphone', 'g'), USB, input('kin', 'Xbox NUI Sensor Multichannel', 'g2')]);
        media.getUserMedia = async () => streamOf(liveTrack('default'));
        const stream = await mic.open(LOCAL, { mediaDevices: media, choice: 'echo1' });
        assert.deepEqual(reports.at(-1), { deviceId: 'usb1', label: 'USB Audio Microphone' }, 'the default it really opened, not the saved choice');
        assert.deepEqual(mic.inUse(), { deviceId: 'usb1', label: 'USB Audio Microphone' });
        stream.getAudioTracks()[0].stop();
        assert.notDeepEqual(mic.inUse(), { deviceId: 'usb1', label: 'USB Audio Microphone' }, 'stopped: no longer in use');
    } finally { delete globalThis.nodie; }
    // Settings' line from it: the saved choice is back but capture is still on the default.
    const devicesNow = [input('default', 'Default - USB Audio Microphone'), USB, ECHO];
    assert.match(mic.describe(devicesNow, 'echo1', { inUse: { deviceId: 'usb1', label: 'USB Audio Microphone' } }).status, /^In use: USB Audio Microphone\. Echo-cancelled microphone \(Kinect\) is recommended/);
    assert.match(mic.describe(devicesNow, 'echo1', { inUse: { deviceId: 'echo1', label: 'Echo-cancelled microphone (Kinect)' } }).status, /^In use: Echo-cancelled microphone \(Kinect\)\.$/);
    assert.equal(mic.describe(devicesNow, '', { inUse: { deviceId: 'usb1', label: 'USB Audio Microphone' } }).status.split('. ')[0], 'In use: USB Audio Microphone (the system default)');
    assert.match(mic.describe(devicesNow, 'echo1', { inUse: null }).status, /^Not listening now\. Next time Nodie listens she uses Echo-cancelled microphone \(Kinect\)\./);
    assert.match(mic.describe([input('default', 'Default - USB Audio Microphone'), USB], 'echo1', { inUse: null }).status, /^The chosen microphone isn't connected, so Nodie will use the system default: USB Audio Microphone\./);
    // Main relays it from the avatar window only, and Settings asks for it.
    const main = fs.readFileSync('main.js', 'utf8');
    assert.match(main, /ipcMain\.on\('microphone-in-use', \(event, value\) => \{\n\s+if \(!trusted\(event\) \|\| event\.sender !== mainWindow\?\.webContents \|\| !isLocalFrame\(event, 'index\.html'\)\) return;/);
    assert.match(main, /handle\('microphone-in-use-get', \(\) => microphoneInUse, true\);/);
    assert.match(fs.readFileSync('settings.js', 'utf8'), /inUse: microphone\.inUse/);
});
