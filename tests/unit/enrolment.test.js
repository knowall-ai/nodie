const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { assertPrivateFile, privateTempDir } = require('../helpers/private-file.cjs');
const { pathToFileURL } = require('node:url');
const { Enrolment, assessFace, assessVoice, headTurn, FACE_TARGET, VOICE_TARGET, POSES, POSE_SIGN, LIMITS } = require('../../lib/enrolment');
const { FaceStore, MODEL: FACE_MODEL } = require('../../lib/face-recognition');
const { SpeakerStore, MODEL: VOICE_MODEL } = require('../../lib/speaker-recognition');
const { PersonRegistry } = require('../../lib/person-registry');

/** A unit vector `angle` radians away from axis i, towards axis j. */
const unit = (length, i, j = i, angle = 0) => { const v = Array(length).fill(0); v[i] = Math.cos(angle); if (j !== i) v[j] = Math.sin(angle); return v; };
const fv = (i, j, angle) => unit(128, i, j, angle), vv = (i, j, angle) => unit(512, i, j, angle);
/** A detected face in a 1280x720 frame; `turn` is the nose offset in eye distances. */
function face({ x = 560, y = 260, w = 160, h = 180, turn = 0, vector = fv(0), sharpness = 200 } = {}) {
    const right = [x + .3 * w, y + .4 * h], left = [x + .7 * w, y + .4 * h];
    return { box: [x, y, w, h], vector, sharpness, landmarks: [...right, ...left, (right[0] + left[0]) / 2 + turn * (left[0] - right[0]), y + .6 * h, 0, 0, 0, 0] };
}
const frame = (faces = [], skipped = []) => ({ model: FACE_MODEL, size: [1280, 720], faces, skipped });
const clip = (...speakers) => ({ model: VOICE_MODEL, duration: 5, segments: [], speakers: speakers.map((s, speaker) => ({ speaker, cleanSeconds: 3, embedding: vv(0), ...s })) });
const fresh = () => ({ samples: [] });
/** Feed frames 800 ms apart; each must be seen twice (steady) before it is captured. */
function feed(progress, frames, start = 1000) {
    const codes = []; let now = start;
    for (const f of frames) { const r = assessFace(f, progress, now); progress = r.progress; codes.push(r.code); now += 800; }
    return { progress, codes, now };
}

test('face guidance: nobody, several people, too far, blurry, off-centre', () => {
    const code = (f, progress = fresh()) => assessFace(f, progress, 1000).code;
    assert.equal(code(frame()), 'no-face');
    assert.equal(code(frame([face(), face({ x: 200 })])), 'multiple');
    assert.equal(code(frame([face()], [{ box: [100, 100, 150, 150], reason: 'blurry' }])), 'multiple', 'an unusable second face still counts as a person');
    assert.equal(code(frame([face()], [{ box: [50, 50, 30, 34], reason: 'small' }])), 'hold-still', 'someone far behind does not block');
    assert.equal(code(frame([], [{ box: [600, 300, 40, 48], reason: 'small' }])), 'closer');
    assert.equal(code(frame([], [{ box: [560, 260, 160, 180], reason: 'blurry' }])), 'hold-still');
    assert.equal(code(frame([face({ w: 70, h: 78 })])), 'closer');
    assert.equal(code(frame([face({ w: 84, h: 92 })])), 'hold-still', 'about a metre and a half from a wide webcam is close enough');
    assert.equal(code(frame([face({ x: 60 })])), 'centre');
    assert.equal(code(frame([face({ sharpness: 45 })])), 'hold-still');
});

// In face(), `turn` > 0 puts the nose to the right of the eyes in the camera's own (unmirrored) picture:
// the camera faces the person, so that is the person turning to THEIR left.
test('four samples: straight, your left, your right, straight again; each needs a steady frame', () => {
    const steps = [face(), face(), face(), face({ turn: .2 }), face({ turn: .2 }), face({ turn: .25 }), face({ turn: -.2 }), face({ turn: -.2 }), face({ turn: -.2 }), face(), face()];
    const { progress, codes } = feed(fresh(), steps.map(f => frame([f])));
    assert.deepEqual(codes, ['hold-still', 'captured', 'turn', 'hold-still', 'captured', 'wrong-way', 'hold-still', 'captured', 'look-straight', 'hold-still', 'captured']);
    assert.equal(progress.samples.length, FACE_TARGET);
    assert.equal(assessFace(frame([face({ turn: .6 })]), { samples: [fv(0)], turn0: 0 }, 5000).code, 'too-far');
});

test('the pose is relative to how the person first sat', () => {
    // A camera off to one side: looking at the screen already reads as a turn of 0.2.
    const steps = [face({ turn: .2 }), face({ turn: .2 }), face({ turn: .2 }), face({ turn: .38 }), face({ turn: .38 }), face({ turn: 0 }), face({ turn: 0 }), face({ turn: .2 }), face({ turn: .2 })];
    const { progress, codes } = feed(fresh(), steps.map(f => frame([f])));
    assert.deepEqual(codes, ['hold-still', 'captured', 'turn', 'hold-still', 'captured', 'hold-still', 'captured', 'hold-still', 'captured']);
    assert.equal(progress.samples.length, 4);
});

test('direction mapping is pinned: your left is + in the camera picture, your right is -, the words and arrow agree', () => {
    const flow = require('../../modules/enrolment-flow');
    // The camera faces the person: their left is the camera's right, so turning to their left moves
    // the nose towards the right of the raw picture (+). The sign every pose wants, written out:
    assert.deepEqual({ ...POSE_SIGN }, { left: 1, right: -1 });
    assert.deepEqual(POSES, ['front', 'left', 'right', 'front']);
    assert.ok(headTurn(face({ turn: .2 })) > 0, 'nose right of the eyes in the picture reads +');
    const firstSat = feed(fresh(), [frame([face()]), frame([face()])]).progress;
    const asked = (progress, turn, options) => assessFace(frame([face({ turn })]), { ...progress, steady: [640, 350] }, 9000, options);
    // Asked for your left (second sample).
    assert.equal(asked(firstSat, .2).code, 'captured', 'nose to picture-right = your left: accepted');
    assert.equal(asked(firstSat, -.2).code, 'wrong-way', 'nose to picture-left = your right: told to turn the other way');
    assert.equal(asked(firstSat, .05).code, 'turn', 'not far enough yet');
    // Asked for your right (third sample).
    const afterLeft = { ...firstSat, samples: [...firstSat.samples, fv(0)] };
    assert.equal(asked(afterLeft, -.2).code, 'captured');
    assert.equal(asked(afterLeft, .2).code, 'wrong-way');
    // A camera that already sends a mirror image flips the picture, so it flips the sign too.
    assert.equal(asked(firstSat, -.2, { mirrored: true }).code, 'captured');
    assert.equal(asked(firstSat, .2, { mirrored: true }).code, 'wrong-way');
    // The on-screen side and the words name the same direction as the check.
    for (const pose of ['left', 'right']) {
        assert.equal(flow.poseCue(pose).arrow, pose, 'the arrow points to the screen side the person turns towards (they face the screen)');
        assert.match(flow.FACE_PROMPT[pose], new RegExp(`to your ${pose}$`));
        assert.match(flow.faceGuidance({ code: 'turn', pose }), new RegExp(`your ${pose}`));
        assert.match(flow.faceGuidance({ code: 'wrong-way', pose }), new RegExp(`to your ${pose}$`));
        assert.doesNotMatch(flow.faceGuidance({ code: 'turn', pose }), /one side|other side/, 'never "one side"');
    }
    assert.equal(flow.poseCue('front').arrow, null);
});

test('reach: how far the head has come towards the pose asked for, 0 to 1', () => {
    const firstSat = feed(fresh(), [frame([face()]), frame([face()])]).progress;
    const reach = turn => assessFace(frame([face({ turn })]), firstSat, 9000).reach;
    assert.equal(reach(0), 0); assert.equal(reach(-.2), 0, 'the wrong way is no progress');
    assert.equal(reach(LIMITS.turnMin / 2), .5); assert.equal(reach(.2), 1);
    assert.equal(assessFace(frame([face()]), fresh(), 1000).reach, 1, 'looking straight on the first sample');
    assert.equal(assessFace(frame([]), fresh(), 1000).reach, undefined, 'no face, nothing measured');
});

test('a moving face, a quick repeat and a different person are not captured', () => {
    let { progress } = feed(fresh(), [frame([face()])]);
    assert.equal(assessFace(frame([face({ x: 640 })]), progress, 2000).code, 'hold-still', 'moved since the last frame');
    ({ progress } = feed(fresh(), [frame([face()]), frame([face()])]));
    assert.equal(progress.samples.length, 1);
    assert.equal(assessFace(frame([face({ turn: .2 })]), { ...progress, steady: [640, 350] }, progress.capturedAt + 100).code, 'hold-still', 'captures are spaced out');
    assert.equal(assessFace(frame([face({ turn: .2, vector: fv(5) })]), progress, 9000).code, 'different');
});

test('nobody is trapped on a pose: after ten seconds a good face is accepted as it is', () => {
    const first = feed(fresh(), [frame([face()]), frame([face()])]);
    let progress = first.progress, now = first.now, codes = [];
    while (progress.samples.length < 2 && now < 40000) { const r = assessFace(frame([face()]), progress, now); progress = r.progress; codes.push(r.code); now += 800; }
    assert.equal(progress.samples.length, 2);
    assert.ok(codes.filter(c => c === 'turn').length >= 12, 'asked to turn for about ten seconds first');
    assert.ok(now - first.now >= LIMITS.poseWaitMs);
});

test('head turn comes from eyes and nose; missing landmarks skip pose checks', () => {
    assert.ok(Math.abs(headTurn(face({ turn: .2 })) - .2) < 1e-9);
    assert.equal(headTurn({ box: [0, 0, 100, 100] }), null);
    const plain = { box: [560, 260, 160, 180], vector: fv(0) };
    const { progress } = feed(fresh(), Array.from({ length: 8 }, () => frame([plain])));
    assert.equal(progress.samples.length, 4);
});

test('voice guidance: silence, two people, too little speech, someone else, accepted', () => {
    assert.equal(assessVoice(clip(), fresh()).code, 'quiet');
    assert.equal(assessVoice(clip({ cleanSeconds: .4 }), fresh()).code, 'quiet');
    assert.equal(assessVoice(clip({}, { embedding: vv(1) }), fresh()).code, 'multiple');
    assert.equal(assessVoice(clip({}, { cleanSeconds: .3, embedding: null }), fresh()).code, 'captured', 'a cough in the background is ignored');
    assert.equal(assessVoice(clip({ cleanSeconds: 1.6 }), fresh()).code, 'short');
    assert.equal(assessVoice(clip({ embedding: null }), fresh()).code, 'short');
    const one = assessVoice(clip({}), fresh());
    assert.equal(one.code, 'captured'); assert.equal(one.progress.samples.length, 1);
    assert.equal(assessVoice(clip({ embedding: vv(7) }), one.progress).code, 'different');
    assert.equal(assessVoice(clip({ embedding: vv(0, 1, .5) }), one.progress).progress.samples.length, 2);
});

async function setup(t, options = {}) {
    const dir = privateTempDir(path.join(os.tmpdir(), 'nodie-enrol-')); t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const faceStore = new FaceStore(path.join(dir, 'faces.json')), speakerStore = new SpeakerStore(path.join(dir, 'speakers.json')), people = new PersonRegistry(path.join(dir, 'links.json'));
    const state = { now: 1000, frames: [], clips: [], closed: 0, recorded: [] };
    const enrolment = new Enrolment({
        faceStore, speakerStore, people, now: () => state.now, record: event => state.recorded.push(event), closeFace: () => { state.closed++; },
        analyseFace: async () => { state.now += 800; const next = state.frames.shift(); if (next instanceof Error) throw next; return next; },
        diarize: async () => { const next = state.clips.shift(); if (next instanceof Error) throw next; return next; },
        ...options
    });
    return { dir, faceStore, speakerStore, people, enrolment, state };
}
const jpeg = new Uint8Array(200), audio = new Uint8Array(200);
const person = (i = 0) => [face({ vector: fv(i) }), face({ vector: fv(i) }), face({ vector: fv(i), turn: .2 }), face({ vector: fv(i), turn: .2 }), face({ vector: fv(i), turn: -.2 }), face({ vector: fv(i), turn: -.2 }), face({ vector: fv(i) }), face({ vector: fv(i) })].map(f => frame([f]));
async function capture(c, token, { faces = person(0), voices = [clip({}), clip({}), clip({})] } = {}) {
    const replies = [];
    c.state.frames.push(...faces); for (let i = 0; i < faces.length; i++) replies.push(await c.enrolment.faceFrame(token, jpeg));
    c.state.clips.push(...voices); for (let i = 0; i < voices.length; i++) replies.push(await c.enrolment.voiceClip(token, audio));
    return replies;
}

test('nothing is analysed before consent, and only for the session that asked', async t => {
    const c = await setup(t);
    await assert.rejects(c.enrolment.begin('everything'), /Invalid enrolment mode/);
    await assert.rejects(c.enrolment.faceFrame('nope', jpeg), /not active/);
    const { token, faceEnabled, voiceEnabled } = await c.enrolment.begin('both');
    assert.deepEqual([faceEnabled, voiceEnabled], [false, false]);
    await assert.rejects(c.enrolment.faceFrame(token, jpeg), /needs consent/);
    await assert.rejects(c.enrolment.voiceClip(token, audio), /needs consent/);
    await assert.rejects(c.enrolment.commit(token, 'Ben'), /needs consent/);
    assert.throws(() => c.enrolment.consent('00000000-0000-0000-0000-000000000000'), /not active/);
    c.enrolment.consent(token);
    await assert.rejects(c.enrolment.faceFrame(token, new Uint8Array(10)), /Invalid face frame/);
    await assert.rejects(c.enrolment.faceFrame(token, 'data:image/jpeg;base64,AAAA'), /Invalid face frame/);
    await assert.rejects(c.enrolment.voiceClip(token, new Uint8Array(600000)), /Invalid voice clip/);
    await assert.rejects(c.enrolment.commit(token, 'Ben'), /not finished/);
    const next = await c.enrolment.begin('face');
    assert.throws(() => c.enrolment.consent(token), /not active/, 'a new session replaces the old one');
    c.enrolment.consent(next.token);
    await assert.rejects(c.enrolment.voiceClip(next.token, audio), /not requested/);
});

test('a full run saves a named face and voice, switches recognition on and links the person', async t => {
    const c = await setup(t);
    const { token } = await c.enrolment.begin('both'); c.enrolment.consent(token);
    const replies = await capture(c, token);
    assert.equal(replies.filter(r => r.code === 'captured').length, FACE_TARGET + VOICE_TARGET);
    assert.equal(replies[7].done, true); assert.equal(replies.at(-1).done, true);
    assert.equal(replies[2].pose, 'left'); assert.equal(replies[4].pose, 'right');
    assert.doesNotMatch(JSON.stringify(replies), /vector|embedding|box|landmarks/, 'the window only ever receives guidance');
    assert.equal((await c.faceStore.status()).profiles.length, 0, 'nothing is saved before the name is confirmed');
    assert.deepEqual(await c.enrolment.suggest(token), { match: null, names: [] });
    await assert.rejects(c.enrolment.commit(token, ' \n '), /Invalid name/);
    const result = await c.enrolment.commit(token, ' Ben ');
    assert.deepEqual(result, { status: 'saved', name: 'Ben', face: 'created', voice: 'created', linked: true, memory: null, problem: null });
    const [faces, voices, registry] = await Promise.all([c.faceStore.status(), c.speakerStore.status(), c.people.read()]);
    assert.equal(faces.enabled, true); assert.equal(voices.enabled, true);
    assert.deepEqual(faces.profiles.map(p => p.name), ['Ben']); assert.equal(voices.profiles[0].voiceSamples, 3);
    assert.equal((await c.faceStore.load()).profiles[0].vectors.length, 4);
    assert.deepEqual(registry.people.map(p => [p.name, p.faces, p.voices, p.memory]), [['Ben', [faces.profiles[0].id], [voices.profiles[0].id], null]]);
    assert.deepEqual(c.state.recorded.map(e => [e.source, e.kind, e.subject]), [['face', 'name-confirmed', 'Ben'], ['voice', 'name-confirmed', 'Ben']]);
    await assert.rejects(c.enrolment.commit(token, 'Ben'), /not finished|already/, 'one save per run');
    for (const file of ['faces.json', 'speakers.json', 'links.json']) assertPrivateFile(path.join(c.dir, file));
});

test('Back discards everything: no file is written and the token stops working', async t => {
    const c = await setup(t);
    const { token } = await c.enrolment.begin('both'); c.enrolment.consent(token);
    await capture(c, token);
    assert.deepEqual(c.enrolment.cancel(), { cancelled: true });
    assert.ok(c.state.closed >= 1, 'the face worker is released');
    await assert.rejects(c.enrolment.commit(token, 'Ben'), /not active/);
    await assert.rejects(c.enrolment.suggest(token), /not active/);
    const [faces, voices] = await Promise.all([c.faceStore.status(), c.speakerStore.status()]);
    assert.deepEqual([faces.enabled, faces.profiles, voices.enabled, voices.profiles], [false, [], false, []], 'recognition stays off and nobody is saved');
    assert.equal(fsSync.existsSync(path.join(c.dir, 'links.json')), false);
    assert.deepEqual(c.enrolment.cancel(), { cancelled: false });
});

test('an idle session expires and its samples go with it', async t => {
    const c = await setup(t);
    const { token } = await c.enrolment.begin('both'); c.enrolment.consent(token);
    await capture(c, token);
    c.state.now += LIMITS.idleMs + 1;
    await assert.rejects(c.enrolment.commit(token, 'Ben'), /timed out/);
    assert.equal(c.enrolment.session, null);
});

test('a walked-away session is cancelled by a real timer; empty frames and silence do not keep it alive', async t => {
    const timers = new Map(); let ids = 0, expired = 0;
    const c = await setup(t, { setTimer: (callback, ms) => { timers.set(++ids, { callback, at: c.state.now + ms }); return ids; }, clearTimer: id => timers.delete(id), onExpire: () => { expired++; } });
    const tick = () => { for (const [id, timer] of [...timers]) if (timer.at <= c.state.now) { timers.delete(id); timer.callback(); } };
    const { token } = await c.enrolment.begin('both'); c.enrolment.consent(token);
    assert.equal(timers.size, 1, 'one timer, restarted on progress');
    // Someone in view keeps it going for as long as they are there.
    for (let i = 0; i < 6; i++) { c.state.frames.push(frame([face()])); c.state.now += LIMITS.idleMs * .6; tick(); await c.enrolment.faceFrame(token, jpeg); }
    assert.ok(c.enrolment.session, 'a face in view is activity');
    assert.ok(c.enrolment.session.face.samples.length > 0);
    // They walk off: the camera still sends frames of an empty room.
    for (let i = 0; i < 4 && c.enrolment.session; i++) { c.state.frames.push(frame()); c.state.now += LIMITS.idleMs * .3; tick(); if (c.enrolment.session) await c.enrolment.faceFrame(token, jpeg); }
    c.state.now += LIMITS.idleMs * .2; tick();
    assert.equal(c.enrolment.session, null, 'empty frames are not activity');
    assert.equal(expired, 1, 'the window is told, so it closes the camera and microphone');
    assert.equal(c.state.closed, 1, 'the face worker is stopped');
    assert.equal(timers.size, 0);
    await assert.rejects(c.enrolment.faceFrame(token, jpeg), /not active/);
    // Silence on the voice step, and no calls at all on the name step, end the same way.
    const second = await c.enrolment.begin('voice'); c.enrolment.consent(second.token);
    for (let i = 0; i < 4 && c.enrolment.session; i++) { c.state.clips.push(Object.assign(Error('unusable'), { status: 422 })); c.state.now += LIMITS.idleMs * .3; tick(); if (c.enrolment.session) await c.enrolment.voiceClip(second.token, audio); }
    c.state.now += LIMITS.idleMs * .2; tick();
    assert.equal(c.enrolment.session, null, 'silence is not activity');
    const third = await c.enrolment.begin('both'); c.enrolment.consent(third.token);
    await capture(c, third.token);
    c.state.now += LIMITS.idleMs; tick();
    assert.equal(c.enrolment.session, null, 'captured samples are dropped without any further call');
    assert.equal(expired, 3);
    assert.ok(LIMITS.idleMs <= 180000);
    // Back (cancel) clears the timer and does not report an expiry.
    await c.enrolment.begin('both'); c.enrolment.cancel();
    assert.equal(timers.size, 0); assert.equal(expired, 3);
});

test('someone else’s name is not taken silently: a mismatch needs an explicit replace', async t => {
    const c = await setup(t);
    let { token } = await c.enrolment.begin('both'); c.enrolment.consent(token);
    await capture(c, token); await c.enrolment.commit(token, 'Ben');
    const before = { faces: await c.faceStore.load(), voices: await c.speakerStore.load(), people: await c.people.read() };
    // A child who is not Ben presses OK on Ben's name.
    const child = { faces: person(5), voices: [clip({ embedding: vv(5) }), clip({ embedding: vv(5) }), clip({ embedding: vv(5) })] };
    ({ token } = await c.enrolment.begin('both')); c.enrolment.consent(token);
    await capture(c, token, child);
    assert.deepEqual(await c.enrolment.suggest(token), { match: null, names: ['Ben'] });
    assert.deepEqual(await c.enrolment.check(token, 'ben'), { name: 'Ben', known: true, mismatch: ['face', 'voice'] });
    assert.deepEqual(await c.enrolment.check(token, 'Mia'), { name: 'Mia', known: false, mismatch: [] });
    assert.deepEqual(await c.enrolment.commit(token, 'ben'), { status: 'mismatch', name: 'Ben', mismatch: ['face', 'voice'] });
    assert.deepEqual(await c.faceStore.load(), before.faces, 'nothing was written');
    assert.deepEqual(await c.speakerStore.load(), before.voices);
    assert.deepEqual(await c.people.read(), before.people);
    await assert.rejects(c.enrolment.commit(token, 'ben', 'yes'), /Invalid name/, 'replace is a strict boolean');
    // The stores refuse by themselves too.
    await assert.rejects(c.faceStore.enrol([fv(5)], 'Ben'), error => error.code === 'mismatch');
    await assert.rejects(c.speakerStore.enrol([vv(5)], 'BEN'), error => error.code === 'mismatch');
    // The safe way out: another name. Ben is untouched.
    assert.equal((await c.enrolment.commit(token, 'Mia')).face, 'created');
    assert.deepEqual((await c.faceStore.load()).profiles[0], before.faces.profiles[0]);
    // An explicit replace swaps the samples, keeps the profile, its spelling and its person link.
    ({ token } = await c.enrolment.begin('face')); c.enrolment.consent(token);
    await capture(c, token, { faces: person(9), voices: [] });
    const replaced = await c.enrolment.commit(token, 'BEN', true);
    assert.equal(replaced.status, 'saved'); assert.equal(replaced.face, 'replaced'); assert.equal(replaced.name, 'Ben');
    const after = await c.faceStore.load();
    assert.equal(after.profiles[0].id, before.faces.profiles[0].id); assert.equal(after.profiles[0].name, 'Ben');
    assert.ok(after.profiles[0].vectors.every(v => v[9] === 1), 'only the new samples remain after a confirmed replace');
    assert.equal((await c.people.read()).people.find(p => p.name === 'Ben').faces[0], after.profiles[0].id);
});

test('a face and a voice that Settings links to two different people are both left alone', async t => {
    const c = await setup(t);
    let { token } = await c.enrolment.begin('face'); c.enrolment.consent(token);
    await capture(c, token, { voices: [] }); await c.enrolment.commit(token, 'Ben');
    const faceId = (await c.faceStore.status()).profiles[0].id;
    // A voice called Ben that Settings linked to another person, with a memory.
    const voiceId = (await c.speakerStore.enrol([vv(0)], 'Ben')).id;
    const [faces, voices] = await Promise.all([c.faceStore.status(), c.speakerStore.status()]);
    await c.people.save({ id: null, name: 'Benjamin', faceId: null, voiceId, memory: { id: 4, name: 'Benjamin' } }, { faces: faces.profiles, voices: voices.profiles });
    const before = await c.people.read();
    ({ token } = await c.enrolment.begin('voice')); c.enrolment.consent(token);
    await capture(c, token, { faces: [] });
    const result = await c.enrolment.commit(token, 'Ben');
    assert.equal(result.voice, 'updated'); assert.equal(result.linked, false);
    assert.match(result.problem, /two different people/);
    const after = await c.people.read();
    assert.deepEqual(after.people, before.people, 'no link and no memory is dropped or moved');
    assert.equal(after.people.length, 2);
    assert.ok(after.people.some(p => p.faces.includes(faceId)) && after.people.some(p => p.voices.includes(voiceId)));
});

test('the same name updates that person; a lookalike with another name is left alone', async t => {
    const c = await setup(t);
    let { token } = await c.enrolment.begin('both'); c.enrolment.consent(token);
    await capture(c, token); await c.enrolment.commit(token, 'Ben');
    const before = await c.faceStore.load();
    // Ben again, looking a little different.
    ({ token } = await c.enrolment.begin('both')); c.enrolment.consent(token);
    await capture(c, token, { faces: person(0).map(f => frame([{ ...f.faces[0], vector: fv(0, 1, .3) }])), voices: [clip({ embedding: vv(0, 1, .3) }), clip({ embedding: vv(0, 1, .3) }), clip({ embedding: vv(0, 1, .3) })] });
    assert.deepEqual(await c.enrolment.suggest(token), { match: 'Ben', names: ['Ben'] });
    assert.deepEqual(await c.enrolment.check(token, 'ben'), { name: 'Ben', known: true, mismatch: [] });
    assert.deepEqual(await c.enrolment.commit(token, 'ben'), { status: 'saved', name: 'Ben', face: 'updated', voice: 'updated', linked: true, memory: null, problem: null });
    let faces = await c.faceStore.load(), voices = await c.speakerStore.status();
    assert.equal(faces.profiles.length, 1); assert.equal(faces.profiles[0].id, before.profiles[0].id);
    assert.equal(faces.profiles[0].vectors.length, 4, 'four samples at most, newest first');
    assert.deepEqual(faces.profiles[0].vectors[0], fv(0, 1, .3));
    assert.ok(faces.profiles[0].vectors.some(v => v[0] === 1), 'an update keeps some of what was known: old and new are merged');
    assert.equal(faces.profiles[0].name, 'Ben', 'the stored spelling is kept');
    assert.equal(voices.profiles.length, 1); assert.equal(voices.profiles[0].voiceSamples, 6);
    assert.equal((await c.people.read()).people.length, 1);
    // A sibling who resembles Ben enrols as Sam: Ben's profile is untouched.
    ({ token } = await c.enrolment.begin('face')); c.enrolment.consent(token);
    await capture(c, token, { faces: person(0), voices: [] });
    assert.equal((await c.enrolment.commit(token, 'Sam')).face, 'created');
    faces = await c.faceStore.load();
    assert.deepEqual(faces.profiles.map(p => p.name), ['Ben', 'Sam']);
    assert.deepEqual(faces.profiles[0].vectors[0], fv(0, 1, .3));
});

test('face now and voice later, under the same confirmed name, become one person', async t => {
    const c = await setup(t);
    let { token } = await c.enrolment.begin('face'); c.enrolment.consent(token);
    await capture(c, token, { voices: [] });
    assert.deepEqual(await c.enrolment.commit(token, 'Mia'), { status: 'saved', name: 'Mia', face: 'created', voice: null, linked: false, memory: null, problem: null });
    assert.equal((await c.speakerStore.status()).enabled, false, 'voice recognition is not switched on by a face-only run');
    ({ token } = await c.enrolment.begin('voice')); c.enrolment.consent(token);
    await capture(c, token, { faces: [] });
    assert.equal((await c.enrolment.commit(token, 'Mia')).linked, true);
    const { people } = await c.people.read();
    assert.equal(people.length, 1); assert.equal(people[0].faces.length, 1); assert.equal(people[0].voices.length, 1);
});

test('a memory with the same name is offered, and linked only on a separate confirmation', async t => {
    const c = await setup(t, { memoryOptions: async () => [{ id: 7, name: 'ben' }, { id: 9, name: 'Benjamin' }] });
    const { token } = await c.enrolment.begin('both'); c.enrolment.consent(token);
    await capture(c, token);
    assert.equal((await c.enrolment.commit(token, 'Ben')).memory, 'ben');
    assert.equal((await c.people.read()).people[0].memory, null);
    assert.deepEqual(await c.enrolment.linkMemory(token), { linked: true, memory: 'ben' });
    assert.deepEqual((await c.people.read()).people[0].memory, { id: 7, name: 'ben' });
    await assert.rejects(c.enrolment.linkMemory(token), /No memory link/);
    const two = await setup(t, { memoryOptions: async () => [{ id: 1, name: 'Ben' }, { id: 2, name: 'Ben' }] });
    const second = await two.enrolment.begin('both'); two.enrolment.consent(second.token);
    await capture(two, second.token);
    assert.equal((await two.enrolment.commit(second.token, 'Ben')).memory, null, 'two memories with that name: no guess');
});

test('a missing helper is reported plainly; the step can be skipped but not both', async t => {
    const c = await setup(t);
    const { token } = await c.enrolment.begin('both'); c.enrolment.consent(token);
    c.state.frames.push(Error('spawn ENOENT'), Error('spawn ENOENT'), Error('spawn ENOENT'));
    assert.deepEqual([(await c.enrolment.faceFrame(token, jpeg)).state, (await c.enrolment.faceFrame(token, jpeg)).state, (await c.enrolment.faceFrame(token, jpeg)).state], ['busy', 'busy', 'unavailable']);
    c.state.frames.push({ model: 'other-model', faces: [] }, { model: FACE_MODEL, faces: [{ vector: [1, 2, 3] }] });
    assert.equal((await c.enrolment.faceFrame(token, jpeg)).state, 'unavailable', 'a result from the wrong model is never used');
    assert.equal((await c.enrolment.faceFrame(token, jpeg)).captured, 0);
    assert.deepEqual(c.enrolment.skip(token, 'face'), { want: { face: false, voice: true } });
    await assert.rejects(c.enrolment.faceFrame(token, jpeg), /not requested/);
    const unusable = Object.assign(Error('Speaker service unavailable'), { status: 422 });
    const busy = () => Object.assign(Error('Speaker service unavailable'), { status: 503 });
    const late = () => Object.assign(Error('Speaker service unavailable'), { status: 504 });
    c.state.clips.push(unusable, late(), late(), clip({}), late(), late(), late());
    assert.equal((await c.enrolment.voiceClip(token, audio)).code, 'quiet', 'a clip the service cannot use just means keep reading');
    assert.deepEqual([(await c.enrolment.voiceClip(token, audio)).state, (await c.enrolment.voiceClip(token, audio)).state], ['busy', 'busy']);
    assert.equal((await c.enrolment.voiceClip(token, audio)).captured, 1, 'a good clip resets the count');
    assert.deepEqual([(await c.enrolment.voiceClip(token, audio)).state, (await c.enrolment.voiceClip(token, audio)).state, (await c.enrolment.voiceClip(token, audio)).state], ['busy', 'busy', 'unavailable']);
    // 503 is the worker warming up again after a timeout: far more patience than three strikes.
    const warming = await setup(t), w = await warming.enrolment.begin('voice'); warming.enrolment.consent(w.token);
    warming.state.clips.push(late(), late(), ...Array.from({ length: LIMITS.starting - 1 }, busy), clip({}), ...Array.from({ length: LIMITS.starting }, busy));
    const states = []; for (let i = 0; i < 2 + LIMITS.starting - 1; i++) states.push((await warming.enrolment.voiceClip(w.token, audio)).state);
    assert.ok(states.every(state => state === 'busy'), 'a timeout and the warm-up that follows it do not add up to "not running"');
    assert.equal((await warming.enrolment.voiceClip(w.token, audio)).captured, 1);
    states.length = 0; for (let i = 0; i < LIMITS.starting; i++) states.push((await warming.enrolment.voiceClip(w.token, audio)).state);
    assert.equal(states.at(-1), 'unavailable', 'but a service that never comes back is still reported');
    c.state.clips.push(new TypeError('fetch failed'));
    assert.equal((await c.enrolment.voiceClip(token, audio)).state, 'unavailable', 'a service that is not running is reported straight away');
    assert.throws(() => c.enrolment.skip(token, 'voice'), /Nothing left/);
    assert.throws(() => c.enrolment.skip(token, 'memory'), /Invalid enrolment step/);
});

test('store limits are respected: 32 people, and a voice failure does not lose the saved face', async t => {
    const c = await setup(t);
    await c.faceStore.transaction(async () => { const d = c.faceStore.empty(); d.profiles = Array.from({ length: 32 }, (_, i) => ({ id: require('node:crypto').randomUUID(), name: 'P' + i, vectors: [fv(i + 40)], lastSeen: Date.now() })); await c.faceStore.write(d); });
    let { token } = await c.enrolment.begin('face'); c.enrolment.consent(token);
    await capture(c, token, { voices: [] });
    await assert.rejects(c.enrolment.commit(token, 'New'), /already knows 32 faces/);
    assert.equal((await c.enrolment.commit(token, 'P3')).status, 'mismatch', 'a failed save can be retried; someone else’s name is not taken silently');
    assert.equal((await c.enrolment.commit(token, 'P3', true)).face, 'replaced', 'an existing profile can still be changed when the store is full');
    await assert.rejects(c.faceStore.enrol([fv(0), fv(1), fv(2), fv(3), fv(4)], 'X'), /Invalid face samples/);
    await assert.rejects(c.speakerStore.enrol([vv(0)], ''), /Invalid speaker name/);
    const failing = await setup(t);
    failing.speakerStore.enrol = async () => { throw Error('Voice sample limit reached'); };
    ({ token } = await failing.enrolment.begin('both')); failing.enrolment.consent(token);
    await capture(failing, token);
    const result = await failing.enrolment.commit(token, 'Ben');
    assert.equal(result.face, 'created'); assert.equal(result.voice, null); assert.match(result.problem, /voice could not be saved/);
});

test('enrolment IPC is limited to the avatar window; Settings can only ask it to open', async () => {
    const source = fsSync.readFileSync('main.js', 'utf8'), dirname = path.resolve('.');
    const window = file => { const frame = { url: pathToFileURL(path.join(dirname, file)).href }; const sent = []; return { sent, shown: 0, focused: 0, closed: 0, visible: false, isDestroyed: () => false, show() { this.shown++; this.visible = true; }, focus() { this.focused++; }, close() { this.closed++; }, webContents: { mainFrame: frame, send: (...args) => sent.push(args) } }; };
    const settingsWindow = window('settings.html'), mainWindow = window('index.html');
    const sender = win => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
    const handlers = new Map(), immediate = [];
    const context = vm.createContext({ settingsWindow, mainWindow, path, pathToFileURL, __dirname: dirname, setImmediate: fn => immediate.push(fn), ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, enrolment: { begin: mode => ({ began: mode }) }, presenceGate: new (require('../../lib/presence').PresenceGate)(), syncWindowPresence: () => context.presenceGate.setWindow(mainWindow.visible) });
    vm.runInContext(source.slice(source.indexOf('    const isLocalFrame ='), source.indexOf('    function secureWindow(')), context);
    vm.runInContext(source.split('\n').find(line => line.includes("handleAvatar('enrol-begin'")), context);
    const begin = handlers.get('enrol-begin');
    assert.equal(begin(sender(mainWindow), 'both').began, 'both');
    assert.throws(() => begin(sender(settingsWindow), 'both'), /Untrusted IPC sender/);
    assert.throws(() => begin({ ...sender(mainWindow), senderFrame: { url: 'https://example.com/index.html' } }, 'both'), /Untrusted IPC sender/);
    assert.throws(() => begin({ sender: {}, senderFrame: mainWindow.webContents.mainFrame }, 'both'), /Untrusted IPC sender/);
    // Every channel that carries frames, clips or the save goes through the avatar-only guard.
    for (const channel of ['enrol-begin', 'enrol-consent', 'enrol-face-frame', 'enrol-voice-clip', 'enrol-skip', 'enrol-suggest', 'enrol-commit', 'enrol-link-memory', 'enrol-cancel'])
        assert.ok(source.includes(`handleAvatar('${channel}'`), channel);
    assert.equal((source.match(/handle\('enrol-/g) || []).length, 1, 'only enrol-open uses the general guard');
    vm.runInContext(source.slice(source.indexOf("    handle('enrol-open'"), source.indexOf("    const liveSpeakers =")), context);
    const open = handlers.get('enrol-open');
    assert.throws(() => open(sender(mainWindow), 'both'), /Untrusted IPC sender/, 'the settings-only flag is set');
    assert.throws(() => open(sender(settingsWindow), 'everyone'), /Invalid enrolment mode/);
    context.presenceGate.set('away');
    assert.throws(() => open(sender(settingsWindow), 'both'), /off screen/, 'off screen the guide is refused with a message');
    assert.equal(mainWindow.sent?.length ?? 0, 0); assert.equal(mainWindow.shown, 0);
    // The launcher says here but her window is hidden (the tray): opening the guide shows her, which makes her here.
    context.presenceGate.set('here');
    assert.equal(context.presenceGate.value, 'away');
    assert.equal(open(sender(settingsWindow), 'both').status, 'opened');
    assert.equal(context.presenceGate.value, 'here', 'shown before the guide is told to open');
    assert.equal(JSON.stringify(mainWindow.sent), JSON.stringify([['enrolment-open', 'both']]));
    immediate.forEach(fn => fn());
    assert.equal(settingsWindow.closed, 1, 'Settings closes so the remote returns to Nod.ie'); assert.equal(mainWindow.focused, 1);
    const preload = fsSync.readFileSync('preload.js', 'utf8');
    for (const channel of ['enrol-begin', 'enrol-consent', 'enrol-face-frame', 'enrol-voice-clip', 'enrol-skip', 'enrol-suggest', 'enrol-commit', 'enrol-link-memory', 'enrol-cancel', 'enrol-open']) assert.ok(preload.includes(`'${channel}'`), channel);
});

test('the face worker reports why a face was skipped and where the eyes and nose are', () => {
    const source = fsSync.readFileSync('recognition/face_frame.py', 'utf8');
    assert.match(source, /skipped\.append\(\{'box': box, 'reason': 'small'\}\)/);
    assert.match(source, /skipped\.append\(\{'box': box, 'reason': 'blurry', 'sharpness': round\(sharpness, 1\), \*\*light\}\)/);
    assert.match(source, /'landmarks': \[float\(v\) for v in face\[4:14\]\]/);
    assert.match(source, /'size': \[width, height\], 'faces': result, 'skipped': skipped/);
});
