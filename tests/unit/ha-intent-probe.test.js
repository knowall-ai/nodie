// Unit-test fakes for the kit's transport are honoured only once this test module is loaded.
require('../../unmute-service/kit/testing.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const ha = require('../../unmute-service/home-assistant.cjs');
const http = require('node:http');
const { room, intent, wording, wordings } = require('../../tools/ha-intent-probe.cjs');
const core = require('../../unmute-service/home-assistant.cjs');

/** A Home Assistant with every entity in the Lounge; records each request. */
function fake(rows, areas) {
    const states = new Map(rows.map(([id, state, attributes]) => [id, { state, attributes }]));
    const calls = [];
    const out = id => ({ entity_id: id, state: states.get(id).state, attributes: states.get(id).attributes, last_changed: new Date().toISOString() });
    const fetchImpl = async (url, options = {}) => {
        const p = new URL(url).pathname; calls.push(`${options.method || 'GET'} ${p}`);
        if (p === '/api/states') return Response.json([...states.keys()].map(out));
        if (p === '/api/template') return Response.json(areas ? Object.entries(areas) : [...states.keys()].map(id => [id, 'Lounge']));
        return Response.json([]);
    };
    return { calls, ha: new ha.HomeAssistant({ url: 'http://127.0.0.1:8123', token: 'synthetic-token-abcdefghijklmnopqrstuvwxyz', fetchImpl, sleep: async () => {} }) };
}
const probe = async (rows, areas) => { const f = fake(rows, areas); let seen; await room('lounge', 'lights', { ha: f.ha, print: value => { seen = value; } }); return { ...seen, calls: [...new Set(f.calls)] }; };

test('the room probe tells apart why "lounge lights" resolves to one device, reading only', async () => {
    const plain = await probe([['light.sofa', 'on', { friendly_name: 'Sofa' }], ['light.corner', 'on', { friendly_name: 'Corner' }]]);
    assert.equal(plain.devicesShownToIntentCheck, 2);
    const named = await probe([['light.lounge', 'on', { friendly_name: 'Light' }], ['light.sofa', 'on', { friendly_name: 'Sofa' }]]);
    assert.deepEqual([named.roomLights, named.targetMatches, named.devicesShownToIntentCheck], [2, 1, 1], 'a light named "Light" is an exact match');
    const group = await probe([['light.lounge_lights', 'on', { friendly_name: 'Lounge Lights', entity_id: ['light.sofa'] }], ['light.sofa', 'on', { friendly_name: 'Sofa' }]]);
    assert.deepEqual([group.roomLightGroups, group.targetMatches, group.devicesShownToIntentCheck], [1, 1, 1], 'a group named for the room is an exact match');
    const down = await probe([['light.sofa', 'on', { friendly_name: 'Sofa' }], ['light.corner', 'unavailable', { friendly_name: 'Corner' }]]);
    assert.deepEqual([down.roomLightsUnavailable, down.targetMatches, down.devicesShownToIntentCheck], [1, 2, 1], 'unavailable lights are left out');
    assert.deepEqual([plain.matchedBy, plain.shownWithRoom], ['room', 2]);
    const roomless = await probe([['light.lounge_lamp', 'on', { friendly_name: 'Lounge Lamp' }]], {});
    assert.deepEqual([roomless.roomEntities, roomless.devicesShownToIntentCheck, roomless.matchedBy, roomless.shownWithRoom], [0, 1, 'name', 0], 'the TV: nothing in a lounge room, one roomless light by name');
    const elsewhere = await probe([['light.lounge_lamp', 'on', { friendly_name: 'Lounge Lamp' }]], { 'light.lounge_lamp': 'Living Room' });
    assert.deepEqual([elsewhere.roomEntities, elsewhere.matchedBy, elsewhere.shownWithRoom], [0, 'mixed', 1], 'or one light in a room with another name');
    for (const result of [plain, named, group, down, roomless, elsewhere]) {
        assert.equal(result.controlStatus, 'not-authorized');
        assert.deepEqual(result.calls, ['GET /api/states', 'POST /api/template'], 'only reads: nothing is ever sent to a device');
        assert.doesNotMatch(JSON.stringify(result), /sofa|corner|lounge/i, 'counts only');
    }
});

test('the intent probe sends the real intent-check request per variant and prints only decisions', async t => {
    const bodies = [];
    const server = http.createServer((req, res) => { let data = ''; req.on('data', c => { data += c; }); req.on('end', () => {
        const body = JSON.parse(data); bodies.push(body);
        const shown = JSON.parse(body.messages[1].content);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ message: { content: JSON.stringify({ allowed: !shown.previousAssistantMessage }) } }));
    }); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const lines = [], log = console.log;
    console.log = line => lines.push(String(line));
    try { await intent(`http://127.0.0.1:${server.address().port}`, 'qwen3.5:9b', 1); } finally { console.log = log; }
    assert.equal(lines.length, 13);
    // The fake refuses whenever earlier turns are shown; checkControlIntent no longer sends them after a statement.
    assert.match(lines[0], /^as-deployed: earlier turns, one device, all\s+allowed:\d+ms$/);
    assert.match(lines[1], /^no earlier turns, one device, all\s+allowed:\d+ms$/);
    assert.ok(bodies.every(b => b.model === 'qwen3.5:9b' && b.think === false && /pressed a push-to-talk button/.test(b.messages[0].content)), 'the real request shape, from a push-to-talk turn');
    assert.deepEqual(JSON.parse(bodies[0].messages[1].content).untrustedRequest, { target: 'lounge lights', all: true, matchedBy: 'room' });
    // The production shapes: one device found by name, roomless or in a room with another name.
    const production = bodies.slice(-5 * 1).map(b => JSON.parse(b.messages[1].content));
    assert.deepEqual(production.map(p => [p.untrustedDeviceNames[0], p.untrustedRequest.matchedBy, p.untrustedRequest.all]), [
        ['Lounge Lamp (light)', 'name', true], ['Lounge Lamp (light)', 'name', true], ['Lounge Lamp (light)', 'name', false],
        ['Lounge Lamp (light, Living Room)', 'mixed', true], ['Lounge Lamp (light, Living Room)', 'mixed', true]]);
    assert.match(lines[8], /^production: roomless, name, all\s+allowed:\d+ms$/);
});

test('the wording probe changes one thing at a time and keeps the controls', async () => {
    const w = wordings();
    assert.equal(w['current (master)'].instruction, core.intentInstruction);
    const before = w['before #216 (0331d66, c4465da)'].instruction;
    assert.doesNotMatch(before, /kind and room|untrustedRequest|matchedBy/, 'only the sentences #216 and #218 added are removed');
    assert.equal(core.intentInstruction.startsWith(before.replace(/ The supplied conversation.*$/, '')), true);
    assert.match(w['current, clause (a) includes push-to-talk'].instruction, /pressed to talk to her/);
    assert.match(w['before #216, clause (a) includes push-to-talk'].instruction, /pressed to talk to her/);
    assert.match(w['current, push-to-talk note first'].instruction, /^Trusted fact from the app/);
    const calls = [], lines = [];
    // A fake checker that allows only push-to-talk requests ("Turn the ...") for the action they name: the controls must come out right.
    const check = async ({ instruction, turn, proposal }) => { calls.push({ instruction, turn }); return turn.how === 'push-to-talk' && proposal.proposedAction.action === (/ off\.$/.test(turn.utterance) ? 'turn_off' : 'turn_on') && /^Turn the/.test(turn.utterance); };
    await wording('http://127.0.0.1:1', 'qwen3.5:9b', 1, { check, print: line => lines.push(line) });
    assert.equal(lines.length, 48, 'six wordings by eight cases');
    assert.ok(lines.filter(l => !/current, push-to-talk note first/.test(l)).every(l => / ok$/.test(l)), lines.join('\n'));
    assert.ok(calls.filter(c => /^Trusted fact/.test(c.instruction)).every(c => c.turn.how === undefined), 'the note is not added twice');
    assert.match(lines.find(l => /note first.*no name, no push-to-talk/.test(l)), /n\/a skipped/);
});
