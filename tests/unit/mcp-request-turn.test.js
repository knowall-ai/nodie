/**
 * Unmute bridges are one persistent process per session, so the authorising turn comes with each
 * tools/call request (params._meta.nodieTurn, prepare_mcp_manager.py), not from the environment
 * fixed at spawn (tests/test_mcp_turn.py runs the real upstream manager against a real bridge).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const kit = require('../../unmute-service/kit/index.cjs');
const { createMemoryServer } = require('../../unmute-service/reverie-bridge.cjs');

const turnJson = (utterance, at = Date.now() / 1000) => JSON.stringify({ utterance, at, previousUser: '', previousAssistant: '' });
const request = (meta, args = {}) => ({ params: { name: 'x', arguments: args, ...(meta === undefined ? {} : { _meta: meta }) } });

test('requestTurn: the request\'s own turn, never the environment once the manager sends the key', () => {
    const env = { NODIE_HA_TURN: turnJson('frozen at spawn') };
    assert.equal(kit.requestTurn(request({ nodieTurn: turnJson('this question') }), env).utterance, 'this question');
    assert.equal(kit.requestTurn(request({ nodieTurn: null }), env), null, 'no turn for this session: none, not the stale one');
    assert.equal(kit.requestTurn(request({ nodieTurn: turnJson('old', Date.now() / 1000 - 120) }), env), null, 'stale');
    assert.equal(kit.requestTurn(request({ nodieTurn: '{not json' }), env), null);
    assert.equal(kit.requestTurn(request(undefined), env).utterance, 'frozen at spawn', 'a bridge started per call (local voice) reads its environment');
    // The model's arguments are not the request's _meta.
    assert.equal(kit.requestTurn(request(undefined, { _meta: { nodieTurn: turnJson('from the model') } }), {}), null);
});

test('createMcpServer passes each call its own turn', async () => {
    const seen = [];
    const host = { id: 'echo', tools: [], call: async (name, args, ctx) => { seen.push(ctx.turn?.utterance ?? null); return { status: 'ok' }; } };
    const server = kit.createMcpServer(host);
    const handler = server._requestHandlers.get('tools/call');
    for (const meta of [{ nodieTurn: turnJson('first') }, { nodieTurn: turnJson('second') }, { nodieTurn: null }])
        await handler({ method: 'tools/call', params: { name: 'echo', arguments: {}, _meta: meta } }, {});
    assert.deepEqual(seen, ['first', 'second', null]);
});

test('Reverie save authorisation reads the request\'s turn', async () => {
    const turns = [];
    const server = createMemoryServer(async () => ({ callTool: async () => ({ content: [{ type: 'text', text: '{"memories":[]}' }] }) }), { authorizeSave: async (args, req) => { turns.push(kit.requestTurn(req, {})?.utterance ?? null); return false; } });
    const handler = server._requestHandlers.get('tools/call');
    const args = { name: 'Sam', label: 'Preference', fact: 'Likes tea' };
    await handler({ method: 'tools/call', params: { name: 'save_memory', arguments: args, _meta: { nodieTurn: turnJson('remember that I like tea') } } }, {});
    assert.deepEqual(turns, ['remember that I like tea']);
});
