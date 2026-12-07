const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const flow = require('../../modules/enrolment-flow');
const { EnrolmentOverlay } = require('../../modules/enrolment-overlay');
const { normalize } = require('../../lib/config-schema');

const read = file => fs.readFileSync(path.join(__dirname, '../..', file), 'utf8');
/** The CSS rules (selector { body }) whose selector or body matches `pattern`. */
const rules = (css, pattern) => (css.replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{}]+\{[^{}]*\}/g) || []).filter(rule => pattern.test(rule)).map(rule => rule.trim());

/** A canvas that records every transform and draw made on it. */
function recordingCanvas() {
    const ops = [];
    const context = new Proxy({}, { get: (_, name) => (...args) => { ops.push([name, ...args]); } });
    return { ops, canvas: { width: 0, height: 0, getContext: () => context, toBlob: callback => callback(new Blob([new Uint8Array(2048)], { type: 'image/jpeg' })) } };
}

test('the frame sent for face analysis is the camera picture as it comes, never the mirrored preview', async () => {
    const { ops, canvas } = recordingCanvas(), sent = [];
    // The <video> is flipped on screen by CSS; that must make no difference to what is analysed.
    const video = { readyState: 4, videoWidth: 1280, videoHeight: 720, style: { transform: 'scaleX(-1)' } };
    const g = Object.assign(Object.create(EnrolmentOverlay.prototype), {
        generation: 1, state: { step: 'face' }, video, canvas, session: { token: 't' },
        api: { enrolFaceFrame: async (token, bytes) => { sent.push(bytes); return { state: 'busy' }; } },
        faceReply() {}
    });
    await g.frame();
    assert.equal(sent.length, 1, 'one frame was sent');
    assert.deepEqual(ops.map(([name]) => name), ['setTransform', 'drawImage'], 'no scale, translate or transform besides the identity reset');
    assert.deepEqual(ops[0], ['setTransform', 1, 0, 0, 1, 0, 0], 'identity: not flipped');
    assert.deepEqual(ops[1], ['drawImage', video, 0, 0, 1280, 720], 'the whole picture, unflipped (a flip would draw at -width or with a negative width)');
});

test('only the live <video> previews are mirrored, in CSS; nothing that is captured is flipped', () => {
    const enrolCss = read('enrolment.css'), rendererCss = read('renderer.css');
    // The enrolment camera (both layouts) and the camera button's preview flip by --camera-flip, default -1.
    const flipped = [...rules(enrolCss, /var\(--camera-flip|scale\(-|scaleX\(-/), ...rules(rendererCss, /var\(--camera-flip|scale\(-|scaleX\(-/)];
    assert.equal(flipped.length, 3, flipped.join('\n'));
    for (const rule of flipped) {
        assert.match(rule, /^[^{]*(\.enrol-camera|\.camera-preview)\s*\{/, `only video previews flip: ${rule}`);
        assert.doesNotMatch(rule.split('{')[0], /canvas|outline|cue/, rule);
        assert.match(rule, /var\(--camera-flip, -1\)/, `mirrored by default: ${rule}`);
    }
    // A camera that already sends a mirror image is shown as it comes (flip 1), in both style sheets' terms.
    assert.ok(rules(enrolCss, /body\.camera-source-mirrored\s*\{\s*--camera-flip:\s*1;/).length === 1);
    assert.ok(rules(rendererCss, /body\.camera-source-mirrored\s*\{\s*--camera-flip:\s*1;/).length === 1);
    // The outline and the direction cue sit over the video in screen terms: never flipped.
    for (const rule of rules(enrolCss, /enrol-cue|enrol-outline/)) assert.doesNotMatch(rule, /scale\(-|scaleX\(-|--camera-flip/, rule);
    // Capture paths draw from the video with no flip of their own.
    for (const file of ['modules/enrolment-overlay.js', 'modules/vision-camera.js']) {
        const source = read(file);
        assert.doesNotMatch(source, /\.scale\(\s*-|setTransform\(\s*-|translate\([^)]*width/, `${file} flips a captured frame`);
    }
    assert.match(read('modules/vision-camera.js'), /drawImage\(this\.video, 0, 0, 64, 48\)/);
});

test('CAMERA_MIRRORED: off unless set; it reaches the previews (body class) and the pose check (main)', () => {
    assert.equal(normalize({}).CAMERA_MIRRORED, false);
    assert.equal(normalize({ CAMERA_MIRRORED: 'false' }).CAMERA_MIRRORED, false);
    assert.equal(normalize({ CAMERA_MIRRORED: 'true' }).CAMERA_MIRRORED, true);
    assert.equal(normalize({ CAMERA_MIRRORED: true }).CAMERA_MIRRORED, true);
    assert.match(read('renderer.js'), /document\.body\?\.classList\.toggle\('camera-source-mirrored', config\?\.CAMERA_MIRRORED === true\)/);
    assert.match(read('main.js'), /cameraMirrored: \(\) => config\(\)\.CAMERA_MIRRORED/);
    assert.match(read('lib/enrolment.js'), /assessFace\(result, s\.face, this\.now\(\), \{ mirrored: this\.cameraMirrored\(\) === true \}\)/);
    assert.match(read('.env.example'), /^CAMERA_MIRRORED=false$/m);
});

test('the direction cue sits on the side of the screen the person turns to, and never flips its words', () => {
    const at = side => [...EnrolmentOverlay.CUE.matchAll(new RegExp(`enrol-cue-${side}"[\\s\\S]*?</g>`, 'g'))][0][0];
    const x = (group, cls) => Number(group.match(new RegExp(`class="${cls}" cx="([0-9.]+)"`))[1]);
    // The outline's frame is 1600 wide with the face in the middle (x 800).
    assert.ok(x(at('left'), 'enrol-cue-track') < 800, 'your left: target on the left of the screen');
    assert.ok(x(at('right'), 'enrol-cue-track') > 800, 'your right: target on the right of the screen');
    // Each arrow's tip is the end nearest its target.
    const tip = group => { const [, , , tipX] = group.match(/class="enrol-cue-arrow" d="M([0-9.]+) 335H([0-9.]+)M([0-9.]+) [0-9.]+L([0-9.]+) 335/).map(Number); return tipX; };
    assert.ok(tip(at('left')) < 800 && tip(at('left')) > x(at('left'), 'enrol-cue-track'), 'left arrow points left, towards its target');
    assert.ok(tip(at('right')) > 800 && tip(at('right')) < x(at('right'), 'enrol-cue-track'), 'right arrow points right, towards its target');
    assert.doesNotMatch(EnrolmentOverlay.CUE, /scale\(-|matrix\(-/, 'nothing in the cue is mirrored');
});

/** A small element stand-in: dataset, style properties, text and children for querySelectorAll. */
function node(children = []) {
    const props = {};
    return { dataset: {}, textContent: '', children, isConnected: true, classList: { toggle() {} }, style: { setProperty: (k, v) => { props[k] = v; }, get: k => props[k] }, querySelectorAll: () => children };
}

test('live feedback: the cue follows the pose and reach, and "Got it" stays up before the next pose', () => {
    const label = node(), cue = node([label]), guidance = node(), count = node(), disc = node();
    const g = Object.assign(Object.create(EnrolmentOverlay.prototype), {
        flow, state: { step: 'face' }, cue, guidance, count, disc, lastCaptured: 0, holdUntil: 0,
        root: { querySelector: () => null, querySelectorAll: () => [] }, touch() {}
    });
    const reply = extra => ({ state: 'ready', usable: true, captured: 1, target: 4, done: false, ...extra });
    // A sample was just taken (0 → 1): "Got it", and the next pose's cue waits.
    g.faceReply(reply({ code: 'captured', pose: 'left', reach: 1 }));
    assert.equal(guidance.textContent, 'Got it');
    assert.equal(cue.dataset.active, 'false');
    // Still within the hold: the words stay.
    g.faceReply(reply({ code: 'turn', pose: 'left', reach: .3 }));
    assert.equal(guidance.textContent, 'Got it');
    // After the hold: the pose, the arrow on the left, and the target filling as the head turns.
    g.holdUntil = 0;
    g.faceReply(reply({ code: 'turn', pose: 'left', reach: .4 }));
    assert.equal(guidance.textContent, 'Turn your head slowly to your left');
    assert.equal(cue.dataset.arrow, 'left'); assert.equal(cue.dataset.active, 'true');
    assert.equal(cue.style.get('--reach'), '0.40'); assert.equal(label.textContent, 'Your left');
    g.faceReply(reply({ code: 'wrong-way', pose: 'left', reach: 0 }));
    assert.equal(cue.dataset.wrong, 'true');
    assert.equal(guidance.textContent, 'That’s your right. Turn the other way, to your left');
    g.faceReply(reply({ code: 'turn', pose: 'right', reach: .9 }));
    assert.equal(cue.dataset.arrow, 'right'); assert.equal(label.textContent, 'Your right');
    // No usable face: the cue hides while the face itself is sorted out.
    g.faceReply(reply({ code: 'closer', usable: false, pose: 'right', reach: null }));
    assert.equal(cue.dataset.active, 'false'); assert.equal(cue.style.get('--reach'), '0.00');
    assert.ok(EnrolmentOverlay.GOT_IT_MS >= 800 && EnrolmentOverlay.GOT_IT_MS <= 2000);
});

test('TV distance: the guidance, cue label and pose ticks are large and high-contrast', () => {
    const css = read('enrolment.css');
    // 1em is 1% of the screen width: 2.9em guidance is about 56 px on a 1080p TV.
    assert.match(css, /\.enrol-guidance \{ font-size: 2\.9em;/);
    assert.match(css, /\.enrol-under \.enrol-guidance \{[^}]*color: #fff;/);
    // The label is in the outline's 900-high frame: 58 units is about 6.4% of the screen height, outlined in black.
    assert.match(css, /\.enrol-cue-label \{ fill: #fff; stroke: #05070b; stroke-width: 10; paint-order: stroke; font-size: 58px; font-weight: 800;/);
    assert.match(css, /\.enrol-pip \{[^}]*font-size: 1\.45em; font-weight: 700;/);
});
