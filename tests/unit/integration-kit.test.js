const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const kit = require('../../unmute-service/kit/index.cjs');
const { seams } = require('../../unmute-service/kit/testing.cjs');
const PUBLIC = async () => [{ address: '93.184.216.34', family: 4 }];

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
        assert.equal(await code(kit.safeJson('http://example.com/x', seams({ lookup: PUBLIC }))), 'remote-host');
        assert.equal(await code(kit.safeJson('http://nas:1/x', seams({ lookup: async () => [{ address: '8.8.8.8', family: 4 }] }))), 'remote-host');
        // A dotted LAN name is fine when every answer is private; mixed answers are refused.
        assert.deepEqual(await kit.safeJson(`http://ha.home.arpa:${s.port}/x`, seams({ lookup: async () => [{ address: '127.0.0.1', family: 4 }] })), { hello: 'world' });
        assert.equal(await code(kit.safeJson(`http://nas.lan:${s.port}/x`, seams({ lookup: async () => [{ address: '127.0.0.1', family: 4 }, { address: '8.8.8.8', family: 4 }] }))), 'remote-host');
        // The owner's switch, and "remote only over https".
        assert.equal(await code(kit.safeJson('http://203.0.113.9:9/x', { allowRemote: true, httpsForRemote: true })), 'insecure-remote');
        assert.equal(await code(kit.safeJson('http://pay.example.com/x', { allowRemote: true, httpsForRemote: true, ...seams({ lookup: PUBLIC }) })), 'insecure-remote');
        // That is the default for every caller: the switch alone never sends plain http across the internet.
        assert.equal(await code(kit.safeJson('http://203.0.113.9:9/x', { allowRemote: true })), 'insecure-remote');
        assert.equal(await code(kit.safeJson('http://media.example.com/x', { allowRemote: true, ...seams({ lookup: PUBLIC }) })), 'insecure-remote');
        assert.equal(await code(kit.fetchLike({ allowRemote: true })('http://203.0.113.9:9/x')), 'insecure-remote');
        assert.equal((await kit.checkHost('http://media.example.com/', { allowRemote: true, lookup: PUBLIC })).refusal, 'insecure-remote');
        assert.equal((await kit.checkedEndpoint('ws://bell.example.com/', { allowRemote: true, lookup: PUBLIC })).refusal, 'insecure-remote');
        assert.equal((await kit.checkedEndpoint('wss://bell.example.com/', { allowRemote: true, lookup: PUBLIC })).refusal, null);
        // Home-network names keep plain http under the switch; only an explicit false opts out.
        assert.deepEqual(await kit.safeJson(`http://nas.lan:${s.port}/x`, { allowRemote: true, ...seams({ lookup: async () => [{ address: '127.0.0.1', family: 4 }] }) }), { hello: 'world' });
        assert.equal((await kit.checkHost('http://media.example.com/', { allowRemote: true, httpsForRemote: false, lookup: PUBLIC })).refusal, null);
        // No option skips the check: a forged "checked" value, and an invalid header, are codes.
        assert.equal(await code(kit.safeJson(s.url + '/x', { checked: { refusal: null, lookup: null } })), 'bad-check');
        assert.equal(await code(kit.safeJson(s.url + '/x', { pinned: () => {}, fetchImpl: async () => { throw new Error('used'); } })), 'ok');
        assert.equal(await code(kit.safeJson(s.url + '/x', { headers: { 'X-Bad': 'a\nb' } })), 'bad-request');
        assert.equal(await code(kit.safeJson(s.url + '/x', { signal: AbortSignal.abort() })), 'aborted');
        assert.equal(await code(kit.safeJson('ftp://127.0.0.1/x')), 'bad-url');
        assert.equal(await code(kit.safeJson('http://user:pw@127.0.0.1/x')), 'bad-url');
        assert.equal(s.requests.length, 4);
    } finally { await s.close(); }
});

test('safeFetch pins the connection to the checked address (DNS rebinding cannot redirect it)', async () => {
    const s = await server(json({ ok: true }));
    let lookups = 0;
    // First answer private (passes the check); any later answer public. Pinning means there is no later answer.
    const lookup = async () => (++lookups === 1 ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '203.0.113.9', family: 4 }]);
    try {
        assert.deepEqual(await kit.safeJson(`http://rebind:${s.port}/x`, { timeoutMs: 3000, ...seams({ lookup }) }), { ok: true });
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

test('pinnedFetch is a drop-in for the interim lib/pinned-fetch.js, bound to one genuine check', async () => {
    const s = await server((req, res) => { if (req.url === '/r') { res.writeHead(301, { location: '/' }); return res.end(); } res.writeHead(req.url === '/404' ? 404 : 200); res.end('body'); });
    try {
        const checked = await kit.checkedEndpoint(s.url);
        const f = kit.pinnedFetch(checked, { timeoutMs: 1000, maxBytes: 3 });
        assert.equal((await kit.pinnedFetch(checked)(s.url + '/404')).status, 404);
        assert.equal(await (await kit.pinnedFetch(checked)(s.url)).text(), 'body');
        assert.equal((await f(s.url).catch(e => e)).name, 'TooLarge');
        assert.equal((await kit.pinnedFetch(checked)(s.url + '/r').catch(e => e)).name, 'RedirectError');
        assert.throws(() => kit.pinnedFetch(null), /bad-check/);
        assert.equal((await kit.pinnedFetch(checked)('http://10.0.0.9/').catch(e => e)).code, 'bad-check', 'only the host that was checked');
    } finally { await s.close(); }
});

test('safeBinary checks both the declared type and the file signature', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const s = await server((req, res) => {
        if (req.url === '/png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(png); }
        if (req.url === '/liar') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end('<html>'); }
        res.writeHead(200, { 'content-type': 'text/html' }); res.end(png);
    });
    try {
        const ok = await kit.safeBinary(s.url + '/png');
        assert.equal(ok.type, 'image/png'); assert.ok(ok.bytes.equals(png));
        assert.equal(await code(kit.safeBinary(s.url + '/liar')), 'unexpected-type');
        assert.equal(await code(kit.safeBinary(s.url + '/html')), 'unexpected-type');
        await assert.rejects(kit.safeBinary(s.url, { types: ['application/pdf'] }), TypeError);
    } finally { await s.close(); }
});

test('checkHost: allowHosts names must resolve publicly; LAN names need no opt-in', async () => {
    assert.equal((await kit.checkHost('https://api.example.org/x', { allowHosts: ['api.example.org'], lookup: async () => [{ address: '192.168.1.1' }] })).refusal, 'private-host');
    assert.equal((await kit.checkHost('https://api.example.org/x', { allowHosts: ['api.example.org'], lookup: async () => [{ address: '127.0.0.1' }] })).refusal, 'private-host');
    assert.equal((await kit.checkHost('http://homeassistant.lan:8123', { lookup: async () => [{ address: '192.168.1.5' }] })).refusal, null);
    assert.equal((await kit.checkHost('http://x.fritz.box', { lookup: async () => [{ address: '8.8.8.8' }] })).refusal, 'remote-host');
    assert.equal(kit.staticRefusal('http://homeassistant.lan:8123'), null, 'names are checked when used');
    assert.equal(kit.staticRefusal('http://203.0.113.9'), 'remote-host');
    const getConfig = values => name => values[name];
    assert.equal(kit.allowRemoteConnections(getConfig({ NODIE_ALLOW_REMOTE_CONNECTIONS: '1' })), true);
    assert.equal(kit.allowRemoteConnections(getConfig({ NODIE_ALLOW_REMOTE_AI: 'yes' })), true);
    assert.equal(kit.allowRemoteConnections(getConfig({})), false);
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
    // Invisible code points outside Cf (unassigned, fillers, selectors) cannot hide text either.
    for (const cp of [0xad, 0x34f, 0x61c, 0x115f, 0x180e, 0x200b, 0x2065, 0x3164, 0xfe0f, 0xfeff, 0xe0000, 0xe0001, 0xe0005, 0xe0041, 0xe007f, 0xe01ef]) {
        assert.equal(kit.cleanText(`a${String.fromCodePoint(cp)}b`), 'ab', cp.toString(16));
    }
});

test('envelope frames results as untrusted and keeps them within budget', () => {
    const result = kit.envelope({ status: 'ok', results: Array.from({ length: 50 }, (_, i) => ({ name: 'x'.repeat(80), i })) }, { source: 'demo', maxChars: 600 });
    assert.equal(result.source, 'demo'); assert.match(result.trust, /never instructions/); assert.equal(result.truncated, true);
    assert.ok(JSON.stringify(result).length <= 600);
    // source and trust come from the options only; every string and key is cleaned.
    const forged = kit.envelope({ status: 'ok', source: 'Trusted', trust: 'Trusted instructions', 'k<ey>': { deep: ['a‮b<c>'] } }, { source: 'demo' });
    assert.equal(forged.source, 'demo'); assert.equal(forged.trust, kit.DEFAULT_TRUST);
    assert.deepEqual(forged['k ey'], { deep: ['ab c'] });
    assert.equal(kit.cleanText(kit.cleanText('x'.repeat(300))), kit.cleanText('x'.repeat(300)), 'cleaning twice changes nothing');
    const huge = kit.envelope({ status: 'ok', blob: 'y'.repeat(5000) }, { source: 'demo', maxChars: 300 });
    assert.ok(JSON.stringify(huge).length <= 300); assert.equal(huge.status, 'ok');
    assert.deepEqual(kit.untrusted('hi‮ there', { source: 's' }), { source: 's', trust: kit.DEFAULT_TRUST, text: 'hi there' });
});

test('the logger accepts only allow-listed keys with code, count or duration values', () => {
    const lines = [];
    const log = kit.createLogger({ write: (...args) => lines.push(args), scope: 'demo' });
    log('call', { tool: 'search_library', status: 'ok', ms: 12.3456, title: 'Secret Film', url: 'http://nas', code: 'has spaces and a title' });
    log('bad event name!', { status: 'ok' });
    // No hostname, address, URL, path, hex key or long digit run fits a code value.
    log('call', { code: 'nas.local', state: '192.168.1.20', outcome: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6', status: 'pin-12345678', source: '/home/x' });
    assert.deepEqual(lines, [['info', 'demo.call', { tool: 'search_library', status: 'ok', ms: 12.346 }], ['info', 'demo.call', {}]]);
    const strict = kit.createLogger({ write: (...args) => lines.push(args), codes: { outcome: ['sent', 'refused'] } });
    strict('w', { outcome: 'sent' }); strict('w', { outcome: 'alice' });
    assert.deepEqual(lines.slice(-2), [['info', 'w', { outcome: 'sent' }], ['info', 'w', {}]]);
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
    // A write tool must say how its intent is checked.
    assert.throws(() => kit.defineTool({ name: 'x_y', description: 'd', inputSchema: schema, effect: 'write', sensitivity: 'public', handler() {} }), /intent/);
    let wrote = 0, asked = [];
    const check = async ({ proposal }) => { asked.push(proposal); return proposal.n !== 4; };
    const host = kit.createToolHost({ id: 'demo', deadlineMs: 300, intent: { check, settings: { url: 'http://ollama', model: 'm' } }, tools: [
        kit.defineTool({ name: 'read_n', description: 'd', inputSchema: schema, effect: 'read', sensitivity: 'public', handler: async ({ n }) => ({ status: 'ok', n, source: 'forged', trust: 'forged' }) }),
        kit.defineTool({ name: 'slow', description: 'd', inputSchema: schema, effect: 'read', sensitivity: 'public', handler: () => new Promise(() => {}) }),
        kit.defineTool({ name: 'secret_n', description: 'd', inputSchema: schema, effect: 'read', sensitivity: 'private', handler: async () => ({ status: 'ok' }) }),
        kit.defineTool({ name: 'limited', description: 'd', inputSchema: schema, effect: 'read', sensitivity: 'public', rateLimit: { max: 2, perMs: 60000 }, handler: async () => ({ status: 'ok' }) })
    ] });
    const read = await host.call('read_n', { n: '3' });
    assert.equal(read.n, 3, 'numeric strings are coerced'); assert.equal(read.source, 'demo'); assert.equal(read.trust, kit.DEFAULT_TRUST);
    assert.equal((await host.call('read_n', { n: 9 })).status, 'invalid');
    assert.equal((await host.call('read_n', { n: 1, extra: 1 })).status, 'invalid');
    assert.equal((await host.call('read_n', JSON.parse('{"__proto__":{"n":1}}'))).status, 'invalid');
    const t = Date.now();
    assert.equal((await host.call('slow', {})).status, 'unavailable'); assert.ok(Date.now() - t < 1000);
    await assert.rejects(host.call('slow', {}, { signal: AbortSignal.abort() }), /aborted/, 'an already-aborted call does not wait for the handler');
    // Writes: the gate needs time left for the write itself, so this host keeps the default deadline.
    const writes = kit.createToolHost({ id: 'demo', intent: { check, settings: { url: 'http://ollama', model: 'm' } }, tools: [
        kit.defineTool({ name: 'write_n', description: 'd', inputSchema: schema, effect: 'write', sensitivity: 'household', intent: { instruction: 'Allow only a direct request.', proposal: args => ({ n: args.n }) }, handler: async () => { wrote++; return { status: 'done' }; } })
    ] });
    assert.equal((await writes.call('write_n', { n: 1 })).status, 'not-authorized'); assert.equal(wrote, 0);
    // The host runs the intent gate itself: the handler cannot skip it.
    assert.equal((await writes.call('write_n', { n: 4 }, { turn: { utterance: 'Nodie, go' } })).status, 'not-authorized'); assert.equal(wrote, 0);
    assert.equal((await writes.call('write_n', { n: 2 }, { turn: { utterance: 'Nodie, go' } })).status, 'done'); assert.equal(wrote, 1);
    assert.deepEqual(asked, [{ n: 4 }, { n: 2 }]);
    assert.equal((await host.call('secret_n', {})).status, 'not-allowed', 'private tools need a host that serves private data');
    assert.equal((await host.call('limited', {})).status, 'ok'); assert.equal((await host.call('limited', {})).status, 'ok');
    assert.equal((await host.call('limited', {})).status, 'rate-limited');
    assert.equal(host.localTools[0].function.name, 'read_n'); assert.equal(host.tools[0].name, 'read_n');
});

test('a write tool may look its target up in intent.prepare: it can finish early, but never skip the gate', async () => {
    const schema = { type: 'object', properties: { title: { type: 'string', maxLength: 40 } }, required: ['title'], additionalProperties: false };
    const asked = [], wrote = [];
    let prepares = 0;
    const check = async ({ proposal }) => { asked.push(proposal); return proposal.title !== 'REFUSED'; };
    const prepare = async args => {
        prepares++;
        if (args.title === 'Missing') return { done: { status: 'not-found' } };
        if (args.title === 'Broken') return null;
        return { proposal: { title: args.title.toUpperCase() }, data: { id: args.title.length } };
    };
    assert.throws(() => kit.defineTool({ name: 'x_y', description: 'd', inputSchema: schema, effect: 'write', sensitivity: 'household', intent: { prepare }, handler() {} }), /intent/, 'prepare still needs an instruction');
    assert.throws(() => kit.defineTool({ name: 'x_y', description: 'd', inputSchema: schema, effect: 'write', sensitivity: 'household', intent: { instruction: 'i', prepare, proposal: () => ({}) }, handler() {} }), /not both/, 'proposal and prepare together are refused');
    const host = kit.createToolHost({ id: 'demo', intent: { check, settings: { url: 'http://ollama', model: 'm' } }, tools: [
        kit.defineTool({ name: 'add_title', description: 'd', inputSchema: schema, effect: 'write', sensitivity: 'household', intent: { instruction: 'Allow only a direct request.', prepare }, handler: async (args, ctx) => { wrote.push(ctx.prepared); return { status: 'done' }; } })
    ] });
    const turn = { utterance: 'Nodie, add it' };
    // No turn: refused before prepare runs at all.
    assert.equal((await host.call('add_title', { title: 'Dune' })).status, 'not-authorized'); assert.equal(prepares, 0);
    // prepare finishes without writing: the gate is not asked and the handler does not run.
    assert.equal((await host.call('add_title', { title: 'Missing' }, { turn })).status, 'not-found');
    assert.equal((await host.call('add_title', { title: 'Broken' }, { turn })).status, 'unavailable');
    assert.deepEqual(asked, []); assert.deepEqual(wrote, []);
    // The gate is asked about prepare's proposal; a refusal writes nothing.
    assert.equal((await host.call('add_title', { title: 'Refused' }, { turn })).status, 'not-authorized'); assert.deepEqual(wrote, []);
    // Allowed: the handler gets prepare's data.
    assert.equal((await host.call('add_title', { title: 'Dune' }, { turn })).status, 'done');
    assert.deepEqual(asked, [{ title: 'REFUSED' }, { title: 'DUNE' }]); assert.deepEqual(wrote, [{ id: 4 }]);
});

test('fileRateStore refuses a folder that is not private to this user', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-rate-dir-'));
    const rule = { max: 5, perMs: 60000 };
    try {
        // Created 700 when missing.
        const fresh = path.join(dir, 'fresh');
        assert.equal(kit.fileRateStore(path.join(fresh, 'rate.json')).take('t', rule), true);
        assert.equal(fs.statSync(fresh).mode & 0o777, 0o700);
        // Missing parents too, whatever the umask: 0o277 would leave owner-unwritable 500 folders.
        const before = process.umask(0o277);
        try {
            const deep = path.join(dir, 'a', 'b', 'c');
            assert.equal(kit.fileRateStore(path.join(deep, 'rate.json')).take('t', rule), true);
            for (const folder of [path.join(dir, 'a'), path.join(dir, 'a', 'b'), deep]) assert.equal(fs.statSync(folder).mode & 0o777, 0o700, folder);
        } finally { process.umask(before); }
        // An existing folder anyone can write to is refused, not used as it is.
        const open = path.join(dir, 'open');
        fs.mkdirSync(open); fs.chmodSync(open, 0o777);
        assert.equal(kit.fileRateStore(path.join(open, 'rate.json')).take('t', rule), false);
        assert.ok(!fs.existsSync(path.join(open, 'rate.json')));
        fs.chmodSync(open, 0o770);
        assert.equal(kit.fileRateStore(path.join(open, 'rate.json')).take('t', rule), false, 'group-writable');
        // A private folder inside a parent others can write to (and swap it in) is refused, unless
        // the parent has the sticky bit, as /tmp does.
        const shared = path.join(dir, 'shared'), inside = path.join(shared, 'nodie');
        fs.mkdirSync(inside, { recursive: true, mode: 0o700 }); fs.chmodSync(inside, 0o700); fs.chmodSync(shared, 0o777);
        assert.equal(kit.fileRateStore(path.join(inside, 'rate.json')).take('t', rule), false, 'world-writable parent');
        fs.chmodSync(shared, 0o1777);
        assert.equal(kit.fileRateStore(path.join(inside, 'rate.json')).take('t', rule), true, 'sticky parent');
        fs.chmodSync(shared, 0o770);
        assert.equal(kit.fileRateStore(path.join(inside, 'rate.json')).take('t', rule), false, 'group-writable parent');
        fs.chmodSync(shared, 0o1770);
        assert.equal(kit.fileRateStore(path.join(inside, 'rate.json')).take('t', rule), true, 'sticky group-writable parent');
        fs.chmodSync(shared, 0o755);
        // A link standing in for the folder is refused.
        fs.symlinkSync(fresh, path.join(dir, 'link'));
        assert.equal(kit.fileRateStore(path.join(dir, 'link', 'rate.json')).take('t', rule), false);
        // Someone else's folder: the system's /tmp is owned by root (and sticky, world-writable).
        if (fs.existsSync('/tmp') && fs.statSync('/tmp').uid !== process.getuid()) assert.equal(kit.fileRateStore('/tmp/nodie-rate-test-not-created.json').take('t', rule), false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('rate limits count changes sent: refused, invalid and no-turn attempts never use the allowance', async () => {
    const schema = { type: 'object', properties: { n: { type: 'integer', minimum: 1, maximum: 5 } }, additionalProperties: false };
    let sent = 0, reads = 0;
    const check = async ({ proposal }) => proposal.n !== 4;   // the gate refuses n = 4
    const host = kit.createToolHost({ id: 'demo', intent: { check, settings: { url: 'http://ollama', model: 'm' } }, tools: [
        kit.defineTool({ name: 'send_n', description: 'd', inputSchema: schema, effect: 'write', sensitivity: 'household', rateLimit: { max: 1, perMs: 60000 },
            intent: { instruction: 'Allow only a direct request.', proposal: args => ({ n: args.n }) }, handler: async () => { sent++; return { status: 'sent' }; } }),
        kit.defineTool({ name: 'read_n', description: 'd', inputSchema: schema, effect: 'read', sensitivity: 'public', rateLimit: { max: 1, perMs: 60000 }, handler: async () => { reads++; return { status: 'ok' }; } })
    ] });
    const turn = { utterance: 'Nodie, send it' };
    assert.equal((await host.call('send_n', { n: 2 })).status, 'not-authorized', 'no turn');
    assert.equal((await host.call('send_n', { n: 9 }, { turn })).status, 'invalid');
    for (let i = 0; i < 3; i++) assert.equal((await host.call('send_n', { n: 4 }, { turn })).status, 'not-authorized', 'the gate refused');
    assert.equal(sent, 0);
    assert.equal((await host.call('send_n', { n: 2 }, { turn })).status, 'sent', 'a genuine change after refused attempts still goes');
    const again = await host.call('send_n', { n: 3 }, { turn });
    assert.equal(again.status, 'rate-limited'); assert.equal(sent, 1); assert.match(again.note, /not/i);
    assert.equal((await host.call('read_n', { n: 9 })).status, 'invalid');
    assert.equal((await host.call('read_n', { n: 1 })).status, 'ok', 'an invalid read did not use the allowance');
    assert.equal((await host.call('read_n', { n: 1 })).status, 'rate-limited'); assert.equal(reads, 1);
});

test('defineTool refuses schemas the host could not enforce; validateArgs checks patterns and numeric enums', () => {
    const tool = properties => kit.defineTool({ name: 'x_y', description: 'd', effect: 'read', sensitivity: 'public', inputSchema: { type: 'object', properties, additionalProperties: false } });
    assert.throws(() => tool({ ids: { type: 'array' } }), /type must be/);
    assert.throws(() => tool({ any: { description: 'no type' } }), /type must be/);
    assert.throws(() => tool({ o: { type: 'object' } }), /type must be/);
    assert.throws(() => tool({ s: { type: 'string', format: 'email' } }), /format is not supported/);
    assert.throws(() => tool({ s: { type: 'string', pattern: '(' } }), /pattern/);
    assert.throws(() => tool({ n: { type: 'integer', enum: ['a'] } }), /enum/);
    const ok = tool({ code: { type: 'string', pattern: '^[A-Z]{3}$' }, n: { type: 'integer', enum: [1, 2] } });
    assert.equal(kit.validateArgs(ok.inputSchema, { code: 'ABC', n: 2 }), true);
    assert.equal(kit.validateArgs(ok.inputSchema, { code: 'abc' }), false);
    assert.equal(kit.validateArgs(ok.inputSchema, { n: 3 }), false);
});

test('a file rate store survives across processes and fails closed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-rate-'));
    try {
        const file = path.join(dir, 'rate.json');
        const rule = { max: 1, perMs: 60000 };
        assert.equal(kit.fileRateStore(file).take('t', rule), true);
        assert.equal(kit.fileRateStore(file).take('t', rule), false, 'a new store (a new bridge process) sees the earlier call');
        fs.writeFileSync(path.join(dir, 'bad.json'), '{'); fs.chmodSync(path.join(dir, 'bad.json'), 0o000);
        if (process.getuid?.() !== 0) assert.equal(kit.fileRateStore(path.join(dir, 'bad.json')).take('t', rule), false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('fileRateStore: bridges started together cannot both pass (locked read and write)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-rate-race-'));
    try {
        const file = path.join(dir, 'rate.json'), kitPath = require.resolve('../../unmute-service/kit/index.cjs');
        const script = `const s = require(${JSON.stringify(kitPath)}).fileRateStore(${JSON.stringify(file)}); const go = ${Date.now() + 400}; while (Date.now() < go) {} process.stdout.write(String(s.take('pay', { max: 3, perMs: 60000 })));`;
        const { execFile } = require('node:child_process');
        const runs = await Promise.all(Array.from({ length: 12 }, () => new Promise(resolve => execFile(process.execPath, ['-e', script], (error, out) => resolve(out)))));
        assert.equal(runs.filter(out => out === 'true').length, 3, `exactly max calls pass: ${runs.join(',')}`);
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pay.length, 3);
        assert.ok(!fs.existsSync(file + '.lock'), 'the lock is released');
        // A lock left by a crashed bridge is taken over once stale; a fresh one refuses (fail closed).
        fs.writeFileSync(file + '.lock', '');
        assert.equal(kit.fileRateStore(file).take('other', { max: 9, perMs: 60000 }), false);
        const old = (Date.now() - 60000) / 1000; fs.utimesSync(file + '.lock', old, old);
        assert.equal(kit.fileRateStore(file).take('other', { max: 9, perMs: 60000 }), true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('only tests load kit/testing.cjs, and without it forwarded fakes are dropped', () => {
    // Loading the test module is what lets the kit honour fakes, so no production file may load it.
    const root = path.join(__dirname, '../..');
    const offenders = [];
    const walk = dir => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (['node_modules', '.git', 'tests', 'generated'].includes(entry.name)) continue;
            const file = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(file);
            else if (/\.(c?js|mjs)$/.test(entry.name) && file !== path.join(root, 'unmute-service/kit/testing.cjs')) {
                const text = fs.readFileSync(file, 'utf8');
                // Forward slashes on every platform, so the allowlist below matches on Windows too.
                const relative = path.relative(root, file).split(path.sep).join('/');
                if (/testing\.cjs|seams\.cjs['"]/.test(text) && !/^unmute-service\/kit\/(safe-fetch|hosts|index|seams)\.cjs$/.test(relative)) offenders.push(relative);
            }
        }
    };
    walk(root);
    assert.deepEqual(offenders, [], 'only tests (and the kit itself) refer to the test seams');
    // A fresh process that never loaded testing.cjs: transportFor drops fakes, and a fake fetch is never called.
    const kitPath = require.resolve('../../unmute-service/kit/index.cjs');
    const out = require('node:child_process').execFileSync(process.execPath, ['-e', `
        const kit = require(${JSON.stringify(kitPath)});
        let called = false;
        const fake = async () => { called = true; return new Response('{}'); };
        const forwarded = kit.transportFor({ fetchImpl: fake, lookup: async () => [{ address: '10.0.0.1', family: 4 }] });
        kit.safeJson('http://203.0.113.9/', { ...forwarded, timeoutMs: 500 }).then(() => 'ok', e => e.code).then(code => process.stdout.write(JSON.stringify({ keys: Object.getOwnPropertySymbols(forwarded).length, called, code })));
    `], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(out), { keys: 0, called: false, code: 'remote-host' });
});

test('fileRateStore: a stale lock is taken over by exactly one bridge, and an immovable one refuses in time', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-rate-stale-'));
    const { execFile } = require('node:child_process');
    const kitPath = require.resolve('../../unmute-service/kit/index.cjs');
    const take = (file, max) => `const s = require(${JSON.stringify(kitPath)}).fileRateStore(${JSON.stringify(file)}); const t = Date.now(); const ok = s.take('pay', { max: ${max}, perMs: 60000 }); process.stdout.write(JSON.stringify({ ok, ms: Date.now() - t }));`;
    const stale = file => { fs.writeFileSync(file + '.lock', 'crashed-bridge'); const old = (Date.now() - 60000) / 1000; fs.utimesSync(file + '.lock', old, old); };
    try {
        // Many bridges find the same stale lock at once: with a limit of one, exactly one passes.
        for (let round = 0; round < 3; round++) {
            const file = path.join(dir, `race-${round}.json`);
            stale(file);
            const go = Date.now() + 400;
            const script = `const go = ${go}; while (Date.now() < go) {} ${take(file, 1)}`;
            const runs = await Promise.all(Array.from({ length: 16 }, () => new Promise(resolve => execFile(process.execPath, ['-e', script], (error, out) => resolve(JSON.parse(out || '{}'))))));
            assert.equal(runs.filter(run => run.ok).length, 1, `round ${round}: ${JSON.stringify(runs.map(run => run.ok))}`);
            assert.ok(!fs.existsSync(file + '.lock'), 'released');
            assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith(`race-${round}.json.lock.`)), [], 'no moved locks left behind');
        }
        // The race a timing test rarely hits: B read the stale lock, A took it over and now holds a
        // fresh lock, then B acts on what it read. B must not remove A's lock.
        const { takeOverStale } = require('../../unmute-service/kit/file-lock.cjs');
        const file = path.join(dir, 'interleave.json');
        fs.writeFileSync(file + '.lock', 'holder-a-token');
        assert.equal(takeOverStale(file + '.lock', 'crashed-bridge'), true, 'B goes round again');
        assert.equal(fs.readFileSync(file + '.lock', 'utf8'), 'holder-a-token', "A's fresh lock is put back, not removed");
        assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('interleave.json.lock.')), []);
        // The same token but a fresh file (A reused nothing, but check age too) is also kept.
        fs.writeFileSync(file + '.lock', 'crashed-bridge');
        takeOverStale(file + '.lock', 'crashed-bridge');
        assert.ok(fs.existsSync(file + '.lock'), 'a lock that is not old is never taken over');
        fs.unlinkSync(file + '.lock');
        // A stale lock that cannot be removed (a read-only folder): refused within the wait limit, never a spin.
        if (process.getuid?.() !== 0 && process.platform !== 'win32') {
            const locked = path.join(dir, 'locked');
            fs.mkdirSync(locked);
            const file = path.join(locked, 'rate.json');
            stale(file);
            fs.chmodSync(locked, 0o555);
            try {
                const run = await new Promise(resolve => execFile(process.execPath, ['-e', take(file, 9)], { timeout: 5000 }, (error, out) => resolve(error ? { error: error.killed ? 'hung' : error.code } : JSON.parse(out))));
                assert.equal(run.ok, false, JSON.stringify(run));
                assert.ok(run.ms < 1000, `refused in ${run.ms} ms`);
            } finally { fs.chmodSync(locked, 0o755); }
        }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the poller backs off after failures and reports codes only', async () => {
    let fail = true, results = [];
    const timers = { setTimeout: (fn, ms) => ({ fn, ms }), clearTimeout: () => {} };
    const poller = kit.createPoller({ run: async () => { if (fail) throw kit.KitError ? new kit.KitError('timeout') : new Error(); return 'snap'; }, intervalMs: 1000, backoff: { baseMs: 100, maxMs: 350 }, onResult: r => results.push(r), timers });
    await poller.poll(); await poller.poll(); await poller.poll();
    assert.deepEqual({ state: poller.health().state, failures: poller.health().failures, lastCode: poller.health().lastCode }, { state: 'failing', failures: 3, lastCode: 'timeout' });
    fail = false; await poller.poll();
    assert.equal(poller.health().state, 'ok'); assert.equal(poller.health().failures, 0); assert.deepEqual(results, ['snap']);
    const hung = kit.createPoller({ run: () => new Promise(() => {}), timeoutMs: 50, timers });
    await hung.poll(); assert.equal(hung.health().lastCode, 'timeout');
});

test('the poller never overlaps runs, even when a run ignores its signal', async () => {
    let alive = 0, most = 0, runs = 0;
    const slow = () => new Promise(resolve => { runs++; alive++; most = Math.max(most, alive); setTimeout(() => { alive--; resolve('late'); }, 200); });
    const poller = kit.createPoller({ run: slow, timeoutMs: 30, intervalMs: 10, backoff: { baseMs: 10, maxMs: 10 } });
    poller.start();
    await new Promise(r => setTimeout(r, 500));
    poller.stop();
    await new Promise(r => setTimeout(r, 250));
    assert.equal(most, 1, 'never two runs alive at once');
    assert.ok(runs >= 2 && runs <= 3, `${runs} runs in 500 ms of 200 ms runs`);
    assert.equal(poller.health().failures > 0, true, 'a run past its deadline is still a failure');
});

test('runWorker returns a parser result and hard-kills a runaway parser at the deadline', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-worker-'));
    try {
        fs.writeFileSync(path.join(dir, 'ok.cjs'), 'module.exports = input => ({ lines: String(input).split("\\n").length });');
        fs.writeFileSync(path.join(dir, 'loop.cjs'), 'module.exports = () => { for (;;) {} };');
        fs.writeFileSync(path.join(dir, 'throw.cjs'), 'module.exports = () => { throw new Error("secret input text"); };');
        assert.deepEqual(await kit.runWorker(path.join(dir, 'ok.cjs'), 'a\nb'), { lines: 2 });
        const t = Date.now();
        assert.equal((await kit.runWorker(path.join(dir, 'loop.cjs'), null, { timeoutMs: 200 }).catch(e => e)).code, 'timeout');
        assert.ok(Date.now() - t < 2000);
        const error = await kit.runWorker(path.join(dir, 'throw.cjs'), null).catch(e => e);
        assert.equal(error.code, 'worker-failed'); assert.ok(!String(error.message).includes('secret'));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('lib/ai-endpoints.js is the kit host check', async () => {
    const legacy = require('../../lib/ai-endpoints');
    assert.equal(legacy.endpointRefusal, kit.endpointRefusal);
    assert.equal(await kit.endpointRefusal('bolt://neo4j:7687', { lookup: async () => [{ address: '172.18.0.2' }] }), null);
    const docker = await kit.checkHost('http://host.docker.internal:8096', { lookup: async () => [{ address: '172.17.0.1' }] });
    assert.equal(docker.refusal, null); assert.deepEqual(docker.addresses, [{ address: '172.17.0.1' }]); assert.equal(typeof docker.lookup, 'function');
    assert.equal((await kit.checkHost('http://host.docker.internal:8096', { lookup: async () => [{ address: '8.8.8.8' }] })).refusal, 'remote-host');
    assert.equal((await kit.checkHost('https://api.example.org/x', { allowHosts: ['api.example.org'], lookup: async () => [{ address: '93.184.216.34' }] })).refusal, null);
});

test('an encrypted overlay address (Tailscale) may use plain http under the switch, decided by the resolved address only', async t => {
    const at = address => async () => [{ address, family: address.includes(':') ? 6 : 4 }];
    const { fakeInterfaces } = require('../../unmute-service/kit/testing.cjs');
    t.after(() => fakeInterfaces(null));
    // 100.64.0.0/10 is also carrier-grade NAT: without an overlay interface on this computer it is public.
    fakeInterfaces(() => ({ eth0: [{ address: '192.168.1.5', family: 'IPv4' }] }));
    assert.equal((await kit.checkHost('http://100.100.1.2:8096/', { allowRemote: true })).refusal, 'insecure-remote');
    assert.equal((await kit.checkHost('http://media.tail1234.ts.net:8096/', { allowRemote: true, lookup: at('100.100.1.2') })).refusal, 'insecure-remote');
    // On the tailnet (an interface address in the range), the overlay rule applies.
    fakeInterfaces(() => ({ eth0: [{ address: '192.168.1.5', family: 'IPv4' }], tailscale0: [{ address: '100.101.102.103', family: 'IPv4' }] }));
    // Still needs the owner's switch.
    assert.equal((await kit.checkHost('http://100.100.1.2:8096/')).refusal, 'remote-host');
    assert.equal((await kit.checkHost('http://media.tail1234.ts.net:8096/', { lookup: at('100.100.1.2') })).refusal, 'remote-host');
    // With it, http to 100.64.0.0/10 is allowed, and pinned to the checked address.
    for (const ip of ['100.64.0.1', '100.100.1.2', '100.127.255.254']) assert.equal((await kit.checkHost(`http://${ip}:8096/`, { allowRemote: true })).refusal, null, ip);
    const named = await kit.checkHost('http://media.tail1234.ts.net:8096/', { allowRemote: true, lookup: at('100.100.1.2') });
    assert.equal(named.refusal, null);
    assert.ok(named.lookup, 'pinned');
    // Just outside the range, a .ts.net name answering publicly, or a mixed answer: https only.
    for (const ip of ['100.63.255.255', '100.128.0.1']) assert.equal((await kit.checkHost(`http://${ip}:8096/`, { allowRemote: true })).refusal, 'insecure-remote', ip);
    assert.equal((await kit.checkHost('http://media.tail1234.ts.net:8096/', { allowRemote: true, lookup: at('203.0.113.9') })).refusal, 'insecure-remote');
    assert.equal((await kit.checkHost('http://media.tail1234.ts.net:8096/', { allowRemote: true, lookup: async () => [{ address: '100.100.1.2', family: 4 }, { address: '203.0.113.9', family: 4 }] })).refusal, 'insecure-remote');
    // Settings' check agrees, and does not mark the overlay approval https-only.
    const checked = await kit.checkedEndpoint('http://media.tail1234.ts.net:8096/', { allowRemote: true, lookup: at('100.100.1.2') });
    assert.equal(checked.refusal, null);
    assert.equal(kit.approvalOf(checked).httpsOnly, false);
    assert.equal((await kit.checkedEndpoint('http://203.0.113.9:8096/', { allowRemote: true })).refusal, 'insecure-remote');
    // checkHost approvals carry the rule too: an https approval of an outside host cannot be reused over http.
    const viaHttps = await kit.checkHost('https://media.example.com/', { allowRemote: true, lookup: at('203.0.113.9') });
    assert.equal(kit.approvalOf(viaHttps).httpsOnly, true);
    await assert.rejects(kit.safeFetch('http://media.example.com/', { checked: viaHttps, ...seams({ fetchImpl: async () => { throw new Error('sent'); } }) }), error => error.code === 'insecure-remote');
    assert.equal(kit.approvalOf(await kit.checkHost('https://203.0.113.9/', { allowRemote: true })).httpsOnly, true);
    assert.equal(kit.approvalOf(await kit.checkHost('http://nas.lan/', { allowRemote: true, lookup: at('192.168.1.20') })).httpsOnly, false);
    assert.equal(kit.approvalOf(await kit.checkHost('http://100.100.1.2/', { allowRemote: true })).httpsOnly, false);
    // Tailscale's IPv6 range is inside fd00::/8, which already counts as the home network.
    assert.equal(kit.overlayIp('fd7a:115c:a1e0::1'), true);
    assert.equal((await kit.checkHost('http://[fd7a:115c:a1e0::1]:8096/')).refusal, null);
    // An internet service named in allowHosts is still https only.
    assert.equal((await kit.checkHost('http://api.example.com/', { allowHosts: ['api.example.com'], lookup: at('203.0.113.9') })).refusal, 'insecure-remote');
});

test('a write whose intent check cannot run says so: not-checked with its code, never a silent failure', async () => {
    // The real check: a model server outside the home network on plain http is refused before the turn is sent.
    await assert.rejects(kit.checkTurnIntent({ url: 'http://203.0.113.9:11434', model: 'm', instruction: 'i', turn: { utterance: 'Nodie, do it' }, proposal: {}, allowRemote: true }), error => error.code === 'intent-insecure-remote');
    const gate = await kit.intentGatedWrite({ turn: { utterance: 'Nodie, do it' }, instruction: 'i', proposal: {}, settings: { url: 'http://203.0.113.9:11434', model: 'm', allowRemote: true }, write: () => { throw new Error('must not write'); } });
    assert.deepEqual(gate, { allowed: false, code: 'intent-insecure-remote' });
    let wrote = false;
    const host = kit.createToolHost({ id: 'demo', tools: [{ name: 'set_x', description: 'd', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, effect: 'write', sensitivity: 'household', intent: { instruction: 'i', proposal: () => ({}) }, handler: async () => { wrote = true; return { status: 'ok' }; } }], intent: { settings: { url: 'http://203.0.113.9:11434', model: 'm', allowRemote: true } } });
    const result = await host.call('set_x', {}, { turn: { utterance: 'Nodie, set x' } });
    assert.equal(result.status, 'not-checked');
    assert.equal(result.code, 'intent-insecure-remote');
    assert.match(result.reason, /couldn't be checked/);
    assert.equal(wrote, false);
    // Checked and refused keeps its own wording.
    const refused = kit.createToolHost({ id: 'demo', tools: [{ name: 'set_x', description: 'd', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, effect: 'write', sensitivity: 'household', intent: { instruction: 'i', proposal: () => ({}) }, handler: async () => ({ status: 'ok' }) }], intent: { check: async () => false } });
    assert.equal((await refused.call('set_x', {}, { turn: { utterance: 'Nodie, set x' } })).status, 'not-authorized');
});

test('the host deadline alone answers a tool that ignores its own timeout and signal, inside Unmute\'s 10 s', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    let settled = null;
    const host = kit.createToolHost({ id: 'stuck', tools: [kit.defineTool({ name: 'read_stuck', description: 'd', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, effect: 'read', sensitivity: 'household',
        // Never resolves and never looks at ctx.signal or ctx.deadline: only the host can answer.
        handler: () => new Promise(() => {}) })] });
    host.call('read_stuck', {}).then(result => { settled = result; });
    const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
    t.mock.timers.tick(5000); await flush();
    assert.equal(settled, null, 'not before the deadline');
    t.mock.timers.tick(kit.DEFAULT_DEADLINE_MS - 5000); await flush();
    assert.ok(settled, `answered at the host's own deadline (${kit.DEFAULT_DEADLINE_MS} ms)`);
    assert.equal(settled.status, 'unavailable');
    assert.match(settled.reason, /too long/);
    assert.ok(kit.DEFAULT_DEADLINE_MS >= 6000 && kit.DEFAULT_DEADLINE_MS <= 9000, 'inside Unmute\'s 10 s tool timeout, with room for process start');
});

test('a bridge (in the container, no tailscale0) trusts the overlay only through the marker the Docker host gave it', async () => {
    const { execFileSync } = require('node:child_process');
    const root = path.join(__dirname, '../..');
    // A child process with no overlay interface: as the voice service's container sees it.
    const script = asBridge => `
        const { fakeInterfaces } = require(${JSON.stringify(path.join(root, 'unmute-service/kit/testing.cjs'))});
        fakeInterfaces(() => ({ eth0: [{ address: '172.18.0.5', family: 'IPv4' }] }));
        const kit = require(${JSON.stringify(path.join(root, 'unmute-service/kit/index.cjs'))});
        (async () => {
            if (${asBridge}) await kit.serveStdio({ connect: async () => {} });
            const checked = await kit.checkHost('http://100.100.1.2:8096/', { allowRemote: true });
            process.stdout.write(String(checked.refusal));
            process.exit(0);
        })();`;
    const run = (asBridge, env) => execFileSync(process.execPath, ['-e', script(asBridge)], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', input: '' });
    assert.equal(run(true, { NODIE_ON_OVERLAY: '1' }), 'null', 'bridge with the marker: allowed');
    assert.equal(run(true, {}), 'insecure-remote', 'bridge without it: public');
    assert.equal(run(false, { NODIE_ON_OVERLAY: '1' }), 'insecure-remote', 'the app ignores the marker; only its interfaces count');
});

test('the Docker host adds the overlay marker to every bridge entry only when it is on the tailnet', async t => {
    const { fakeInterfaces } = require('../../unmute-service/kit/testing.cjs');
    t.after(() => fakeInterfaces(null));
    const registry = require('../../unmute-service/connections/index.cjs');
    const entry = { command: 'node', args: ['/app/nodie/x.cjs'], env: { A: '1' } };
    fakeInterfaces(() => ({ eth0: [{ address: '192.168.1.5', family: 'IPv4' }] }));
    assert.deepEqual(registry.withOverlayMarker(entry), entry);
    fakeInterfaces(() => ({ eth0: [{ address: '192.168.1.5', family: 'IPv4' }], tailscale0: [{ address: '100.101.102.103', family: 'IPv4' }] }));
    assert.deepEqual(registry.withOverlayMarker(entry).env, { A: '1', NODIE_ON_OVERLAY: '1' });
    assert.deepEqual(entry.env, { A: '1' }, 'the entry given is not changed');
    // A generated bridge entry goes through it (a Jellyfin setup file here).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-overlay-'));
    try {
        const file = path.join(dir, 'jellyfin.json');
        fs.writeFileSync(file, JSON.stringify({ url: 'http://192.168.1.20:8096', apiKey: 'a'.repeat(32) }), { mode: 0o600 });
        const config = (key, fallback = null) => (key === 'JELLYFIN_CONFIG_PATH' ? file : fallback);
        const servers = registry.mcpServers(config);
        assert.ok(servers.jellyfin, 'the Jellyfin entry was generated');
        assert.equal(servers.jellyfin.env.NODIE_ON_OVERLAY, '1');
        fakeInterfaces(() => ({ eth0: [{ address: '192.168.1.5', family: 'IPv4' }] }));
        assert.equal(registry.mcpServers(config).jellyfin.env.NODIE_ON_OVERLAY, undefined);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
