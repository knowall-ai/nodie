// Unit-test fakes for the kit's transport are honoured only once this test module is loaded.
require('../../unmute-service/kit/testing.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { assertPrivateFile, privateTempDir } = require('../helpers/private-file.cjs');
const { RoomLights, snapshot, restoreCall, brightenCall, MAX_LIGHTS } = require('../../lib/enrolment-lights');
const { HomeAssistant } = require('../../unmute-service/home-assistant.cjs');
const { Enrolment, assessFace, LIMITS } = require('../../lib/enrolment');
const { MODEL: FACE_MODEL } = require('../../lib/face-recognition');
const schema = require('../../lib/config-schema');
const flow = require('../../modules/enrolment-flow');

const TOKEN = 'abcdefghijklmnopqrstuvwxyz012345';
const light = (id, area, state, attributes = {}) => ({ entity_id: id, state, attributes: { friendly_name: id.split('.')[1].replace(/_/g, ' '), supported_color_modes: ['color_temp', 'xy'], ...attributes }, area });
const HOME = () => [
    light('light.lounge_lamp', 'Lounge', 'on', { brightness: 64, color_mode: 'xy', xy_color: [0.5, 0.4], hs_color: [30, 80] }),
    light('light.lounge_ceiling', 'Lounge', 'off'),
    light('light.lounge_strip', 'Lounge', 'on', { brightness: 200, color_mode: 'color_temp', color_temp_kelvin: 2700 }),
    light('light.lounge_plug_lamp', 'Lounge', 'on', { supported_color_modes: ['onoff'], color_mode: 'onoff' }),
    light('light.kitchen_spots', 'Kitchen', 'on', { brightness: 120, color_mode: 'color_temp', color_temp_kelvin: 3000 }),
    light('light.lounge_aquarium', 'Lounge', 'on', { brightness: 90 }),
    light('light.lounge_secret', 'Lounge', 'on', { brightness: 90 }),
    light('light.lounge_broken', 'Lounge', 'unavailable'),
    { entity_id: 'switch.lounge_heater', state: 'off', attributes: { friendly_name: 'Lounge heater' }, area: 'Lounge' },
    { entity_id: 'lock.front_door', state: 'locked', attributes: { friendly_name: 'Front door' }, area: 'Lounge' }
];
/** A fake Home Assistant: /api/states, the area template and light services that change its state. */
function fakeHome({ fail = () => false } = {}) {
    const states = HOME(), calls = [];
    const fetchImpl = async (url, options = {}) => {
        const route = new URL(url).pathname, body = options.body ? JSON.parse(options.body) : null;
        const reply = (status, data) => ({ ok: status < 400, status, text: async () => typeof data === 'string' ? data : JSON.stringify(data) });
        if (route === '/api/states') return reply(200, states.map(({ area, ...s }) => s));
        if (route === '/api/template') return reply(200, JSON.stringify(states.filter(s => s.area).map(s => [s.entity_id, s.area])));
        const service = /^\/api\/services\/([a-z_]+)\/([a-z_]+)$/.exec(route);
        if (!service) return reply(404, {});
        calls.push({ domain: service[1], service: service[2], ...body });
        if (fail(calls.at(-1), calls)) return reply(500, {});
        const s = states.find(s => s.entity_id === body.entity_id);
        if (service[2] === 'turn_off') { s.state = 'off'; delete s.attributes.brightness; }
        else { s.state = 'on'; const { entity_id, ...data } = body; Object.assign(s.attributes, data); if (data.color_temp_kelvin) s.attributes.color_mode = 'color_temp'; else if (data.xy_color) s.attributes.color_mode = 'xy'; }
        return reply(200, []);
    };
    const ha = new HomeAssistant({ url: 'http://192.168.1.21:8123', token: TOKEN, exclude: ['light.lounge_secret'], fetchImpl });
    return { ha, states, calls, state: id => { const s = states.find(s => s.entity_id === id); return { state: s.state, brightness: s.attributes.brightness, mode: s.attributes.color_mode, kelvin: s.attributes.color_temp_kelvin, xy: s.attributes.xy_color }; } };
}
async function setup(t, { room = 'lounge', home = fakeHome() } = {}) {
    const dir = privateTempDir(path.join(os.tmpdir(), 'nodie-lights-')); t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'events', 'enrolment-lights.json');
    const options = { room, client: () => home.ha };
    const lights = new RoomLights({ client: () => options.client(), room: () => options.room, file });
    return { lights, home, file, options, dir };
}
const ROOM = ['light.lounge_ceiling', 'light.lounge_lamp', 'light.lounge_plug_lamp', 'light.lounge_strip'];

test('room lights: brighten touches only the chosen room\'s safe lights, then restore puts each back exactly', async t => {
    const c = await setup(t);
    assert.equal(c.lights.available(), true); assert.equal(c.lights.pending, false);
    const before = Object.fromEntries(c.home.states.map(s => [s.entity_id, JSON.stringify(s)]));
    assert.equal(await c.lights.brighten(), 'brightened');
    assert.equal(c.lights.pending, true);
    assert.deepEqual(c.home.calls.map(call => call.entity_id).sort(), ROOM, 'not the kitchen, the excluded light, the aquarium, the unavailable one, a switch or a lock');
    assert.ok(c.home.calls.every(call => call.domain === 'light' && call.service === 'turn_on'));
    assert.deepEqual(c.home.calls.find(call => call.entity_id === 'light.lounge_lamp'), { domain: 'light', service: 'turn_on', entity_id: 'light.lounge_lamp', brightness: 255, color_temp_kelvin: 4000 });
    assert.deepEqual(c.home.calls.find(call => call.entity_id === 'light.lounge_plug_lamp'), { domain: 'light', service: 'turn_on', entity_id: 'light.lounge_plug_lamp' }, 'an on/off light is only switched on');
    assert.equal(c.home.state('light.lounge_ceiling').state, 'on');
    assertPrivateFile(c.file); // the way back is on disk, owner-only
    assert.doesNotMatch(await fs.readFile(c.file, 'utf8'), new RegExp(TOKEN));
    assert.equal(await c.lights.brighten(), 'brightened', 'asking twice does not snapshot the brightened state');
    assert.equal(c.home.calls.length, 4);
    assert.equal(await c.lights.restore(), 'restored');
    assert.deepEqual(c.home.state('light.lounge_lamp'), { state: 'on', brightness: 64, mode: 'xy', kelvin: 4000, xy: [0.5, 0.4] }, 'colour comes back by the mode it was in');
    assert.deepEqual(c.home.calls.filter(call => call.entity_id === 'light.lounge_lamp').at(-1), { domain: 'light', service: 'turn_on', entity_id: 'light.lounge_lamp', brightness: 64, xy_color: [0.5, 0.4] });
    assert.deepEqual(c.home.calls.filter(call => call.entity_id === 'light.lounge_strip').at(-1), { domain: 'light', service: 'turn_on', entity_id: 'light.lounge_strip', brightness: 200, color_temp_kelvin: 2700 });
    assert.equal(c.home.state('light.lounge_ceiling').state, 'off', 'a light that was off is off again');
    assert.deepEqual(c.home.calls.filter(call => call.entity_id === 'light.lounge_ceiling').at(-1), { domain: 'light', service: 'turn_off', entity_id: 'light.lounge_ceiling' });
    for (const id of ['light.kitchen_spots', 'light.lounge_aquarium', 'light.lounge_secret', 'switch.lounge_heater', 'lock.front_door']) assert.equal(JSON.stringify(c.home.states.find(s => s.entity_id === id)), before[id], id);
    assert.equal(c.lights.pending, false); assert.equal(fsSync.existsSync(c.file), false);
    const count = c.home.calls.length;
    assert.equal(await c.lights.restore(), 'nothing'); assert.equal(c.home.calls.length, count, 'restore is safe to repeat');
});

test('room lights: no room, no Home Assistant, an empty room or an unreachable hub change nothing', async t => {
    const none = await setup(t, { room: '' });
    assert.equal(none.lights.available(), false); assert.equal(await none.lights.brighten(), 'none'); assert.equal(none.home.calls.length, 0);
    const unset = await setup(t); unset.options.client = () => null;
    assert.equal(unset.lights.available(), false); assert.equal(await unset.lights.brighten(), 'none');
    assert.deepEqual(await unset.lights.rooms(), { configured: false, rooms: [] });
    const throwing = await setup(t); throwing.options.client = () => { throw new Error('config-invalid'); };
    assert.equal(throwing.lights.available(), false);
    const empty = await setup(t, { room: 'Attic' });
    assert.equal(await empty.lights.brighten(), 'none'); assert.equal(empty.home.calls.length, 0); assert.equal(fsSync.existsSync(empty.file), false);
    const down = await setup(t); down.options.client = () => new HomeAssistant({ url: 'http://192.168.1.21:8123', token: TOKEN, fetchImpl: async () => { throw new Error('offline'); } });
    assert.equal(await down.lights.brighten(), 'none'); assert.equal(down.lights.pending, false);
    assert.deepEqual(await down.lights.rooms(), { configured: true, rooms: [], unreachable: true });
    const all = await setup(t);
    assert.deepEqual(await all.lights.rooms(), { configured: true, rooms: ['Kitchen', 'Lounge'] }, 'only rooms with a light Nodie may change');
});

test('room lights: a failed restore is kept and retried; a crash is put right at the next start', async t => {
    let refuse = true;
    const home = fakeHome({ fail: call => refuse && call.entity_id === 'light.lounge_strip' && call.brightness === 200 });
    const c = await setup(t, { home });
    await c.lights.brighten();
    assert.equal(await c.lights.restore(), 'failed');
    assert.equal(c.lights.pending, true);
    assert.deepEqual(JSON.parse(await fs.readFile(c.file, 'utf8')).lights.map(l => l.id), ['light.lounge_strip'], 'only what is still wrong is kept');
    assert.equal(home.calls.filter(call => call.entity_id === 'light.lounge_strip' && call.brightness === 200).length, 2, 'tried twice');
    refuse = false;
    assert.equal(await c.lights.restore(), 'restored');
    assert.equal(home.state('light.lounge_strip').brightness, 200); assert.equal(fsSync.existsSync(c.file), false);
    // Killed between brighten and restore: a new process finds the file.
    await c.lights.brighten();
    assert.equal(home.state('light.lounge_ceiling').state, 'on');
    const next = new RoomLights({ client: () => home.ha, room: () => 'Lounge', file: c.file });
    assert.equal(next.pending, false);
    assert.equal(await next.recover(), 'restored');
    assert.equal(home.state('light.lounge_ceiling').state, 'off'); assert.equal(home.state('light.lounge_lamp').brightness, 64);
    assert.equal(fsSync.existsSync(c.file), false);
    assert.equal(await next.recover(), 'nothing');
    // A tampered file can never aim a service call at anything but a light.
    await fs.writeFile(c.file, JSON.stringify({ lights: [{ id: 'lock.front_door', on: false }] }));
    const count = home.calls.length;
    assert.equal(await new RoomLights({ client: () => home.ha, room: () => 'Lounge', file: c.file }).recover(), 'nothing');
    assert.equal(home.calls.length, count); assert.equal(fsSync.existsSync(c.file), false);
    // Nothing could be changed at all: nothing is left pending.
    const dead = await setup(t, { home: fakeHome({ fail: () => true }) });
    assert.equal(await dead.lights.brighten(), 'none');
});

test('room lights: snapshots keep only what can be sent back', () => {
    assert.deepEqual(snapshot({ id: 'light.a', state: 'off', attributes: { brightness: 9 } }), { id: 'light.a', on: false });
    assert.deepEqual(snapshot({ id: 'light.a', state: 'on', attributes: { brightness: 127.6, color_mode: 'hs', hs_color: [10, 20], rgb_color: [1, 2, 3], effect: 'None' } }), { id: 'light.a', on: true, brightness: 128, colour: ['hs_color', [10, 20]] });
    assert.deepEqual(snapshot({ id: 'light.a', state: 'on', attributes: { color_mode: 'rgb', rgb_color: [1, 2, 'x'] } }), { id: 'light.a', on: true }, 'a malformed colour is dropped');
    assert.deepEqual(restoreCall({ id: 'light.a', on: true, brightness: 128, colour: ['hs_color', [10, 20]], effect: 'colorloop' }), ['turn_on', { entity_id: 'light.a', brightness: 128, hs_color: [10, 20], effect: 'colorloop' }]);
    assert.deepEqual(brightenCall({ id: 'light.a', attributes: { supported_color_modes: ['brightness'] } }), ['turn_on', { entity_id: 'light.a', brightness: 255 }]);
    assert.ok(MAX_LIGHTS <= 12);
});

// ---- the enrolment session and the lights ------------------------------------------------
const fv = i => { const v = Array(128).fill(0); v[i] = 1; return v; };
const face = extra => ({ box: [560, 260, 160, 180], vector: fv(0), sharpness: 200, brightness: 120, contrast: 45, landmarks: [600, 320, 680, 320, 640, 360, 610, 400, 670, 400], ...extra });
const frame = (faces = [], skipped = []) => ({ model: FACE_MODEL, size: [1280, 720], faces, skipped });
function session(lights) {
    const state = { now: 1000, frames: [], closed: 0 };
    const store = { status: async () => ({ enabled: false, profiles: [] }) };
    const enrolment = new Enrolment({ faceStore: store, speakerStore: store, people: {}, lights, now: () => state.now, closeFace: () => { state.closed++; }, diarize: async () => ({}),
        analyseFace: async () => { state.now += 800; const next = state.frames.shift(); if (next instanceof Error) throw next; return next; } });
    return { enrolment, state };
}
const fakeLights = ({ available = true, result = 'brightened' } = {}) => { const log = []; return { log, available: () => available, brighten: async () => { log.push('brighten'); return result; }, restore: async () => { log.push('restore'); return 'restored'; } }; };
const jpeg = new Uint8Array(200), settle = () => new Promise(resolve => setImmediate(resolve));

test('a dark face is named as dark, not as "hold still", and a lit one is usable', () => {
    const code = f => assessFace(f, { samples: [] }, 1000);
    assert.equal(code(frame([face({ brightness: LIMITS.dark - 1 })])).code, 'dark');
    assert.equal(code(frame([face({ contrast: LIMITS.flat - 1 })])).code, 'dark', 'flat, detail-free light counts too');
    assert.equal(code(frame([], [{ box: [560, 260, 160, 180], reason: 'blurry', brightness: 20, contrast: 8 }])).code, 'dark', 'a dark face the worker found too soft');
    assert.equal(code(frame([], [{ box: [560, 260, 160, 180], reason: 'blurry', brightness: 130, contrast: 40 }])).code, 'hold-still');
    assert.equal(code(frame([face({ brightness: undefined, contrast: undefined })])).code, 'hold-still', 'an older worker without the fields is not blocked');
    assert.equal(code(frame([face({ w: 1, box: [560, 260, 60, 70], brightness: 10 })])).code, 'closer', 'too far away is said first');
    const good = code(frame([face()]));
    assert.deepEqual([good.code, good.usable], ['hold-still', true], 'a good face waiting to be steady is usable');
    for (const bad of [frame(), frame([face({ brightness: 10 })]), frame([face({ box: [60, 260, 160, 180] })]), frame([face(), face({ box: [900, 260, 160, 180] })])]) assert.ok(!code(bad).usable);
});

test('the outline is green only while a usable face is inside it', () => {
    assert.equal(flow.outlineState(null), 'neutral');
    assert.equal(flow.outlineState({ state: 'ready', code: 'closer', usable: false }), 'neutral');
    assert.equal(flow.outlineState({ state: 'ready', code: 'dark', usable: false, lights: 'brightening' }), 'neutral');
    assert.equal(flow.outlineState({ state: 'busy', usable: true }), 'neutral', 'nothing is claimed from a frame that was not analysed');
    assert.equal(flow.outlineState({ state: 'ready', code: 'turn', usable: true }), 'good');
    assert.equal(flow.outlineState({ state: 'ready', code: 'captured', usable: true }), 'good');
    assert.equal(flow.outlineState({ state: 'ready', code: 'done', done: true }), 'good');
    assert.equal(flow.faceGuidance({ code: 'dark', lights: 'brightening' }), 'It’s a bit dark — I’m turning the lights up');
    assert.match(flow.faceGuidance({ code: 'dark', lights: 'brightened' }), /Still a bit dark/);
    assert.match(flow.faceGuidance({ code: 'dark', lights: 'none' }), /could you turn a light on/);
    assert.match(flow.faceGuidance({ code: 'dark' }), /could you turn a light on/);
    assert.equal(flow.faceGuidance({ code: 'closer' }), 'Move a little closer', 'the existing prompts stay');
    const fsText = fsSync.readFileSync('modules/enrolment-overlay.js', 'utf8'), css = fsSync.readFileSync('enrolment.css', 'utf8');
    assert.match(fsText, /this\.disc\.dataset\.outline = this\.flow\.outlineState\(reply\);/);
    assert.match(fsText, /class: 'enrol-view', 'data-outline': 'neutral'/);
    assert.match(css, /#enrolment \.enrol-face-line \{ stroke: #fff;/);
    assert.match(css, /\.enrol-view\[data-outline="good"\] \.enrol-face-line \{ stroke: var\(--enrol-good\); \}/);
    assert.doesNotMatch(css.match(/[^{}]*enrol-face-line[^{}]*\{[^}]*\}/g).join(''), /box-shadow|filter|glow/, 'a plain line: no glow');
});

test('enrolment turns the lights up once for a dark face and always puts them back', async () => {
    const dark = () => frame([face({ brightness: 20 })]);
    const good = (turn = 0) => frame([face({ landmarks: [600, 320, 680, 320, 640 + turn * 80, 360, 610, 400, 670, 400] })]);
    const begin = async (lights, mode = 'both') => { const c = session(lights); const { token } = await c.enrolment.begin(mode); c.enrolment.consent(token); return { ...c, token }; };
    const frames = async (c, ...list) => { const replies = []; for (const f of list) { c.state.frames.push(f); replies.push(await c.enrolment.faceFrame(c.token, jpeg)); await settle(); } return replies; };

    // Finished normally.
    let lights = fakeLights(), c = await begin(lights);
    let replies = await frames(c, good(), dark(), dark());
    assert.deepEqual(replies.map(r => [r.code, r.lights]), [['hold-still', null], ['dark', 'brightening'], ['dark', 'brightened']]);
    assert.deepEqual(lights.log, ['brighten'], 'once, however many dark frames follow');
    assert.ok(!replies[1].usable);
    replies = await frames(c, good(), good(), good(.2), good(.2), good(-.2), good(-.2), good(), good());
    assert.equal(replies.at(-1).done, true);
    assert.deepEqual(lights.log, ['brighten', 'restore'], 'put back as soon as the face step is finished');
    c.enrolment.cancel(); await settle();
    assert.deepEqual(lights.log, ['brighten', 'restore'], 'and not a second time');

    // Back / cancel, the idle timer, a new session, skipping the face, a broken helper.
    for (const [name, end] of [
        ['Back', async c => { c.enrolment.cancel(); }],
        ['timeout', async c => { c.enrolment.expire(); }],
        ['starting again', async c => { await c.enrolment.begin('both'); }],
        ['skip', async c => { c.enrolment.skip(c.token, 'face'); }],
        ['error', async c => { await frames(c, Error('spawn ENOENT'), Error('spawn ENOENT'), Error('spawn ENOENT')); }]
    ]) {
        lights = fakeLights(); c = await begin(lights);
        await frames(c, dark());
        assert.deepEqual(lights.log, ['brighten'], name);
        await end(c); await settle();
        assert.deepEqual(lights.log, ['brighten', 'restore'], `${name} puts the lights back`);
    }
    // Closed while Home Assistant was still answering: the restore is queued behind the change.
    let release; const slow = { log: [], available: () => true, brighten: () => { slow.log.push('brighten'); return new Promise(resolve => { release = () => resolve('brightened'); }); }, restore: async () => { slow.log.push('restore'); } };
    c = await begin(slow); await frames(c, dark()); c.enrolment.cancel(); release(); await settle();
    assert.deepEqual(slow.log, ['brighten', 'restore']);

    // No room chosen, or no lights there: the person is asked, and nothing is restored.
    for (const options of [{ available: false }, { result: 'none' }]) {
        lights = fakeLights(options); c = await begin(lights);
        replies = await frames(c, dark(), dark());
        assert.equal(replies.at(-1).lights, 'none');
        c.enrolment.cancel(); await settle();
        assert.ok(lights.log.filter(x => x === 'brighten').length <= 1);
    }
    c = await begin(null); replies = await frames(c, dark());
    assert.deepEqual([replies[0].code, replies[0].lights], ['dark', 'none'], 'without the lights helper the guide only asks');
    c.enrolment.cancel();
    // A helper that throws never breaks the guide.
    c = await begin({ available: () => { throw new Error('x'); }, brighten: async () => { throw new Error('x'); }, restore: () => { throw new Error('x'); } });
    assert.equal((await frames(c, dark()))[0].lights, 'none'); c.enrolment.cancel();
    // A face that was never dark never touches a light.
    lights = fakeLights(); c = await begin(lights); await frames(c, good(), good()); c.enrolment.cancel(); await settle();
    assert.deepEqual(lights.log, []);
});

test('the room is a setting: stored, validated, offered in Settings and wired to quit and start-up', () => {
    assert.equal(schema.normalize({}).NODIE_ROOM, '');
    assert.equal(schema.normalize({ room: ' Lounge ' }).NODIE_ROOM, 'Lounge');
    assert.equal(schema.aliases.NODIE_ROOM, 'room');
    assert.doesNotThrow(() => schema.validateSettingsPatch({ NODIE_ROOM: 'Living room' }));
    assert.doesNotThrow(() => schema.validateSettingsPatch({ NODIE_ROOM: '' }));
    for (const bad of [5, 'x'.repeat(61), 'Lounge\n', '<b>', null]) assert.throws(() => schema.validateSettingsPatch({ NODIE_ROOM: bad }), /Invalid room/);
    const html = fsSync.readFileSync('settings.html', 'utf8'), js = fsSync.readFileSync('settings.js', 'utf8'), tv = fsSync.readFileSync('modules/settings-tv.js', 'utf8'), main = fsSync.readFileSync('main.js', 'utf8'), preload = fsSync.readFileSync('preload.js', 'utf8');
    assert.match(html, /<h3><label for="room">Which room is Nodie in\?<\/label><\/h3>/);
    assert.match(html, /<select id="room" data-title="Which room is Nodie in\?">\s*<option value="">Not set/);
    assert.ok(html.indexOf('id="room"') > html.indexOf('id="sec-people"') && html.indexOf('id="room"') < html.indexOf('id="sec-appearance"'), 'in the People section');
    assert.match(tv, /room: 'NODIE_ROOM'/, 'the TV layout saves it like every other choice');
    assert.match(js, /NODIE_ROOM: el\('room'\)\.value/);
    assert.match(js, /make\('option', \{ value: name, textContent: name \}\)/, 'room names are text, never markup');
    assert.match(preload, /roomOptions:\(\)=>ipcRenderer\.invoke\('room-options'\)/);
    assert.match(main, /handle\('room-options', async \(\) => \(\{ \.\.\.\(await roomLights\.rooms\(\)\), room: config\(\)\.NODIE_ROOM \|\| '' \}\), true\);/, 'Settings only');
    assert.match(main, /void roomLights\.recover\(\);/);
    assert.match(main, /roomLights\.pending \? Promise\.race\(\[roomLights\.restore\(\), new Promise\(resolve => setTimeout\(resolve, 6000\)\)\]\)/, 'quitting waits, briefly, for the lights');
    assert.match(main, /client: \(\) => voice\.homeAssistant\?\.client\(\)/, 'the Home Assistant skill\'s own client and private config');
    const worker = fsSync.readFileSync('recognition/face_frame.py', 'utf8');
    assert.match(worker, /light = \{'brightness': round\(float\(gray\.mean\(\)\), 1\), 'contrast': round\(float\(gray\.std\(\)\), 1\)\}/);
});
