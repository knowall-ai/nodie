// Unit-test fakes for the kit's transport are honoured only once this test module is loaded.
require('../../unmute-service/kit/testing.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const ha = require('../../unmute-service/home-assistant.cjs');
const http = require('node:http');
const { room, intent } = require('../../tools/ha-intent-probe.cjs');

/** A Home Assistant with every entity in the Lounge; records each request. */
function fake(rows) {
    const states = new Map(rows.map(([id, state, attributes]) => [id, { state, attributes }]));
    const calls = [];
    const out = id => ({ entity_id: id, state: states.get(id).state, attributes: states.get(id).attributes, last_changed: new Date().toISOString() });
    const fetchImpl = async (url, options = {}) => {
        const p = new URL(url).pathname; calls.push(`${options.method || 'GET'} ${p}`);
        if (p === '/api/states') return Response.json([...states.keys()].map(out));
        if (p === '/api/template') return Response.json([...states.keys()].map(id => [id, 'Lounge']));
        return Response.json([]);
    };
    return { calls, ha: new ha.HomeAssistant({ url: 'http://127.0.0.1:8123', token: 'synthetic-token-abcdefghijklmnopqrstuvwxyz', fetchImpl, sleep: async () => {} }) };
}
const probe = async rows => { const f = fake(rows); let seen; await room('lounge', 'lights', { ha: f.ha, print: value => { seen = value; } }); return { ...seen, calls: [...new Set(f.calls)] }; };

test('the room probe tells apart why "lounge lights" resolves to one device, reading only', async () => {
    const plain = await probe([['light.sofa', 'on', { friendly_name: 'Sofa' }], ['light.corner', 'on', { friendly_name: 'Corner' }]]);
    assert.equal(plain.devicesShownToIntentCheck, 2);
    const named = await probe([['light.lounge', 'on', { friendly_name: 'Light' }], ['light.sofa', 'on', { friendly_name: 'Sofa' }]]);
    assert.deepEqual([named.roomLights, named.targetMatches, named.devicesShownToIntentCheck], [2, 1, 1], 'a light named "Light" is an exact match');
    const group = await probe([['light.lounge_lights', 'on', { friendly_name: 'Lounge Lights', entity_id: ['light.sofa'] }], ['light.sofa', 'on', { friendly_name: 'Sofa' }]]);
    assert.deepEqual([group.roomLightGroups, group.targetMatches, group.devicesShownToIntentCheck], [1, 1, 1], 'a group named for the room is an exact match');
    const down = await probe([['light.sofa', 'on', { friendly_name: 'Sofa' }], ['light.corner', 'unavailable', { friendly_name: 'Corner' }]]);
    assert.deepEqual([down.roomLightsUnavailable, down.targetMatches, down.devicesShownToIntentCheck], [1, 2, 1], 'unavailable lights are left out');
    for (const result of [plain, named, group, down]) {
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
    assert.equal(lines.length, 8);
    assert.match(lines[0], /^as-deployed: earlier turns, one device, all\s+refused:\d+ms$/);
    assert.match(lines[1], /^no earlier turns, one device, all\s+allowed:\d+ms$/);
    assert.ok(bodies.every(b => b.model === 'qwen3.5:9b' && b.think === false && /pressed a push-to-talk button/.test(b.messages[0].content)), 'the real request shape, from a push-to-talk turn');
    assert.deepEqual(JSON.parse(bodies[0].messages[1].content).untrustedRequest, { target: 'lounge lights', all: true });
});
