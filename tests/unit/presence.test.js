const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { parsePresence, PresenceGate } = require('../../lib/presence');
const { launch } = require('../../lib/announcements');
const { PresenceState } = require('../../modules/presence-state');

test('parses --presence=away|here and --presence <value>, once only', () => {
    assert.equal(parsePresence(['nodie', '--presence=away']), 'away');
    assert.equal(parsePresence(['nodie', '--presence', 'here']), 'here');
    assert.equal(parsePresence(['nodie', '--tv']), null);
    assert.equal(parsePresence([], { presence: 'away' }), 'away');
    assert.throws(() => parsePresence(['--presence=gone']), /away or here/);
    assert.throws(() => parsePresence(['--presence']), /away or here/);
    assert.throws(() => parsePresence(['--presence=away', '--presence=here']), /once/);
});

test('a --presence launch hands over to the running Nod.ie and never starts her', () => {
    const handed = [];
    launch({ requestSingleInstanceLock: data => { handed.push(data); return false; }, quit: () => handed.push('quit') },
        ['nodie', '--presence=away'], () => assert.fail('started Nod.ie'));
    assert.deepEqual(handed, [{ presence: 'away' }, 'quit']);
    let code, released = false;
    launch({ requestSingleInstanceLock: () => true, releaseSingleInstanceLock: () => { released = true; }, exit: c => { code = c; } },
        ['nodie', '--presence=here'], () => assert.fail('started Nod.ie (and her microphone) just to report presence'));
    assert.equal(code, 0); assert.equal(released, true);
    launch({ exit: c => { code = c; }, requestSingleInstanceLock: () => assert.fail('invalid value forwarded') }, ['--presence=nope'], () => assert.fail(), () => {});
    assert.equal(code, 2);
});

function device() {
    const s = { mic: true, camera: true, calls: [] };
    return { s, target: {
        micOn: () => s.mic, micOff: () => { s.mic = false; s.calls.push('micOff'); }, micRestore: () => { s.mic = true; s.calls.push('micRestore'); },
        cameraOn: () => s.camera, cameraOff: () => { s.camera = false; s.calls.push('cameraOff'); }, cameraRestore: () => { s.camera = true; s.calls.push('cameraRestore'); },
    } };
}

test('away turns mic and camera off; here restores exactly what was on', () => {
    const { s, target } = device(); const p = new PresenceState(target);
    assert.equal(p.setAway(), true); assert.deepEqual([s.mic, s.camera], [false, false]);
    assert.equal(p.setAway(), false, 'repeat away ignored (does not forget what was on)');
    assert.equal(p.setHere(), true); assert.deepEqual([s.mic, s.camera], [true, true]);
    assert.equal(p.setHere(), false);
    assert.deepEqual(s.calls, ['micOff', 'cameraOff', 'micRestore', 'cameraRestore']);
});

test('what was off stays off; a user switch while away changes what here turns on, not the device', () => {
    const { s, target } = device(); s.camera = false; const p = new PresenceState(target);
    p.setAway(); p.setHere();
    assert.equal(s.camera, false, 'camera that was off is not switched on by here');
    s.calls.length = 0;
    p.setAway();
    assert.equal(p.userToggle('mic'), false, 'mic was on: the switch means "leave it off"');
    assert.equal(p.userToggle('camera'), true, 'camera was off: the switch means "turn it on when back"');
    assert.deepEqual(s.calls, ['micOff'], 'nothing reopened while away');
    p.setHere();
    assert.deepEqual([s.mic, s.camera], [false, true]);
    assert.equal(p.userToggle('mic'), null, 'not away: the caller switches the device itself');
    const d = device(); const q = new PresenceState(d.target);
    q.setAway(); d.s.mic = true; q.setHere();
    assert.equal(d.s.calls.filter(c => c === 'micRestore').length, 0, 'mic already on again: not restarted');
});

test('the gate: while away nothing may capture; a due automatic start waits for here', () => {
    const blocked = [];
    const { s, target } = device(); s.mic = false; target.blocked = (kind, source) => blocked.push(`${kind}:${source}`);
    const p = new PresenceState(target);
    assert.equal(p.mayCapture('mic', 'curiosity'), true);
    p.setAway();
    for (const source of ['curiosity', 'say', 'enrolment', 'voice-service']) assert.equal(p.mayCapture('mic', source), false);
    assert.equal(p.mayCapture('camera', 'curiosity'), false);
    assert.equal(blocked.length, 5);
    p.remember('mic');
    p.setHere();
    assert.equal(s.mic, true, 'the start that was due while away happens on here');
    assert.equal(p.mayCapture('mic', 'curiosity'), true);
});

test('main process holds presence; its gate refuses capture while away', () => {
    const blocked = []; const gate = new PresenceGate({ onBlocked: source => blocked.push(source), visible: true });
    assert.equal(gate.value, 'here'); assert.equal(gate.mayCapture('voice-service'), true);
    assert.equal(gate.set('away'), true); assert.equal(gate.set('away'), false);
    assert.equal(gate.mayCapture('voice-service'), false); assert.equal(gate.mayCapture('permission'), false);
    assert.deepEqual(blocked, ['voice-service', 'permission']);
    assert.throws(() => gate.set('gone'), /away or here/); assert.equal(gate.value, 'away');
    gate.set('here'); assert.equal(gate.mayCapture('enrolment'), true);
    // main.js: the replay channel and the permission backstops use the gate.
    const main = fs.readFileSync('main.js', 'utf8');
    assert.match(main, /handle\('presence-get', \(\) => presenceGate\.value\)/);
    assert.match(main, /permission === 'media' && presenceGate\.mayCapture\('permission'\)/);
    assert.match(main, /setPermissionCheckHandler\([^\n]*&& !presenceGate\.away\);/, 'permission checks are refused while away too');
});

test('two reasons: here only when the launcher says here and her window is visible; a fresh gate is away (fail closed)', () => {
    const changes = []; const gate = new PresenceGate({ onChange: (value, reason) => changes.push(`${value}:${reason}`) });
    assert.equal(gate.value, 'away', 'no window seen yet');
    assert.equal(gate.held, true);
    assert.equal(gate.setWindow(true), true); assert.equal(gate.value, 'here');
    assert.equal(gate.setWindow(true), false, 'repeats are no-ops');
    gate.set('away'); gate.setWindow(false); gate.set('here');
    assert.equal(gate.value, 'away', 'launcher here behind a hidden window stays away');
    gate.setWindow(true);
    assert.deepEqual(changes, ['here:window', 'away:launcher', 'here:window'], 'told once per effective change, with the reason');
});

test('main drops audio and frames from the page while away, logging once per source per away', async () => {
    const dropped = []; const gate = new PresenceGate({ visible: true, onDropped: source => dropped.push(source) });
    let ran = 0;
    const handler = gate.guard('voice-turn', { failure: { code: 'off-screen' } }, async audio => { ran++; return { transcript: String(audio.length) }; });
    assert.deepEqual(await handler([1, 2]), { transcript: '2' });
    gate.setWindow(false);
    for (let i = 0; i < 3; i++) assert.deepEqual(await handler([1, 2]), { failure: { code: 'off-screen' } });
    assert.equal(ran, 1, 'nothing is processed while away');
    assert.equal(gate.guard('journal-frame', null, () => assert.fail('frame processed'))('jpeg'), null);
    assert.deepEqual(dropped, ['voice-turn', 'journal-frame'], 'logged once per source, code only');
    gate.setWindow(true); gate.set('away');
    await handler([1]);
    assert.deepEqual(dropped, ['voice-turn', 'journal-frame', 'voice-turn'], 'a new away period logs again');
    // main.js wires every capture-derived handler through the guard.
    const main = fs.readFileSync('main.js', 'utf8');
    for (const channel of ['face-analyse', 'journal-frame', 'vision-analyse', 'voice-turn', 'speaker-analyse', 'enrol-face-frame', 'enrol-voice-clip'])
        assert.match(main, new RegExp(`handle(?:Avatar)?\\('${channel}',\\s*presenceGate\\.guard\\('${channel}'`), channel);
});

test('followWindow: hide, minimise and destroy are away; show, restore and focus re-evaluate', () => {
    const { EventEmitter } = require('node:events');
    const { followWindow } = require('../../lib/presence');
    const win = Object.assign(new EventEmitter(), { visible: false, minimized: false, destroyed: false, isVisible() { return this.visible; }, isMinimized() { return this.minimized; }, isDestroyed() { return this.destroyed; } });
    const gate = new PresenceGate();
    const sync = followWindow(gate, win);
    assert.equal(gate.value, 'away', 'a window not yet shown is away');
    win.visible = true; win.emit('ready-to-show'); assert.equal(gate.value, 'here');
    win.emit('minimize'); assert.equal(gate.value, 'away', 'minimise is away even if the window manager still reports it visible');
    win.emit('focus'); assert.equal(gate.value, 'here');
    win.visible = false; win.emit('hide'); assert.equal(gate.value, 'away');
    win.visible = true; win.minimized = true; win.emit('show'); assert.equal(gate.value, 'away', 'shown but minimised is still away');
    win.minimized = false; win.emit('restore'); assert.equal(gate.value, 'here');
    win.destroyed = true; win.emit('closed'); assert.equal(gate.value, 'away');
    assert.equal(sync(), false, 'sync on a destroyed window stays away without throwing');
});

// --- renderer: replay on load, startup race, user switches -------------------------------------
function loadRenderer(nodie) {
    const notices = [];
    const context = { window: { addEventListener() {}, PresenceState, nodie }, document: { readyState: 'loading', addEventListener() {}, getElementById: () => null }, console: { log() {}, debug() {}, info() {}, error() {} }, module: { exports: {} }, setTimeout, clearTimeout };
    vm.runInNewContext(fs.readFileSync('renderer.js', 'utf8'), context);
    const r = context.module.exports;
    r.showNotification = message => notices.push(message);
    r.setStatus = () => {};
    return { r, notices };
}

test('a reload while away comes back with the microphone off (presence replayed from main)', async () => {
    let push;
    const { r } = loadRenderer({ onPresence: cb => { push = cb; }, presence: async () => 'away' });
    r.state.isMuted = false; // desktop default: would start listening once connected
    await r.setupPresence();
    assert.equal(r.presence.away, true); assert.equal(r.state.isMuted, true);
    let opened = 0; r.startMicrophone = () => { opened++; };
    r.state.isConnected = true; r.checkIfFullyLoaded();
    assert.equal(opened, 0, 'connecting while away must not open the microphone');
    push('here');
    assert.equal(r.state.isMuted, false); assert.equal(opened, 1, 'here turns the microphone back on');
});

test('a push that arrives while asking main wins over the older answer', async () => {
    let push, answer;
    const { r } = loadRenderer({ onPresence: cb => { push = cb; }, presence: () => new Promise(resolve => { answer = resolve; }) });
    r.state.isMuted = false;
    const setup = r.setupPresence();
    push('away'); answer('here'); await setup;
    assert.equal(r.presence.away, true, 'stale "here" answer ignored');
    const second = loadRenderer({ onPresence: cb => { push = cb; }, presence: () => new Promise(resolve => { answer = resolve; }) });
    const s2 = second.r.setupPresence(); push('here'); answer('away'); await s2;
    assert.equal(second.r.presence.away, false, 'stale "away" answer ignored');
});

test('while away, the mic button and mute shortcut change only what here restores', async () => {
    let push;
    const { r, notices } = loadRenderer({ onPresence: cb => { push = cb; }, presence: async () => 'here' });
    r.state.isMuted = false; await r.setupPresence();
    let opened = 0; r.startMicrophone = () => { opened++; };
    push('away');
    r.toggleMute(); assert.equal(r.state.isMuted, true); assert.equal(opened, 0);
    assert.match(notices.at(-1), /stays off while Nod.ie is off screen\.$/);
    r.toggleMute(); assert.equal(opened, 0); assert.match(notices.at(-1), /turns on when she is back/);
    push('here'); assert.equal(opened, 1);
    assert.equal(r.mayCapture('mic', 'curiosity'), true);
    push('away'); assert.equal(r.mayCapture('mic', 'curiosity'), false);
});

test('renderer fails closed: no capture before main answers, when presence-get fails or answers nonsense, or when presence is missing', async () => {
    // Before the answer: nothing may capture.
    let answer;
    const pending = loadRenderer({ onPresence() {}, presence: () => new Promise(resolve => { answer = resolve; }) });
    const setup = pending.r.setupPresence();
    assert.equal(pending.r.mayCapture('mic', 'unmute'), false, 'unknown presence is not here');
    answer('here'); await setup;
    assert.equal(pending.r.mayCapture('mic', 'unmute'), true);
    // presence-get fails, or answers something other than here/away: away until main pushes here.
    for (const presence of [async () => { throw Error('no handler'); }, async () => undefined, async () => 'maybe']) {
        let push;
        const { r } = loadRenderer({ onPresence: cb => { push = cb; }, presence });
        r.state.isMuted = false;
        await r.setupPresence();
        assert.equal(r.presence.away, true); assert.equal(r.mayCapture('mic', 'unmute'), false);
        let opened = 0; r.startMicrophone = () => { opened++; };
        r.state.isConnected = true; r.checkIfFullyLoaded();
        assert.equal(opened, 0, 'the microphone stays off');
        push('here');
        assert.equal(opened, 1, 'here from main turns it on');
        push('nonsense');
        assert.equal(r.mayCapture('mic', 'unmute'), false, 'an unknown pushed value is away');
    }
    // The app (window.nodie present) without the presence bridge: never captures.
    const missing = loadRenderer({ platform: 'electron' });
    await missing.r.setupPresence();
    assert.equal(missing.r.presence, undefined);
    assert.equal(missing.r.mayCapture('mic', 'unmute'), false);
    assert.equal(missing.r.mayCapture('camera', 'camera'), false);
});

test('renderer: a plain browser tab (web mode, no main process) is not gated by presence', () => {
    const { r } = loadRenderer(undefined);
    assert.equal(r.mayCapture('mic', 'unmute'), true);
});

// --- local voice: the startup race ---------------------------------------------------------------
function localVoice(renderer) {
    let mics = 0;
    const context = { window: { nodie: { voiceHealth: async () => ({ ready: true, unavailable: [] }), voiceCancel: async () => {} } }, navigator: { mediaDevices: { getUserMedia: async () => { mics++; return { getTracks: () => [] }; } } }, document: { getElementById: () => null }, setTimeout, clearTimeout, setInterval, clearInterval, performance };
    vm.runInNewContext(fs.readFileSync('modules/local-voice-session.js', 'utf8'), context);
    return { voice: new context.window.LocalVoiceSession(renderer), mics: () => mics };
}

test('local voice: away arriving before the microphone has started keeps it off, and here starts it', async () => {
    const renderer = { state: { isMuted: false }, setStatus() {}, updateWSStatus() {} };
    const { voice, mics } = localVoice(renderer);
    renderer.localVoice = voice;
    renderer.presence = new PresenceState({
        micOn: () => voice.listeningEnabled || voice.state !== 'idle', micOff: () => voice.cancel(), micRestore: () => { restored++; },
        cameraOn: () => false, cameraOff() {}, cameraRestore() {},
    });
    renderer.mayCapture = (kind, source) => renderer.presence.mayCapture(kind, source);
    let restored = 0;
    const starting = voice.initialize(); // start-up decides to listen...
    renderer.presence.setAway();           // ...but away lands before the health check returns
    await starting;
    assert.equal(mics(), 0, 'the microphone was opened while away');
    assert.equal(voice.listeningEnabled, false);
    await voice.toggle(); assert.equal(mics(), 0, 'a resume or retry while away is refused too');
    renderer.presence.setHere();
    assert.equal(restored, 1, 'here turns on the listening start-up wanted');
});

test('camera: the gate stops a start while away', async () => {
    const Camera = require('../../modules/vision-camera');
    let asked = 0; globalThis.window ||= {};
    const camera = new Camera({ onFrame: async () => {}, mayStart: () => false, selector: {}, mediaDevices: { getUserMedia: () => { asked++; return new Promise(() => {}); } }, document: {} });
    await camera.start();
    assert.equal(asked, 0); assert.equal(camera.starting, false); assert.equal(camera.active, false);
});

test('curiosity holds back while away', () => {
    const Session = require('../../modules/curiosity-session');
    const session = Object.create(Session.prototype);
    session.renderer = { mayCapture: () => false, state: { isConnected: true } };
    assert.equal(session.reason(), 'off screen');
});

test('--say while away waits for here, then speaks but never opens the microphone', async () => {
    const players = []; let mics = 0, asks = 0;
    const context = { window: { CONFIG: {}, nodie: { announcementPending: async () => { asks++; return true; }, takeAnnouncement: async () => ({ audio: new Uint8Array(44), deadline: Date.now() + 10000 }) } }, navigator: { mediaDevices: { getUserMedia: () => { mics++; throw Error('microphone opened'); } } }, Audio: class { constructor() { players.push(this); } play() { return Promise.resolve(); } pause() {} removeAttribute() {} load() {} }, Blob, Date, URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} }, setTimeout, clearTimeout, setInterval, clearInterval, Promise };
    vm.runInNewContext(fs.readFileSync('modules/announcement-player.js', 'utf8'), context);
    const presence = new PresenceState({ micOn: () => false, micOff() {}, micRestore() {}, cameraOn: () => false, cameraOff() {}, cameraRestore() {} });
    presence.setAway();
    const renderer = { state: { isLoading: false, speakerMuted: false }, presence, mayCapture: (k, s) => presence.mayCapture(k, s), showNotification() {} };
    const player = new context.window.AnnouncementPlayer(renderer);
    await player.tick();
    assert.equal(players.length, 0); assert.equal(asks, 0, 'idle while away');
    presence.setHere();
    const pending = player.tick(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(players.length, 1); players[0].onended(); await pending;
    assert.equal(mics, 0);
});
