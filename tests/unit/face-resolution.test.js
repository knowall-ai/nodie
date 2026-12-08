const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Selector = require('../../modules/vision-frame-selector');
const Camera = require('../../modules/vision-camera');
const { FaceRecognition, noFaceReason, GATE } = require('../../lib/face-recognition');

const read = file => fs.readFileSync(path.join(__dirname, '../..', file), 'utf8');

test('scene frames stay small; face frames keep the camera\'s own pixels up to 1080p', () => {
    const { fitSize, SCENE_MAX, FACE_MAX } = Camera;
    assert.deepEqual(fitSize(1920, 1080, SCENE_MAX), [768, 432], 'scene description is unchanged for a 1080p camera');
    assert.deepEqual(fitSize(1920, 1080, FACE_MAX), [1920, 1080], 'a Kinect v2 frame reaches face analysis whole');
    assert.deepEqual(fitSize(1280, 720, FACE_MAX), [1280, 720], 'a smaller camera is never enlarged');
    assert.deepEqual(fitSize(3840, 2160, FACE_MAX), [1920, 1080], 'a 4K camera is bounded');
    assert.deepEqual(fitSize(1440, 1080, FACE_MAX), [1440, 1080]);
    assert.equal(fitSize(0, 0, FACE_MAX), null, 'a video not yet sized gives no frame');
});

test('JPEG quality steps down until the frame fits the 512 KB cap', async () => {
    const tried = [], sizes = { .85: 700000, .7: 530000, .55: 400000 };
    const canvas = { toBlob: (done, type, quality) => { tried.push(quality); done({ size: sizes[quality], type }); } };
    assert.equal((await Camera.encodeWithin(canvas, [.85, .7, .55])).size, 400000);
    assert.deepEqual(tried, [.85, .7, .55]);
    assert.equal(await Camera.encodeWithin({ toBlob: done => done({ size: 600000 }) }, [.85, .7]), null, 'nothing fits: no frame');
});

function frame(value = 80) { const data = new Uint8ClampedArray(64 * 48 * 4); for (let i = 0; i < data.length; i += 4) { data[i] = data[i + 1] = data[i + 2] = value; data[i + 3] = 255; } return data; }
/** A 1920x1080-only camera (like a Kinect v2) with canvases that record their size at each draw and encode. */
function rig({ wantsFaces, wantsScene, faceBytes = 300000 } = {}) {
    const constraints = [], draws = [], encodes = [], delivered = [];
    const track = { stop() {}, addEventListener() {} }, stream = { getTracks: () => [track], getVideoTracks: () => [track] };
    const video = { readyState: 2, videoWidth: 1920, videoHeight: 1080, play: async () => {}, pause() {} };
    const canvas = () => { const c = { width: 0, height: 0 }; c.getContext = () => ({ drawImage: (src, x, y, w, h) => draws.push([w, h]), getImageData: () => ({ data: frame() }) }); c.toBlob = (done, type, quality) => { encodes.push([c.width, c.height, quality]); done({ size: c.width === 1920 ? faceBytes : 90000, width: c.width, type }); }; return c; };
    const document = { createElement: kind => kind === 'video' ? video : canvas() };
    const camera = new Camera({ mediaDevices: { getUserMedia: async c => { constraints.push(c); return stream; } }, document, selector: new Selector(), clock: () => 1000, wantsFaces, ...(wantsScene ? { wantsScene } : {}), onFrame: async f => { delivered.push(f); } });
    return { camera, constraints, draws, encodes, delivered };
}

test('the camera asks for native 1080p at 10 fps and sends face analysis the full frame', async t => {
    const r = rig({ wantsFaces: () => true }); t.after(() => r.camera.stop());
    await r.camera.start();
    assert.deepEqual(r.constraints[0].video, { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 10, max: 10 } }, 'ideal, so smaller cameras still open');
    r.camera.requested = true; await r.camera.tick();
    assert.equal(r.delivered.length, 1);
    const [{ image, faceImage }] = r.delivered;
    assert.equal(image.width, 768, 'scene description keeps its small frame');
    assert.equal(faceImage.width, 1920, 'faces get the native resolution');
    assert.deepEqual(r.draws, [[64, 48], [768, 432], [1920, 1080]], 'one selector sample, one scene frame, one face frame per selected frame');
    assert.equal(r.camera.faceCanvas.width, 0, 'the 1080p bitmap is released between frames');
});

test('without face analysis no 1080p frame is drawn; an oversized face frame falls back to the scene frame', async t => {
    const off = rig({ wantsFaces: () => false }); t.after(() => off.camera.stop());
    await off.camera.start(); off.camera.requested = true; await off.camera.tick();
    assert.equal(off.delivered[0].faceImage, off.delivered[0].image);
    assert.ok(!off.draws.some(([w]) => w === 1920), 'no full-resolution draw when nothing analyses faces');
    const big = rig({ wantsFaces: () => true, faceBytes: 600000 }); t.after(() => big.camera.stop());
    await big.camera.start(); big.camera.requested = true; await big.camera.tick();
    assert.deepEqual(big.encodes.filter(([w]) => w === 1920).map(([, , q]) => q), [.85, .7, .55], 'quality steps down before giving up');
    assert.equal(big.delivered[0].faceImage, big.delivered[0].image, 'still analysed, at the scene size');
});

test('recognition only: no scene frame is drawn, encoded or delivered; faces still get 1080p', async t => {
    const r = rig({ wantsFaces: () => true, wantsScene: () => false }); t.after(() => r.camera.stop());
    await r.camera.start(); r.camera.requested = true; await r.camera.tick();
    assert.deepEqual(r.draws, [[64, 48], [1920, 1080]], 'no 768 scene draw');
    assert.ok(r.encodes.every(([w]) => w === 1920), 'only the face frame is encoded');
    assert.equal(r.delivered[0].image, null, 'nothing a scene consumer could send to vision');
    assert.equal(r.delivered[0].faceImage.width, 1920);
    // A face frame too big for the cap still gets analysed, at the scene size, but never as a scene frame.
    const big = rig({ wantsFaces: () => true, wantsScene: () => false, faceBytes: 600000 }); t.after(() => big.camera.stop());
    await big.camera.start(); big.camera.requested = true; await big.camera.tick();
    assert.equal(big.delivered[0].image, null); assert.equal(big.delivered[0].faceImage.width, 768);
    // Neither wanted: nothing beyond the 64x48 change detector.
    const idle = rig({ wantsFaces: () => false, wantsScene: () => false }); t.after(() => idle.camera.stop());
    await idle.camera.start(); idle.camera.requested = true; await idle.camera.tick();
    assert.deepEqual(idle.draws, [[64, 48]]); assert.equal(idle.delivered.length, 0);
});

test('avatar controls: her camera sends the 1080p face frame to faces and a scene picture to vision; only the person\'s also feeds the journal', async () => {
    const vm = require('node:vm');
    const elements = Object.fromEntries(['mic', 'speaker', 'camera'].map(name => [`control-${name}`, { dataset: {}, attrs: {}, handlers: {}, image: {}, addEventListener(type, fn) { this.handlers[type] = fn; }, setAttribute(k, v) { this.attrs[k] = v; }, querySelector(q) { return q === 'video' ? (this.video ||= {}) : this.image; } }]));
    const calls = [], sent = []; let options;
    class FakeCamera { constructor(o) { options = o; this.active = false; } start() { this.active = true; options.onState(); } stop() { this.active = false; options.onState(); } }
    const window = { location: { pathname: '/' }, addEventListener() {}, VisionCamera: FakeCamera, VisionContext: class { setActive(a, r) { this.active = a; this.recognitionOnly = r; } recognitionFrame() { return true; } analyse() { calls.push('scene'); } canAnalyse() { return true; } },
        nodie: { journalFrame: async () => { calls.push('journal'); }, analyseFaces: async image => { sent.push(image.length); return { state: 'ready', faces: [] }; }, cancelFaces: async () => {}, cancelJournal: async () => {} } };
    vm.runInNewContext(read('modules/avatar-controls.js'), { window, document: { getElementById: id => elements[id] }, localStorage: { getItem() {}, setItem() {} }, console });
    const controls = new window.AvatarControls({ state: {}, showNotification: m => calls.push(m), lastUserSpeech: 0, recognition: { faces() {} } });
    const signal = new AbortController().signal, face = new Blob([new Uint8Array(4000)]), scene = new Blob([new Uint8Array(900)]);
    controls.startCamera(true);
    assert.equal(options.wantsScene(), true, 'her camera asks the source for scene frames too');
    assert.equal(options.wantsFaces(), true);
    await options.onFrame({ image: scene, faceImage: face, capturedAt: '', signal }); await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(sent, [4000], 'the full-resolution face frame'); assert.deepEqual(calls, ['scene'], 'a scene picture, but no journal or curiosity');
    controls.cameraSource.stop(); controls.startCamera(false); sent.length = 0; calls.length = 0;
    assert.equal(options.wantsScene(), true, 'the person\'s camera: full vision');
    await options.onFrame({ image: scene, faceImage: face, capturedAt: '', signal }); await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(sent, [4000], 'faces still get the 1080p frame, not the 768 one'); assert.deepEqual(calls.sort(), ['journal', 'scene']);
});

test('face recognition uses the camera\'s face frame; enrolment asks for 1080p and keeps its mirror', () => {
    assert.match(read('modules/avatar-controls.js'), /wantsFaces: \(\) => typeof window\.nodie\?\.analyseFaces === 'function'/);
    assert.match(read('modules/avatar-controls.js'), /\(frame\.faceImage \|\| frame\.image\)\.arrayBuffer\(\)/);
    assert.match(read('modules/enrolment-overlay.js'), /getUserMedia\(\{ audio: false, video: \{ width: \{ ideal: 1920 \}, height: \{ ideal: 1080 \}/);
    assert.match(read('enrolment.css'), /\.enrol-camera \{[^}]*var\(--camera-flip, -1\)/);
});

test('the face service accepts a 1080p frame, and the debug wording uses its gate', () => {
    const py = read('recognition/face_frame.py'), value = name => Number(py.match(new RegExp(`^${name} = ([\\d.]+)`, 'm'))[1]);
    assert.equal(value('MIN_SCORE'), GATE.score);
    assert.equal(value('MIN_FACE_PX'), GATE.minFace);
    assert.equal(value('MIN_SHARPNESS'), GATE.sharpness);
    assert.ok(value('MAX_SIDE') >= 1920);
    assert.match(py, /^MAX_PIXELS = 1920 \* 1080$/m);
    assert.ok(value('WEAK_SCORE') < GATE.score, 'weaker detections are counted, never used');
});

const raw = (extra = {}) => ({ size: [1920, 1080], faces: [], skipped: [], weak: 0, ...extra });
test('the debug line says why a frame had no usable face', () => {
    assert.equal(noFaceReason(raw()), 'no face detected in 1920x1080');
    assert.equal(noFaceReason(raw({ weak: 2 })), 'low detection score (2 below 0.9 in 1920x1080)');
    assert.equal(noFaceReason(raw({ size: [768, 432], skipped: [{ box: [300, 100, 28, 34], reason: 'small' }] })), 'too small (28 px face, needs 64 in 768x432)');
    assert.equal(noFaceReason(raw({ skipped: [{ box: [0, 0, 90, 110], reason: 'blurry', sharpness: 21.4, brightness: 120, contrast: 40 }] })), 'blurry (90 px face, sharpness 21.4 < 40 in 1920x1080)');
    assert.equal(noFaceReason(raw({ skipped: [{ box: [0, 0, 90, 110], reason: 'blurry', sharpness: 12, brightness: 30, contrast: 9 }] })), 'too dark (90 px face, brightness 30 in 1920x1080)');
    // The largest rejected face explains the frame, not a smaller one behind it.
    assert.match(noFaceReason(raw({ weak: 1, skipped: [{ box: [0, 0, 40, 40], reason: 'small' }, { box: [0, 0, 80, 90], reason: 'blurry', sharpness: 30, brightness: 100, contrast: 30 }] })), /^blurry \(80 px/);
    assert.equal(noFaceReason(null), 'no face detected', 'a malformed reply still gives words, never throws');
});

test('a frame with no usable face reports the reason (debug only); a recognised face does not', async () => {
    const store = { load: async () => ({ enabled: true, epoch: 'e' }), observe: async result => ({ state: 'ready', epoch: 'e', faces: result.faces.map(() => ({ name: null, uncertain: false })) }) };
    const replies = [raw({ size: [768, 432], skipped: [{ box: [1, 1, 30, 31], reason: 'small' }] }), raw({ faces: [{}] })];
    const faces = new FaceRecognition({ store, analyse: async () => replies.shift() });
    const image = new Uint8Array(200);
    assert.equal((await faces.analyse(image)).reason, 'too small (30 px face, needs 64 in 768x432)');
    assert.equal((await faces.analyse(image)).reason, undefined);
    assert.match(read('main.js'), /`No usable face: \$\{result\.reason\|\|'no face detected'\}`/);
});

test('the face line is repeat-limited by reason kind, not its numbers, and shows the latest numbers', () => {
    assert.match(read('main.js'), /repeatLimiter\(text=>debug\('Face',text\),\{key:require\('\.\/lib\/face-recognition'\)\.faceLineKind\}\)/);
    assert.match(read('main.js'), /faceDebug\(result\.state==='ready'\?[^\n]*?`No usable face: \$\{result\.reason/);
    const { faceLineKind } = require('../../lib/face-recognition');
    const line = r => `No usable face: ${noFaceReason(r)}`;
    const small = px => line(raw({ skipped: [{ box: [0, 0, px, px + 4], reason: 'small' }] }));
    const blurry = s => line(raw({ skipped: [{ box: [0, 0, 80, 90], reason: 'blurry', sharpness: s, brightness: 100, contrast: 30 }] }));
    const dark = b => line(raw({ skipped: [{ box: [0, 0, 80, 90], reason: 'blurry', sharpness: 9, brightness: b, contrast: 8 }] }));
    const kinds = [line(raw()), line(raw({ size: [768, 432] })), line(raw({ weak: 1 })), line(raw({ weak: 3 })), small(31), small(58), blurry(21), blurry(35), dark(30), dark(41)].map(faceLineKind);
    assert.deepEqual(kinds, ['No usable face: no face detected', 'No usable face: no face detected', 'No usable face: low detection score', 'No usable face: low detection score', 'No usable face: too small', 'No usable face: too small', 'No usable face: blurry', 'No usable face: blurry', 'No usable face: too dark', 'No usable face: too dark']);
    assert.equal(faceLineKind('Possible match: Sam; Unknown person'), 'Possible match: Sam; Unknown person', 'recognition lines are unchanged');

    const { repeatLimiter } = require('../../lib/repeat-limiter');
    let time = 0; const out = [], log = repeatLimiter(text => out.push(text), { now: () => time, key: faceLineKind });
    log(small(57)); time = 1000; log(small(58)); time = 2000; log(small(61)); // drifting pixels: one line
    log(blurry(22)); // a different kind passes at once
    time = 3000; log(small(60)); // back to too small: changed kind, passes
    time = 40000; log(small(62)); // same kind after 30 s: shown again, with the latest numbers
    assert.deepEqual(out, [small(57), blurry(22), small(60), small(62)]);
});
