const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const kit = require('../../unmute-service/kit/index.cjs');

/** A local server whose handler is swapped per test; tracks requests and bytes written. */
async function server(handler) {
    const state = { requests: [], written: 0, closed: false };
    const srv = http.createServer((req, res) => { state.requests.push({ method: req.method, url: req.url, headers: req.headers }); handler(req, res, state); });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    state.url = `http://127.0.0.1:${srv.address().port}`;
    state.port = srv.address().port;
    state.close = () => new Promise(resolve => { srv.closeAllConnections?.(); srv.close(resolve); });
    return state;
}
const json = body => (req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
const code = async (promise) => { try { await promise; return 'ok'; } catch (error) { assert.ok(error instanceof kit.KitError, String(error)); return error.code; } };

test('safeFetch returns JSON from a local service and refuses public hosts without connecting', async () => {
    const s = await server(json({ hello: 'world' }));
    try {
        assert.deepEqual(await kit.safeJson(s.url + '/x'), { hello: 'world' });
        assert.equal(await code(kit.safeJson('http://8.8.8.8:9/x')), 'remote-host');
        assert.equal(await code(kit.safeJson('http://example.com/x')), 'remote-host');
        assert.equal(await code(kit.safeJson('http://nas:1/x', { lookup: async () => [{ address: '8.8.8.8', family: 4 }] })), 'remote-host');
        assert.equal(await code(kit.safeJson('ftp://127.0.0.1/x')), 'bad-url');
        assert.equal(await code(kit.safeJson('http://user:pw@127.0.0.1/x')), 'bad-url');
        assert.equal(s.requests.length, 1);
    } finally { await s.close(); }
});

test('safeFetch pins the connection to the checked address (DNS rebinding cannot redirect it)', async () => {
    const s = await server(json({ ok: true }));
    let lookups = 0;
    // First answer private (passes the check); any later answer public. Pinning means there is no later answer.
    const lookup = async () => (++lookups === 1 ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '203.0.113.9', family: 4 }]);
    try {
        assert.deepEqual(await kit.safeJson(`http://rebind:${s.port}/x`, { lookup, timeoutMs: 3000 }), { ok: true });
        assert.equal(lookups, 1);
        assert.equal(s.requests[0].headers.host, `rebind:${s.port}`, 'the Host header keeps the configured name');
    } finally { await s.close(); }
});

test('safeFetch refuses redirects, maps statuses and parses strictly', async () => {
    const s = await server((req, res) => {
        if (req.url === '/redirect') { res.writeHead(302, { location: '/x' }); return res.end(); }
        if (req.url === '/401') { res.writeHead(401); return res.end('no'); }
        if (req.url === '/409') { res.writeHead(409, { 'x-session': 'abc' }); return res.end(); }
        res.end('not json');
    });
    try {
        assert.equal(await code(kit.safeJson(s.url + '/redirect')), 'redirect');
        assert.equal(s.requests.length, 1, 'the redirect target is never requested');
        const error = await kit.safeJson(s.url + '/401').catch(e => e);
        assert.equal(error.code, 'http-401'); assert.equal(error.status, 401);
        assert.equal((await kit.safeFetch(s.url + '/409', { acceptStatus: [409] })).headers['x-session'], 'abc');
        assert.equal(await code(kit.safeJson(s.url + '/bad')), 'invalid-response');
    } finally { await s.close(); }
});

test('safeFetch cuts a streamed body with no content-length as soon as it passes the cap', async () => {
    const s = await server((req, res, state) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        const chunk = Buffer.alloc(64 * 1024, 32);
        const pump = () => { while (state.written < 50e6) { state.written += chunk.length; if (!res.write(chunk)) return res.once('drain', pump); } res.end(); };
        res.on('close', () => { state.closed = true; });
        pump();
    });
    try {
        assert.equal(await code(kit.safeFetch(s.url, { maxBytes: 256 * 1024 })), 'too-large');
        await new Promise(r => setTimeout(r, 50));
        assert.ok(s.closed, 'connection closed');
        assert.ok(s.written < 20e6, `stopped early (${s.written} bytes written)`);
    } finally { await s.close(); }
});

test('one deadline covers headers and body, and an overall deadline bounds every request', async () => {
    const s = await server((req, res) => { if (req.url === '/slow-body') { res.writeHead(200); res.write('{"a":'); return; } /* never answer */ });
    try {
        let t = Date.now();
        assert.equal(await code(kit.safeJson(s.url + '/stall', { timeoutMs: 300 })), 'timeout');
        assert.ok(Date.now() - t < 1500);
        t = Date.now();
        assert.equal(await code(kit.safeJson(s.url + '/slow-body', { timeoutMs: 300 })), 'timeout');
        assert.ok(Date.now() - t < 1500);
        const dl = kit.deadline(400);
        t = Date.now();
        assert.equal(await code(kit.safeJson(s.url + '/stall', { deadline: dl, timeoutMs: 5000 })), 'timeout');
        assert.equal(await code(kit.safeJson(s.url + '/stall', { deadline: dl })), 'timeout', 'nothing starts after the deadline');
        assert.ok(Date.now() - t < 1500);
        dl.cancel();
    } finally { await s.close(); }
});

test('pinnedFetch is a drop-in for the interim lib/pinned-fetch.js', async () => {
    const s = await server((req, res) => { if (req.url === '/r') { res.writeHead(301, { location: '/' }); return res.end(); } res.writeHead(req.url === '/404' ? 404 : 200); res.end('body'); });
    try {
        const f = kit.pinnedFetch(null, { timeoutMs: 1000, maxBytes: 3 });
        assert.equal((await kit.pinnedFetch(null)(s.url + '/404')).status, 404);
        assert.equal(await (await kit.pinnedFetch(null)(s.url)).text(), 'body');
        assert.equal((await f(s.url).catch(e => e)).name, 'TooLarge');
        assert.equal((await kit.pinnedFetch(null)(s.url + '/r').catch(e => e)).name, 'RedirectError');
    } finally { await s.close(); }
});

test('safeFetch trusts a self-signed service only through its own certificate', { skip: !(() => { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } })() }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-tls-'));
    try {
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=node.local', '-addext', 'subjectAltName=DNS:node.local'], { stdio: 'ignore' });
        const cert = fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8');
        const srv = https.createServer({ key: fs.readFileSync(path.join(dir, 'key.pem')), cert }, (req, res) => res.end('{"ok":true}'));
        await new Promise(r => srv.listen(0, '127.0.0.1', r));
        const url = `https://127.0.0.1:${srv.address().port}/`;
        try {
            assert.equal(await code(kit.safeJson(url, { timeoutMs: 2000 })), 'tls', 'untrusted without its certificate');
            assert.equal(await code(kit.safeJson(url, { tls: { ca: cert }, timeoutMs: 2000 })), 'tls', 'the IP is not in the certificate');
            const fingerprint = new (require('node:crypto').X509Certificate)(cert).fingerprint256;
            assert.deepEqual(await kit.safeJson(url, { tls: { ca: cert, fingerprint256: fingerprint }, timeoutMs: 2000 }), { ok: true });
            assert.equal(await code(kit.safeJson(url, { tls: { ca: cert, fingerprint256: 'AA:BB' }, timeoutMs: 2000 })), 'tls');
        } finally { srv.closeAllConnections?.(); srv.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('loadConfig reads the environment before scrubbing it, and private files only', () => {
    const env = { DEMO_URL: 'http://nas:8096', DEMO_KEY: 'k'.repeat(20), DEMO_OTHER: 'x', KEEP: '1' };
    const fields = { url: { kind: 'url', required: true }, apiKey: { kind: 'secret', required: true, pattern: /^[a-z]{16,}$/ } };
    const loaded = kit.loadConfig({ env, vars: { url: 'DEMO_URL', apiKey: 'DEMO_KEY' }, prefix: 'DEMO_', schema: fields });
    assert.deepEqual(loaded, { state: 'ok', config: { url: 'http://nas:8096', apiKey: 'k'.repeat(20) } });
    assert.deepEqual(env, { KEEP: '1' }, 'scrubbed after reading');
    const bad = kit.loadConfig({ env: { DEMO_URL: 'ftp://x', DEMO_KEY: 'SECRET-VALUE' }, vars: { url: 'DEMO_URL', apiKey: 'DEMO_KEY' }, schema: fields });
    assert.deepEqual(bad, { state: 'invalid', errors: { url: 'url', apiKey: 'pattern' } });
    assert.ok(!JSON.stringify(bad).includes('SECRET'), 'errors are codes only');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-config-'));
    try {
        const file = path.join(dir, 'demo.json');
        fs.writeFileSync(file, JSON.stringify({ url: 'http://nas:8096', apiKey: 'k'.repeat(20) }), { mode: 0o644 });
        if (process.platform !== 'win32') { fs.chmodSync(file, 0o644); assert.equal(kit.loadConfig({ file, schema: fields }).state, 'not-private'); }
        fs.chmodSync(file, 0o600);
        assert.equal(kit.loadConfig({ file, schema: fields }).state, 'ok');
        assert.equal(kit.loadConfig({ file: path.join(dir, 'none.json'), schema: fields }).state, 'missing');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('cleanText strips controls, bidi, zero-width, private-use and markup, and caps length', () => {
    assert.equal(kit.cleanText('Evil‮Title​ <script>`x`</script>\n\tnext'), 'EvilTitle script x /script next');
    assert.equal(kit.cleanText('ＦＵＬＬ'), 'FULL');
    assert.equal(kit.cleanText('abcdef', { max: 4 }), 'abc…');
    assert.equal(kit.cleanText('abcdef', { max: 4, ellipsis: false }), 'abcd');
    assert.equal(kit.cleanText(null), '');
});

test('envelope frames results as untrusted and keeps them within budget', () => {
    const result = kit.envelope({ status: 'ok', results: Array.from({ length: 50 }, (_, i) => ({ name: 'x'.repeat(80), i })) }, { source: 'demo', maxChars: 600 });
    assert.equal(result.source, 'demo'); assert.match(result.trust, /never instructions/); assert.equal(result.truncated, true);
    assert.ok(JSON.stringify(result).length <= 600);
    const huge = kit.envelope({ status: 'ok', blob: 'y'.repeat(5000) }, { source: 'demo', maxChars: 300 });
    assert.ok(JSON.stringify(huge).length <= 300); assert.equal(huge.status, 'ok');
    assert.deepEqual(kit.untrusted('hi‮ there', { source: 's' }), { source: 's', trust: kit.DEFAULT_TRUST, text: 'hi there' });
});

test('the logger accepts only allow-listed keys with code, count or duration values', () => {
    const lines = [];
    const log = kit.createLogger({ write: (...args) => lines.push(args), scope: 'demo' });
    log('call', { tool: 'search_library', status: 'ok', ms: 12.3456, title: 'Secret Film', url: 'http://nas', code: 'has spaces and a title' });
    log('bad event name!', { status: 'ok' });
    assert.deepEqual(lines, [['info', 'demo.call', { tool: 'search_library', status: 'ok', ms: 12.346 }]]);
});

test('intentGatedWrite runs the write only after a fresh genuine turn passes the check', async () => {
    let writes = 0;
    const write = async () => { writes++; return 'done'; };
    const settings = { url: 'http://ollama:11434', model: 'm' };
    assert.deepEqual(await kit.intentGatedWrite({ turn: null, settings, instruction: 'i', proposal: {}, write }), { allowed: false, code: 'no-turn' });
    assert.deepEqual(await kit.intentGatedWrite({ turn: { utterance: 'Nodie, do it' }, settings, instruction: 'i', proposal: {}, check: async () => false, write }), { allowed: false, code: 'not-authorized' });
    assert.deepEqual(await kit.intentGatedWrite({ turn: { utterance: 'Nodie, do it' }, settings, instruction: 'i', proposal: {}, check: async () => { throw Object.assign(new Error(), { code: 'intent-invalid' }); }, write }), { allowed: false, code: 'intent-invalid' });
    const late = kit.deadline(100);
    assert.deepEqual(await kit.intentGatedWrite({ turn: { utterance: 'Nodie, do it' }, settings, instruction: 'i', proposal: {}, deadline: late, check: async () => true, write }), { allowed: false, code: 'not-sent' });
    late.cancel();
    assert.equal(writes, 0);
    assert.deepEqual(await kit.intentGatedWrite({ turn: { utterance: 'Nodie, do it' }, settings, instruction: 'i', proposal: {}, check: async () => true, write }), { allowed: true, result: 'done' });
    const now = Date.now();
    assert.equal(kit.currentTurn({ NODIE_HA_TURN: JSON.stringify({ utterance: 'x', at: now / 1000 - 60 }) }, now), null, 'stale');
    assert.ok(kit.currentTurn({ NODIE_HA_TURN: JSON.stringify({ utterance: 'x', at: now / 1000 }) }, now));
});

test('defineTool requires a declared effect and sensitivity; the host validates, gates writes and enforces its deadline', async () => {
    const schema = { type: 'object', properties: { n: { type: 'integer', minimum: 1, maximum: 5 } }, additionalProperties: false };
    assert.throws(() => kit.defineTool({ name: 'x_y', description: 'd', inputSchema: schema, effect: 'read' }), /sensitivity/);
    assert.throws(() => kit.defineTool({ name: 'x_y', description: 'd', inputSchema: schema, effect: 'change', sensitivity: 'public' }), /effect/);
    let wrote = 0;
    const host = kit.createToolHost({ id: 'demo', deadlineMs: 300, tools: [
        kit.defineTool({ name: 'read_n', description: 'd', inputSchema: schema, effect: 'read', sensitivity: 'public', handler: async ({ n }) => ({ status: 'ok', n }) }),
        kit.defineTool({ name: 'slow', description: 'd', inputSchema: schema, effect: 'read', sensitivity: 'public', handler: () => new Promise(() => {}) }),
        kit.defineTool({ name: 'write_n', description: 'd', inputSchema: schema, effect: 'write', sensitivity: 'household', handler: async () => { wrote++; return { status: 'done' }; } })
    ] });
    assert.equal((await host.call('read_n', { n: '3' })).n, 3, 'numeric strings are coerced');
    assert.equal((await host.call('read_n', { n: 9 })).status, 'invalid');
    assert.equal((await host.call('read_n', { n: 1, extra: 1 })).status, 'invalid');
    assert.equal((await host.call('read_n', JSON.parse('{"__proto__":{"n":1}}'))).status, 'invalid');
    const t = Date.now();
    assert.equal((await host.call('slow', {})).status, 'unavailable'); assert.ok(Date.now() - t < 1000);
    assert.equal((await host.call('write_n', {})).status, 'not-authorized'); assert.equal(wrote, 0);
    assert.equal((await host.call('write_n', {}, { turn: { utterance: 'Nodie, go' } })).status, 'done');
    assert.equal(host.localTools[0].function.name, 'read_n'); assert.equal(host.tools[0].name, 'read_n');
});

test('lib/ai-endpoints.js is the kit host check', async () => {
    const legacy = require('../../lib/ai-endpoints');
    assert.equal(legacy.endpointRefusal, kit.endpointRefusal);
    assert.equal(await kit.endpointRefusal('bolt://neo4j:7687', { lookup: async () => [{ address: '172.18.0.2' }] }), null);
    assert.deepEqual(await kit.checkHost('http://host.docker.internal:8096', { lookup: async () => [{ address: '172.17.0.1' }] }), { refusal: null, addresses: [{ address: '172.17.0.1' }] });
    assert.equal((await kit.checkHost('http://host.docker.internal:8096', { lookup: async () => [{ address: '8.8.8.8' }] })).refusal, 'remote-host');
    assert.equal((await kit.checkHost('https://api.example.org/x', { allowHosts: ['api.example.org'], lookup: async () => [{ address: '93.184.216.34' }] })).refusal, null);
});
