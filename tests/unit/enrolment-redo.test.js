/**
 * Settings → People → "Redo face" / "Redo voice": the enrolment guide for one half of one person
 * already known, whose new samples REPLACE the old, and only once the capture has succeeded.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const { Enrolment } = require('../../lib/enrolment');
const { FaceStore, MODEL: FACE_MODEL } = require('../../lib/face-recognition');
const { SpeakerStore, MODEL: VOICE_MODEL } = require('../../lib/speaker-recognition');
const { PersonRegistry } = require('../../lib/person-registry');
const flow = require('../../modules/enrolment-flow');
const { EnrolmentOverlay } = require('../../modules/enrolment-overlay');

const unit = (length, i) => { const v = Array(length).fill(0); v[i] = 1; return v; };
const fv = i => unit(128, i), vv = i => unit(512, i);
function face({ turn = 0, vector = fv(0) } = {}) {
    const [x, y, w, h] = [560, 260, 160, 180], right = [x + .3 * w, y + .4 * h], left = [x + .7 * w, y + .4 * h];
    return { box: [x, y, w, h], vector, sharpness: 200, landmarks: [...right, ...left, (right[0] + left[0]) / 2 + turn * (left[0] - right[0]), y + .6 * h, 0, 0, 0, 0] };
}
const frame = f => ({ model: FACE_MODEL, size: [1280, 720], faces: [f], skipped: [] });
const clip = embedding => ({ model: VOICE_MODEL, duration: 5, segments: [], speakers: [{ speaker: 0, cleanSeconds: 3, embedding }] });
/** Frames that complete the four poses (straight, left, right, straight), each seen twice. */
const faceRun = i => [0, 0, .2, .2, -.2, -.2, 0, 0].map(turn => frame(face({ vector: fv(i), turn })));
const jpeg = new Uint8Array(200), audio = new Uint8Array(200);

async function setup(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nodie-redo-')); t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const faceStore = new FaceStore(path.join(dir, 'faces.json')), speakerStore = new SpeakerStore(path.join(dir, 'speakers.json')), people = new PersonRegistry(path.join(dir, 'links.json'));
    const state = { now: 1000, frames: [], clips: [], logged: [] };
    const enrolment = new Enrolment({
        faceStore, speakerStore, people, now: () => state.now, log: (event, fields) => state.logged.push([event, fields]),
        analyseFace: async () => { state.now += 800; return state.frames.shift(); },
        diarize: async () => state.clips.shift()
    });
    // Ben is already known: face (axis 0) and voice (axis 0), linked as one person.
    const first = await enrolment.begin('both'); enrolment.consent(first.token);
    state.frames.push(...faceRun(0)); for (let i = 0; i < 8; i++) await enrolment.faceFrame(first.token, jpeg);
    state.clips.push(clip(vv(0)), clip(vv(0)), clip(vv(0))); for (let i = 0; i < 3; i++) await enrolment.voiceClip(first.token, audio);
    await enrolment.commit(first.token, 'Ben');
    const ben = (await people.read()).people[0];
    state.logged.length = 0;
    return { dir, faceStore, speakerStore, people, enrolment, state, ben };
}
async function captureFace(c, token, i) { c.state.frames.push(...faceRun(i)); for (let n = 0; n < 8; n++) await c.enrolment.faceFrame(token, jpeg); }
async function captureVoice(c, token, i) { c.state.clips.push(clip(vv(i)), clip(vv(i)), clip(vv(i))); for (let n = 0; n < 3; n++) await c.enrolment.voiceClip(token, audio); }
const faceVectors = async c => (await c.faceStore.load()).profiles.map(p => p.vectors.map(v => v.indexOf(1)));
const voiceVectors = async c => (await c.speakerStore.load()).profiles.map(p => [p.vector, ...(p.additionalVoices || [])].map(v => v.indexOf(1)));

test('redo face replaces that person’s face samples only once the new capture is saved', async t => {
    const c = await setup(t);
    assert.deepEqual(await faceVectors(c), [[0, 0, 0, 0]]);
    const begun = await c.enrolment.begin('face', { person: c.ben.id });
    assert.deepEqual(begun.redo, { kind: 'face', name: 'Ben' }, 'the stored name, for the screens');
    assert.deepEqual(begun.want, { face: true, voice: false });
    await assert.rejects(c.enrolment.redo(begun.token), /needs consent/);
    c.enrolment.consent(begun.token);
    await assert.rejects(c.enrolment.redo(begun.token), /not finished/, 'nothing is replaced part-way');
    await captureFace(c, begun.token, 5);
    assert.deepEqual(await faceVectors(c), [[0, 0, 0, 0]], 'captured but not yet saved: the old face is untouched');
    await assert.rejects(c.enrolment.commit(begun.token, 'Ben'), /redo\(\)/, 'a redo never goes through the name step');
    assert.deepEqual(await c.enrolment.redo(begun.token), { status: 'saved', kind: 'face', name: 'Ben', problem: null });
    const faces = await c.faceStore.load();
    assert.deepEqual(faces.profiles.map(p => [p.id, p.name]), [[c.ben.faces[0], 'Ben']], 'same profile, same name');
    assert.deepEqual(await faceVectors(c), [[5, 5, 5, 5]], 'only the new samples are left');
    assert.deepEqual(await voiceVectors(c), [[0, 0, 0]], 'the voice is not touched');
    assert.deepEqual((await c.people.read()).people, [c.ben], 'the person links are unchanged');
    await assert.rejects(c.enrolment.redo(begun.token), /not finished|already/, 'one save per run');
    // The log says what happened, never who or with what numbers.
    assert.deepEqual(c.state.logged, [['enrolment.redo-started', { kind: 'face' }], ['enrolment.redo-saved', { kind: 'face', removed: 0 }]]);
    assert.doesNotMatch(JSON.stringify(c.state.logged), /Ben|[a-f0-9]{8}-/);
});

test('redo voice replaces the vector and every additional voice', async t => {
    const c = await setup(t);
    const { token } = await c.enrolment.begin('voice', { person: c.ben.id }); c.enrolment.consent(token);
    await captureVoice(c, token, 7);
    assert.deepEqual(await voiceVectors(c), [[0, 0, 0]]);
    assert.equal((await c.enrolment.redo(token)).kind, 'voice');
    assert.deepEqual(await voiceVectors(c), [[7, 7, 7]]);
    assert.deepEqual(await faceVectors(c), [[0, 0, 0, 0]], 'the face is not touched');
    assert.equal((await c.speakerStore.status()).profiles[0].name, 'Ben');
});

test('Back, a timeout or a failed save keeps the old samples', async t => {
    const c = await setup(t);
    // Back after a full capture.
    let { token } = await c.enrolment.begin('face', { person: c.ben.id }); c.enrolment.consent(token);
    await captureFace(c, token, 5);
    c.enrolment.cancel();
    await assert.rejects(c.enrolment.redo(token), /not active/);
    assert.deepEqual(await faceVectors(c), [[0, 0, 0, 0]]);
    // The store refuses (here: the profile was forgotten in the meantime): nothing else changes.
    ({ token } = await c.enrolment.begin('voice', { person: c.ben.id })); c.enrolment.consent(token);
    await captureVoice(c, token, 7);
    const realRedo = c.speakerStore.redo;
    c.speakerStore.redo = async () => { throw new Error('disk full'); };
    await assert.rejects(c.enrolment.redo(token), /disk full/);
    c.speakerStore.redo = realRedo;
    assert.deepEqual(await voiceVectors(c), [[0, 0, 0]], 'a failed save leaves the old voice');
    assert.deepEqual(c.state.logged.at(-1), ['enrolment.redo-failed', { kind: 'voice' }]);
});

test('a person with two faces keeps one, with only the new samples; the other is removed and unlinked', async t => {
    const c = await setup(t);
    // A second face learned separately and linked to Ben in Settings.
    await c.faceStore.enrol([fv(9)], 'Ben glasses');
    const extra = (await c.faceStore.status()).profiles.find(p => p.name === 'Ben glasses');
    const [faces, voices] = await Promise.all([c.faceStore.status(), c.speakerStore.status()]);
    await c.people.save({ id: c.ben.id, name: 'Ben', faceId: extra.id, voiceId: null, memory: null }, { faces: faces.profiles, voices: voices.profiles });
    const { token } = await c.enrolment.begin('face', { person: c.ben.id }); c.enrolment.consent(token);
    await captureFace(c, token, 5);
    await c.enrolment.redo(token);
    assert.deepEqual((await c.faceStore.load()).profiles.map(p => [p.id, p.name, p.vectors.map(v => v.indexOf(1))]), [[c.ben.faces[0], 'Ben', [5, 5, 5, 5]]]);
    assert.deepEqual((await c.people.read()).people[0].faces, [c.ben.faces[0]]);
    assert.deepEqual(c.state.logged.at(-1), ['enrolment.redo-saved', { kind: 'face', removed: 1 }]);
});

test('a redo needs a known person who already has that half', async t => {
    const c = await setup(t);
    await assert.rejects(c.enrolment.begin('both', { person: c.ben.id }), /Invalid enrolment mode/);
    await assert.rejects(c.enrolment.begin('face', { person: 42 }), /Invalid enrolment mode/);
    await assert.rejects(c.enrolment.begin('face', { person: '00000000-0000-0000-0000-000000000000' }), /no longer saved/);
    // Forget Ben's voice: "Redo voice" has nothing to redo (Settings offers "Add their voice" instead).
    await c.speakerStore.edit(c.ben.voices[0], null);
    await assert.rejects(c.enrolment.begin('voice', { person: c.ben.id }), /has no voice saved/);
    // An ordinary session is not a redo.
    const { token } = await c.enrolment.begin('face'); c.enrolment.consent(token);
    await assert.rejects(c.enrolment.redo(token), /not a redo/);
});

test('the flow: consent → capture → saving → done, with no name step; a failed save ends on done with the error', () => {
    assert.throws(() => flow.create('both', { redo: true }), /Invalid enrolment mode/);
    let s = flow.create('face', { redo: true });
    assert.equal(s.redo, true); assert.equal(flow.create('face').redo, false);
    assert.deepEqual(flow.trail(s).map(([, label]) => label), ['Privacy', 'Face']);
    s = flow.transition(s, 'start'); assert.equal(s.step, 'face');
    assert.equal(flow.canSkip(s), false, 'there is nothing else to learn, so no skip');
    s = flow.transition(s, 'captured'); assert.equal(s.step, 'saving');
    assert.equal(flow.transition(s, 'back'), s, 'saving cannot be interrupted');
    assert.equal(flow.transition(s, 'saved', { name: 'Ben' }).step, 'done');
    const failed = flow.transition(s, 'failed', 'disk full');
    assert.deepEqual([failed.step, failed.result, failed.error], ['done', null, 'disk full']);
    // Back before the save closes the guide (and main drops the samples).
    assert.equal(flow.transition(flow.transition(flow.create('voice', { redo: true }), 'start'), 'back').step, 'closed');
});

test('the guide passes the person to main, saves after the capture and says whose half was updated', async () => {
    const calls = [], notes = [];
    const g = Object.assign(Object.create(EnrolmentOverlay.prototype), {
        flow, generation: 1, render() {}, leaveStep() {}, close() { this.state = null; },
        renderer: { showNotification: text => notes.push(text) },
        session: { token: 't' }, state: { ...flow.create('voice', { redo: true }), step: 'saving', name: 'Ben' },
        api: { enrolRedo: async token => { calls.push(token); return { status: 'saved', kind: 'voice', name: 'Ben', problem: null }; } }
    });
    await g.saveRedo();
    assert.deepEqual(calls, ['t']);
    assert.deepEqual([g.state.step, g.saved, g.state.result.name], ['done', true, 'Ben']);
    // A failure: the guide ends on done with the reason, and nothing counts as saved.
    Object.assign(g, { saved: false, state: { ...flow.create('face', { redo: true }), step: 'saving', name: 'Ben' }, api: { enrolRedo: async () => { throw new Error("Error invoking remote method 'enrol-redo': Error: disk full"); } } });
    await g.saveRedo();
    assert.deepEqual([g.state.step, g.saved, g.state.error], ['done', false, 'disk full']);
    const source = fsSync.readFileSync('modules/enrolment-overlay.js', 'utf8');
    assert.match(source, /this\.state\.redo \? this\.api\.enrolBegin\(mode, person\) : this\.api\.enrolBegin\(mode\)/);
    assert.match(source, /`\$\{whose\} \$\{kind\} updated`/, '"Ben’s voice updated"');
    assert.match(source, /if \(this\.state\?\.redo && this\.state\.step === 'saving'\) void this\.saveRedo\(\);/);
});

test('Settings offers "Redo face" and "Redo voice" for a person, and main only lets the avatar window save', () => {
    const settings = fsSync.readFileSync('settings.js', 'utf8');
    assert.match(settings, /row\.face \? \['Redo face', \(\) => api\.openEnrolment\('face', row\.id\)/);
    assert.match(settings, /row\.voice \? \['Redo voice', \(\) => api\.openEnrolment\('voice', row\.id\)/);
    assert.match(settings, /actions\.unshift\(\.\.\.redo\)/, 'first in the person menu, where the remote starts');
    const main = fsSync.readFileSync('main.js', 'utf8'), preload = fsSync.readFileSync('preload.js', 'utf8');
    assert.ok(main.includes("handleAvatar('enrol-redo', token => enrolment.redo(token));"));
    assert.ok(preload.includes("'enrol-redo'"));
    // enrol-open: a person needs face or voice and a person-link id; it reaches the guide as { mode, person }.
    const dirname = path.resolve('.'), sent = [];
    const win = file => ({ isDestroyed: () => false, show() {}, focus() {}, close() {}, webContents: { mainFrame: { url: pathToFileURL(path.join(dirname, file)).href }, send: (...args) => sent.push(args) } });
    const settingsWindow = win('settings.html'), mainWindow = win('index.html'), handlers = new Map();
    const context = vm.createContext({ settingsWindow, mainWindow, path, pathToFileURL, __dirname: dirname, setImmediate: () => {}, ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, presenceGate: { launcher: 'here' }, syncWindowPresence: () => {} });
    vm.runInContext(main.slice(main.indexOf('    const isLocalFrame ='), main.indexOf('    function secureWindow(')), context);
    vm.runInContext(main.slice(main.indexOf("    handle('enrol-open'"), main.indexOf('    const liveSpeakers =')), context);
    const open = (...args) => handlers.get('enrol-open')({ sender: settingsWindow.webContents, senderFrame: settingsWindow.webContents.mainFrame }, ...args);
    const id = '0f0e0d0c-0b0a-4908-8706-050403020100';
    assert.throws(() => open('both', id), /Invalid enrolment mode/);
    assert.throws(() => open('face', '../people'), /Invalid enrolment mode/);
    assert.equal(open('face', id).status, 'opened');
    assert.equal(open('voice').status, 'opened');
    assert.equal(JSON.stringify(sent), JSON.stringify([['enrolment-open', { mode: 'face', person: id }], ['enrolment-open', 'voice']]));
});
