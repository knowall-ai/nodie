// Camera on when Nodie is on screen (modules/camera-default.js), like the microphone; recognition only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm');
const { CameraDefault } = require('../../modules/camera-default');
const { PresenceState } = require('../../modules/presence-state');
const VisionContext = require('../../modules/vision-context');
const CuriositySession = require('../../modules/curiosity-session');
const schema = require('../../lib/config-schema');

// A camera and the on-screen facts CameraDefault reads.
function rig({ enabled = true, here = true, corner = false } = {}) {
    const cam = { on: false, auto: false, starts: [], stops: 0 };
    const world = { enabled, here, corner, later: [] };
    const target = {
        enabled: () => world.enabled, here: () => world.here, corner: () => world.corner,
        cameraOn: () => cam.on, cameraAuto: () => cam.auto,
        startAuto: () => { cam.on = true; cam.auto = true; cam.starts.push('auto'); },
        stop: () => { cam.on = false; cam.stops++; },
        retryLater: run => world.later.push(run),
    };
    const person = on => { def.userSwitched(on); if (on) { cam.on = true; cam.auto = false; cam.starts.push('person'); } else { cam.on = false; cam.stops++; } };
    const def = new CameraDefault(target);
    return { def, cam, world, person };
}

test('default on when she is on screen, and only then', () => {
    const { def, cam, world } = rig({ here: false });
    assert.equal(def.evaluate(), null, 'no visit yet: nothing opens');
    world.here = true; assert.equal(def.arrive(), 'on');
    assert.deepEqual(cam.starts, ['auto']); assert.equal(cam.auto, true, 'started for recognition only');
    assert.equal(def.arrive(), null, 'a repeat is a no-op'); assert.equal(cam.starts.length, 1);
});

test('off in Sofa\'s corner (stricter than the mic), back on full screen; away is a new visit', () => {
    const { def, cam, world } = rig();
    def.arrive();
    world.corner = true; assert.equal(def.evaluate(), 'off'); assert.equal(cam.on, false);
    world.corner = false; assert.equal(def.evaluate(), 'on'); assert.equal(cam.on, true);
    // Away: PresenceState turns the camera off; the visit ends.
    cam.on = false; world.here = false; def.leave();
    assert.equal(def.evaluate(), null, 'nothing reopens it while away');
    world.here = true; assert.equal(def.arrive(), 'on', 'back on screen: back on');
    // Arriving straight into the corner: stays off.
    cam.on = false; world.here = false; def.leave(); world.here = true; world.corner = true;
    assert.equal(def.arrive(), null); assert.equal(cam.on, false);
});

test('switched off by hand: stays off for the visit (corner and back included), on again next visit', () => {
    const { def, cam, world, person } = rig();
    def.arrive(); person(false);
    for (const corner of [true, false]) { world.corner = corner; assert.equal(def.evaluate(), null); }
    assert.equal(cam.on, false);
    world.here = false; def.leave(); world.here = true;
    assert.equal(def.arrive(), 'on', 'the choice lasts until she next opens');
});

test('switched off while away stays off for the next visit; a camera the person turned on is theirs', () => {
    const { def, cam, world, person } = rig({ here: false });
    def.userSwitched(false); world.here = true;
    assert.equal(def.arrive(), null); assert.equal(cam.on, false);
    person(true); assert.equal(cam.auto, false);
    world.corner = true; assert.equal(def.evaluate(), null, 'the person\'s own camera is not turned off by the corner rule');
    world.enabled = false; assert.equal(def.evaluate(), null, 'nor by the setting');
    assert.equal(cam.on, true);
});

test('setting Off: today\'s behaviour (no default camera); switching it Off turns her camera off', () => {
    const { def, cam, world } = rig({ enabled: false });
    assert.equal(def.arrive(), null); assert.equal(cam.on, false);
    world.enabled = true; assert.equal(def.evaluate(), 'on');
    world.enabled = false; assert.equal(def.evaluate(), 'off'); assert.equal(cam.on, false);
});

test('a camera that cannot be opened is not retried until the next visit', () => {
    const { def, cam, world } = rig();
    def.arrive(); cam.on = false; def.startFailed();
    world.corner = true; def.evaluate(); world.corner = false;
    assert.equal(def.evaluate(), null); assert.equal(cam.starts.length, 1);
    world.here = false; def.leave(); world.here = true; assert.equal(def.arrive(), 'on');
});

test('settings: on by default (configs that never set it migrate), an explicit Off is kept, booleans only', () => {
    assert.equal(schema.normalize({}).CAMERA_ON_SCREEN, true);
    assert.equal(schema.normalize({ cameraOnScreen: false }).CAMERA_ON_SCREEN, false);
    assert.equal(schema.normalize({ CAMERA_ON_SCREEN: 'false' }).CAMERA_ON_SCREEN, false);
    assert.equal(schema.normalize({ cameraOnScreen: true }).CAMERA_ON_SCREEN, true);
    schema.validateSettingsPatch({ CAMERA_ON_SCREEN: false });
    assert.throws(() => schema.validateSettingsPatch({ CAMERA_ON_SCREEN: 'off' }), /Invalid camera setting/);
    const html = fs.readFileSync('settings.html', 'utf8');
    assert.match(html, /id="sec-privacy"[\s\S]*<label for="cameraOnScreen">Camera on when Nodie is on screen<\/label>[\s\S]*<input id="cameraOnScreen" type="checkbox">/);
    assert.match(fs.readFileSync('settings.js', 'utf8'), /el\('cameraOnScreen'\)\.checked = config\.CAMERA_ON_SCREEN;[\s\S]*CAMERA_ON_SCREEN: el\('cameraOnScreen'\)\.checked/);
    assert.match(fs.readFileSync('modules/settings-tv.js', 'utf8'), /cameraOnScreen: 'CAMERA_ON_SCREEN'/);
    assert.match(fs.readFileSync('index.html', 'utf8'), /modules\/presence-state\.js[\s\S]*modules\/camera-default\.js[\s\S]*renderer\.js/);
});

// --- renderer: presence, corner and the person's switches ---------------------------------------
function loadRenderer({ presence = 'here', config = {} } = {}) {
    let push, windowMode;
    const classes = new Set();
    const nodie = { platform: 'electron', onPresence: cb => { push = cb; }, presence: async () => presence, onWindowMode: cb => { windowMode = cb; } };
    const context = { window: { addEventListener() {}, PresenceState, CameraDefault, nodie, CONFIG: config }, document: { readyState: 'loading', addEventListener() {}, getElementById: () => null, body: { classList: { contains: c => classes.has(c), toggle: (c, on) => on ? classes.add(c) : classes.delete(c) } } }, console: { log() {}, debug() {}, info() {}, error() {}, warn() {} }, module: { exports: {} }, setTimeout, clearTimeout };
    vm.runInNewContext(fs.readFileSync('renderer.js', 'utf8'), context);
    const r = context.module.exports;
    const notices = []; r.showNotification = m => notices.push(m); r.setStatus = () => {}; r.refreshNowPlaying = () => {};
    const log = [];
    const source = { active: false, starting: false, start() { this.active = true; log.push(r.controls.cameraAuto ? 'auto' : 'person'); }, stop() { if (this.active) log.push('stop'); this.active = false; } };
    r.controls = { cameraSource: source, cameraAuto: false, update() {}, startCamera(auto) { if (source.active) return; this.cameraAuto = Boolean(auto); source.start(); } };
    // The camera button, as modules/avatar-controls.js wires it.
    const click = () => { if (r.presenceUserToggle('camera')) return; const on = !source.active; r.cameraDefault?.userSwitched(on); if (on) r.controls.startCamera(false); else source.stop(); };
    const corner = on => { context.document.body.classList.toggle('tv-corner', on); windowMode({ tv: true, fullscreen: !on }); };
    return { r, source, log, click, corner, push: v => push(v), notices, context };
}
async function boot(h) {
    h.r.setupCameraDefault(); await h.r.setupPresence();
    if (h.r.presenceKnown && h.r.presence && !h.r.presence.away) h.r.cameraDefault?.arrive();
}

test('renderer: on at start when on screen, off when away, back when here; off in the corner, back full screen', async () => {
    const h = loadRenderer(); await boot(h);
    assert.deepEqual(h.log, ['auto']); assert.equal(h.source.active, true);
    h.push('away'); assert.equal(h.source.active, false, 'away: off');
    h.push('here'); assert.deepEqual(h.log, ['auto', 'stop', 'auto'], 'here: back on, for recognition only');
    h.corner(true); assert.equal(h.source.active, false, 'corner: off');
    h.corner(false); assert.equal(h.source.active, true, 'full screen: on');
    assert.equal(h.r.controls.cameraAuto, true);
});

test('renderer: never on while away or before presence is known', async () => {
    const h = loadRenderer({ presence: 'away' }); await boot(h);
    assert.deepEqual(h.log, []); h.corner(false); assert.deepEqual(h.log, []);
    h.push('here'); assert.deepEqual(h.log, ['auto']);
});

test('renderer: switched off by hand sticks for the visit; next visit on again', async () => {
    const h = loadRenderer(); await boot(h);
    h.click(); assert.equal(h.source.active, false);
    h.corner(true); h.corner(false); assert.equal(h.source.active, false, 'corner and back: still off');
    h.push('away'); h.push('here'); assert.equal(h.source.active, true, 'she next opened: on');
});

test('renderer: a person\'s camera comes back as theirs after away; switched off while away stays off', async () => {
    const h = loadRenderer(); await boot(h);
    h.click(); h.click(); assert.equal(h.r.controls.cameraAuto, false, 'turned on by hand: full vision');
    h.push('away'); h.push('here'); assert.equal(h.source.active, true); assert.equal(h.r.controls.cameraAuto, false);
    h.push('away'); h.click(); assert.match(h.notices.at(-1), /Camera stays off while Nod.ie is off screen\.$/);
    h.push('here'); assert.equal(h.source.active, false, 'the choice made while away is kept');
});

test('renderer: setting Off keeps today\'s behaviour; changing only it leaves the microphone alone', async () => {
    const h = loadRenderer({ config: { CAMERA_ON_SCREEN: false } }); await boot(h);
    assert.equal(h.source.active, false);
    const src = fs.readFileSync('renderer.js', 'utf8');
    assert.match(src, /this\.cameraDefault\?\.evaluate\(\);\s*if \(previous && Object\.keys\(\{ \.\.\.previous, \.\.\.config \}\)\.every\(key => key === 'CAMERA_ON_SCREEN' \|\| previous\[key\] === config\[key\]\)\) return;\s*\/\/ A look-only change/);
    h.context.window.CONFIG = { CAMERA_ON_SCREEN: true }; h.r.cameraDefault.evaluate(); assert.equal(h.source.active, true);
    h.context.window.CONFIG = { CAMERA_ON_SCREEN: false }; h.r.cameraDefault.evaluate(); assert.equal(h.source.active, false);
});

test('renderer: local voice mode (no conversation model to see for) does not turn the camera on', async () => {
    const h = loadRenderer(); h.r.localVoice = {}; await boot(h);
    assert.equal(h.source.active, false);
});

// --- recognition only: never a scene snapshot, so tools are never paused ------------------------
const jpeg = new Uint8Array([255, 216, 1, 255, 217]);
function vision() {
    let now = 1e6; const sent = [];
    const renderer = { state: { isConnected: true, wsHandler: { send: x => sent.push(x) } }, unmuteBasePrompt: 'You are Nodie.', showNotification() {} };
    const context = new VisionContext(renderer, {}, { now: () => now });
    return { context, renderer, sent, advance: n => { now += n; }, frame: () => ({ image: new Blob([jpeg]), capturedAt: new Date(now).toISOString(), signal: new AbortController().signal }) };
}

test('recognition only: the backend is told camera on, never a snapshot, and no image is supplied', async () => {
    const h = vision(); h.context.setActive(true, true);
    let requests = 0; h.renderer.controls = { updateCamera() {}, cameraSource: { requestFrame: () => requests++ } };
    assert.equal(await h.context.analyse(h.frame()), undefined);
    h.context.voiceEvent({ type: 'conversation.item.input_audio_transcription.delta' });
    assert.equal(requests, 0, 'speech does not ask for a scene frame');
    for (const { session } of h.sent) { assert.notEqual(session.scene_data.status, 'snapshot'); assert.equal(session.scene_data.imageJpeg, undefined); }
    const last = h.sent.at(-1).session;
    assert.equal(last.scene_data.status, 'camera-on-awaiting-analysis');
    assert.equal(last.instructions.text.includes(VisionContext.RECOGNITION_ONLY_MESSAGE), true);
    assert.doesNotMatch(last.instructions.text, /memory tools are disabled/);
    // Frames for face recognition, spaced like scene frames.
    assert.equal(h.context.recognitionFrame(), true); assert.equal(h.context.recognitionFrame(), false);
    h.advance(2001); assert.equal(h.context.recognitionFrame(), true);
    // Turned on by the person (full vision): snapshots as before.
    h.context.setActive(true, false); assert.equal(h.context.recognitionFrame(), false);
    await h.context.analyse(h.frame()); assert.equal(h.sent.at(-1).session.scene_data.status, 'snapshot');
    // Back to recognition only: the image is dropped at once.
    h.context.setActive(true, true); assert.equal(h.sent.at(-1).session.scene_data.status, 'camera-on-awaiting-analysis'); assert.equal(h.context.scene, null);
});

test('recognition only: curiosity holds back', () => {
    const session = Object.create(CuriositySession.prototype);
    session.renderer = { mayCapture: () => true, state: { isConnected: true }, visionContext: { active: true, recognitionOnly: true } };
    assert.equal(session.reason(), 'camera or conversation unavailable');
});

test('avatar controls: her camera sends scene pictures as the person\'s does; only the person\'s also feeds the log and curiosity', async () => {
    const elements = Object.fromEntries(['mic', 'speaker', 'camera'].map(name => [`control-${name}`, { dataset: {}, attrs: {}, handlers: {}, image: {}, addEventListener(type, fn) { this.handlers[type] = fn; }, setAttribute(k, v) { this.attrs[k] = v; }, querySelector(q) { return q === 'video' ? (this.video ||= {}) : this.image; } }]));
    const calls = []; let options;
    class FakeCamera { constructor(o) { options = o; this.active = false; } start() { this.active = true; options.onState(); } stop() { this.active = false; options.onState(); } }
    const window = { location: { pathname: '/' }, addEventListener() {}, VisionCamera: FakeCamera, VisionContext: class { constructor() { this.active = false; } setActive(a, r) { this.active = a; this.recognitionOnly = r; calls.push(`setActive:${a}:${r}`); } recognitionFrame() { return true; } analyse() { calls.push('scene'); } canAnalyse() { return true; } },
        nodie: { journalFrame: async () => { calls.push('journal'); }, analyseFaces: async () => { calls.push('faces'); return { state: 'ready', faces: [] }; }, cancelFaces: async () => {}, cancelJournal: async () => {} } };
    vm.runInNewContext(fs.readFileSync('modules/avatar-controls.js', 'utf8'), { window, document: { getElementById: id => elements[id] }, localStorage: { getItem() {}, setItem() {} }, console });
    const renderer = { state: {}, showNotification: m => calls.push(m), lastUserSpeech: 0, recognition: { faces() {} } };
    const controls = new window.AvatarControls(renderer);
    const frame = () => ({ image: new Blob([jpeg]), capturedAt: new Date().toISOString(), signal: new AbortController().signal });
    controls.startCamera(true);
    assert.equal(calls.at(-1), 'setActive:true:undefined', 'the camera is on, with no recognition-only flag');
    assert.equal(elements['control-camera'].dataset.on, 'true'); assert.equal(elements['control-camera'].dataset.mode, 'faces');
    assert.equal(elements['control-camera'].title, 'Camera on — awaiting a camera image');
    calls.length = 0; await options.onFrame(frame()); await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(calls.sort(), ['faces', 'scene']);
    controls.cameraSource.stop(); controls.startCamera(false);
    assert.equal(elements['control-camera'].dataset.mode, 'vision');
    calls.length = 0; await options.onFrame(frame()); await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(calls.sort(), ['faces', 'journal', 'scene']);
    // Her camera failing to open: no error popup, and the default is told not to retry.
    let failed = 0; renderer.cameraDefault = { startFailed: () => failed++ };
    controls.cameraSource.stop(); controls.cameraAuto = true; calls.length = 0;
    const warn = console.warn; console.warn = () => {}; try { options.onError('Camera could not be opened.'); } finally { console.warn = warn; }
    assert.equal(failed, 1); assert.deepEqual(calls, []);
});

test('a default camera whose stream ended is reopened while she is on screen, a few times a visit', () => {
    const { def, cam, world } = rig();
    def.arrive(); assert.equal(cam.on, true);
    const runLater = () => { while (world.later.length) world.later.shift()(); };
    // The device resets: the stream ends, and the camera goes off under her.
    cam.on = false; def.streamLost(); assert.equal(world.later.length, 1, 'retry scheduled');
    runLater(); assert.equal(cam.on, true, 'reopened');
    for (let i = 0; i < 5; i++) { cam.on = false; def.streamLost(); runLater(); }
    assert.equal(cam.starts.filter(s => s === 'auto').length, 1 + CameraDefault.MAX_REOPENS, 'capped per visit');
    // Once she has left, nothing reopens it.
    def.leave(); cam.on = false; def.streamLost(); assert.equal(world.later.length, 0);
    // A new visit starts the count again.
    world.here = true; def.arrive(); cam.on = false; def.streamLost(); assert.equal(world.later.length, 1);
});

test('a reopen waiting for its stream is cancelled when the person takes the camera', () => {
    const { def, cam, world, person } = rig();
    def.arrive();
    cam.on = false; def.streamLost(); assert.equal(world.later.length, 1);
    person(true);              // the person turns the camera on during the wait
    cam.on = false;            // and its stream ends again
    world.later.shift()();     // the old retry fires: it must do nothing
    assert.deepEqual(cam.starts.slice(-1), ['person'], 'the person\'s camera is not taken over as the default');
});

test('the camera button has no extra live dot: the live preview itself shows the camera is on', () => {
    const css = fs.readFileSync('renderer.css', 'utf8');
    assert.doesNotMatch(css, /#control-camera\[data-on="true"\]::(before|after)/);
});
