const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { FaceStore, FaceRecognition, MODEL } = require('../../lib/face-recognition');
const { Greeter, greeting, COOLDOWN_MS } = require('../../lib/greeting');
const { PresenceGate } = require('../../lib/presence');
const NodieConfigSchema = require('../../lib/config-schema');
const vector = i => Array.from({ length: 128 }, (_, n) => n === i ? 1 : 0);
const read = file => fs.readFile(path.join(__dirname, '..', '..', file), 'utf8');

/** A real face store (threshold and margin included) with "Ben" enrolled; the frames come from a fake worker. */
async function rig(t, overrides = {}) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nodie-greet-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const store = new FaceStore(path.join(dir, 'faces.json'));
    await store.enrol([vector(0)], 'Ben');
    const frame = { next: [] };
    const engine = new FaceRecognition({ store, analyse: async () => ({ model: MODEL, faces: frame.next.map(i => ({ vector: vector(i) })) }) });
    const state = { now: 1000000, enabled: true, announcementsOn: true, muted: false, busy: null, media: false, accept: true, away: false, ...overrides };
    const offered = [], logs = [];
    const greeter = new Greeter({
        enabled: () => state.enabled, announcementsOn: () => state.announcementsOn, muted: () => state.muted,
        away: () => state.away, busy: () => state.busy, mediaPlaying: async () => state.media,
        offer: text => { offered.push(text); return state.accept; }, log: (event, fields) => logs.push([event, fields]), now: () => state.now
    });
    /** One camera frame showing these people (vector indices): analysed, then considered. */
    const see = async (...indices) => { frame.next = indices; const result = await engine.analyse(new Uint8Array(100)); await greeter.consider(result); return result; };
    return { store, engine, greeter, state, offered, logs, see };
}

test('a recognised, enrolled face is greeted on its first confident frame, then not again while in the cooldown', async t => {
    const r = await rig(t);
    await r.see(0);
    assert.deepEqual(r.offered, ['Hello Ben']);
    await r.see(0); r.state.now += 60000; await r.see(0);
    assert.deepEqual(r.offered, ['Hello Ben'], 'the cooldown stops a repeat every frame');
});

test('an unknown face is never greeted, however many frames it appears in', async t => {
    const r = await rig(t);
    for (let i = 0; i < 6; i++) await r.see(5);
    assert.deepEqual(r.offered, []);
    assert.deepEqual(r.logs, [], 'an unknown face is not a greeting event at all');
});

test('an unknown face in the same frame as Ben does not stop Ben being greeted, and is not named', async t => {
    const r = await rig(t);
    await r.see(0, 5);
    assert.deepEqual(r.offered, ['Hello Ben']);
});

test('the cooldown is per person: once it runs out the same person is greeted again on a new arrival', async t => {
    const r = await rig(t);
    await r.see(0);
    r.state.now += COOLDOWN_MS - 1000; await r.see(0);
    assert.deepEqual(r.offered, ['Hello Ben'], 'still inside the cooldown');
    r.state.now += 2000; await r.see(0);
    assert.deepEqual(r.offered, ['Hello Ben', 'Hello Ben'], 'greeted again after thirty minutes');
});

test('off screen, the face analysis never runs (presence guard) and nothing is greeted', async t => {
    const r = await rig(t);
    const gate = new PresenceGate();
    let analyses = 0;
    const handler = gate.guard('face-analyse', { state: 'off-screen', faces: [] }, async image => {
        analyses++; const result = await r.engine.analyse(image); await r.greeter.consider(result); return result;
    });
    gate.setWindow(false);
    assert.equal(gate.away, true);
    await handler(new Uint8Array(100));
    assert.equal(analyses, 0, 'no analysis while away');
    gate.setWindow(true);
    assert.equal(gate.away, false);
    await handler(new Uint8Array(100));
    assert.equal(analyses, 1);
    assert.deepEqual(r.offered, []);
});

test('with greetings switched off the setting stays silent, whatever she sees', async t => {
    const r = await rig(t, { enabled: false });
    await r.see(0); await r.see(0);
    assert.deepEqual(r.offered, []);
    assert.deepEqual(r.logs, []);
});

test('the greeting uses only the stored name, in fixed wording', async t => {
    const r = await rig(t);
    await r.see(0);
    assert.deepEqual(r.offered, [greeting('Ben')]);
    assert.equal(greeting('Ben'), 'Hello Ben');
    assert.doesNotMatch(await read('lib/greeting.js'), /home-assistant|homeAssistant|doorbell|require\('\.\/home/i, 'greeting.js must not read Home Assistant');
});

test('muted, busy, listening, announcements off or media playing: not spoken now, and due again once clear', async t => {
    const r = await rig(t, { muted: true });
    await r.see(0);
    assert.deepEqual(r.offered, []);
    r.state.muted = false; r.state.busy = 'busy'; await r.see(0);
    r.state.busy = 'listening'; await r.see(0);
    r.state.busy = null; r.state.media = true; await r.see(0);
    r.state.media = false; r.state.announcementsOn = false; await r.see(0);
    assert.deepEqual(r.offered, []);
    assert.deepEqual(r.logs.map(([, f]) => f.code), ['muted', 'busy', 'listening', 'media-playing', 'announcements-off']);
    r.state.announcementsOn = true; await r.see(0);
    assert.deepEqual(r.offered, ['Hello Ben'], 'the arrival was not used up by the skips');
});

test('she goes away, or greetings are switched off, while the media check is pending: nothing is offered', async t => {
    const r = await rig(t);
    let answer, reached;
    r.greeter.mediaPlaying = () => { reached?.(); return new Promise(resolve => { answer = resolve; }); };
    const pending = () => new Promise(resolve => { reached = resolve; });
    const away = pending(), seen = r.see(0); await away;
    r.state.away = true; answer(false); await seen;
    assert.deepEqual(r.offered, [], 'no pop-up or held greeting after she left');
    assert.equal(r.logs.at(-1)[1].code, 'off-screen');
    r.state.away = false;
    const again = pending(), off = r.see(0); await again;
    r.state.enabled = false; answer(false); await off;
    assert.deepEqual(r.offered, [], 'switched off during the check');
    r.state.enabled = true; r.greeter.mediaPlaying = async () => false; await r.see(0);
    assert.deepEqual(r.offered, ['Hello Ben']);
});

test('a media check that fails is treated as playing (fails closed)', async t => {
    const r = await rig(t);
    r.greeter.mediaPlaying = async () => { throw new Error('no report'); };
    await r.see(0);
    assert.deepEqual(r.offered, []);
    assert.equal(r.logs.at(-1)[1].code, 'media-playing');
});

test('a greeting the speech queue refuses is not counted as given', async t => {
    const r = await rig(t, { accept: false });
    await r.see(0);
    assert.deepEqual(r.offered, ['Hello Ben']);
    assert.equal(r.logs.at(-1)[1].code, 'not-queued');
    r.state.accept = true; await r.see(0);
    assert.deepEqual(r.offered, ['Hello Ben', 'Hello Ben']);
});

test('logs carry event names and reason codes only: no name, face numbers or images', async t => {
    const r = await rig(t, { busy: 'busy' });
    await r.see(0);
    r.state.busy = null; await r.see(0);
    const text = JSON.stringify(r.logs);
    assert.doesNotMatch(text, /Ben|vector|\d\.\d/);
    for (const [event, fields] of r.logs) {
        assert.match(event, /^greeting\.(spoken|skipped)$/);
        assert.deepEqual(Object.keys(fields).filter(k => k !== 'code'), []);
    }
});

test('a queued greeting is never held or shown as a pop-up once she has gone away', async () => {
    const { Announcements } = require('../../lib/announcements');
    const logs = [], banners = [];
    let away = false, clock = 0;
    const queue = new Announcements({ enabled: () => true, synthesize: async () => new Uint8Array(44), away: () => away, now: () => clock, log: code => logs.push(code), banner: text => { banners.push(text); return Promise.resolve(); } });
    assert.equal(queue.offer('Hello Ben', { eligible: () => true }), true);
    away = true; queue.presenceChanged();
    assert.equal(queue.waiting(), 0);
    assert.deepEqual(banners, [], 'no pop-up with the name');
    assert.ok(logs.includes('not-eligible'));
    away = false; clock += 6000;
    assert.equal(queue.offer('Hello Ben', { eligible: () => true }), true);
    away = true;
    assert.equal(queue.offer('Hello Ben', { eligible: () => true }), false, 'refused while away');
});

test('the hand-over gates are read again after the media check, not only before it', async t => {
    const r = await rig(t);
    let answer, reached;
    r.greeter.mediaPlaying = () => { reached?.(); return new Promise(resolve => { answer = resolve; }); };
    const started = new Promise(resolve => { reached = resolve; });
    const check = r.greeter.stillAllowed();
    await started;
    r.state.away = true; answer(false);
    assert.equal(await check, false, 'she went away while the check was pending');
    r.state.away = false; r.greeter.mediaPlaying = async () => false;
    assert.equal(await r.greeter.stillAllowed(), true);
});

test('a queued greeting is dropped at hand-over if its gate has closed since it was offered', async () => {
    const { Announcements } = require('../../lib/announcements');
    const logs = [];
    let allowed = true, media = false, clock = 0;
    const queue = new Announcements({ enabled: () => true, synthesize: async () => new Uint8Array(44), away: () => false, now: () => clock, log: code => logs.push(code) });
    assert.equal(queue.offer('Hello Ben', { eligible: async () => allowed && !media }), true);
    media = true;
    assert.equal(await queue.take(false), null, 'TV started while it waited');
    assert.deepEqual(logs, ['not-eligible']);
    media = false; clock += 6000;
    assert.equal(queue.offer('Hello Ben', { eligible: async () => allowed }), true);
    allowed = false;
    assert.equal(await queue.take(false), null, 'switched off while it waited');
    allowed = true; clock += 6000;
    assert.equal(queue.offer('Hello Ben', { eligible: () => true }), true);
    assert.ok(await queue.take(false), 'eligible greetings are still spoken');
});

test('the setting defaults on, can be switched off, and rejects non-booleans', () => {
    assert.equal(NodieConfigSchema.normalize({}).GREETINGS_ENABLED, true);
    assert.equal(NodieConfigSchema.normalize({ greetingsEnabled: false }).GREETINGS_ENABLED, false);
    assert.equal(NodieConfigSchema.normalize({ GREETINGS_ENABLED: 'false' }).GREETINGS_ENABLED, false);
    assert.deepEqual(NodieConfigSchema.validateSettingsPatch({ GREETINGS_ENABLED: false }), { GREETINGS_ENABLED: false });
    assert.throws(() => NodieConfigSchema.validateSettingsPatch({ GREETINGS_ENABLED: 'no' }));
});

test('main.js hands every on-screen face result to the greeter, and only that handler', async () => {
    const main = await read('main.js');
    assert.match(main, /\.then\(result=>\{void greeter\.consider\(result\)\.catch\(\(\)=>\{\}\);return result;\}\)\)\);\n {4}handle\('face-cancel'/);
    assert.equal(main.match(/greeter\.consider\(/g).length, 1);
});
