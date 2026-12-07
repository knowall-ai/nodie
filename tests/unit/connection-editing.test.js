// Unit-test fakes for the kit's transport are honoured only once this test module is loaded.
require('../../unmute-service/kit/testing.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const nodes = require('../../lib/node-connections');
const { KINDS } = require('../../lib/connection-kinds');
const { ConnectionStore } = require('../../lib/connection-store');
const { createConnections } = require('../../lib/connections');
const { nodeSnapshot } = require('../../lib/node-snapshot');
const copy = require('../../modules/settings-copy');

/* ---- An LND-style v2 macaroon: identifier = 0x03 + MacaroonId{nonce, storageId, ops{entity, actions}} ---- */
const varint = n => { const out = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n); return Buffer.from(out); };
const field = (number, bytes) => Buffer.concat([varint((number << 3) | 2), varint(bytes.length), bytes]);
const op = (entity, actions) => field(3, Buffer.concat([field(1, Buffer.from(entity)), ...actions.map(a => field(2, Buffer.from(a)))]));
function macaroon(permissions, encoding = 'hex') {
    const id = Buffer.concat([Buffer.from([3]), field(1, Buffer.alloc(24, 1)), field(2, Buffer.from('0')), ...Object.entries(permissions).map(([entity, actions]) => op(entity, actions))]);
    return Buffer.concat([Buffer.from([2]), varint(1), varint(3), Buffer.from('lnd'), varint(2), varint(id.length), id, Buffer.from([0]), Buffer.from([0]), varint(6), varint(32), Buffer.alloc(32, 7)]).toString(encoding);
}
const ENTITIES = ['address', 'info', 'invoices', 'message', 'offchain', 'onchain', 'peers', 'signer'];
const READONLY = macaroon(Object.fromEntries(ENTITIES.map(e => [e, ['read']])));
const ADMIN = macaroon({ ...Object.fromEntries(ENTITIES.map(e => [e, ['read', 'write']])), macaroon: ['generate', 'read', 'write'] });
const INVOICE = macaroon({ address: ['read', 'write'], invoices: ['read', 'write'], onchain: ['read'] });
const CERT = '-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----';

const SECRET = 'hassTOKEN_abcdefghijklmnopqrstuvwxyz0123456789';
/** safeStorage stand-in: reversible, but never the plain text. */
const safeStorage = (available = true) => ({
    isEncryptionAvailable: () => available, getSelectedStorageBackend: () => available ? 'gnome_libsecret' : 'basic_text',
    encryptString: text => Buffer.from('ENC:' + Buffer.from(text).toString('hex').split('').reverse().join('')),
    decryptString: buffer => Buffer.from(buffer.toString().slice(4).split('').reverse().join(''), 'hex').toString()
});
function memoryStore() { const data = {}; return { data, get: key => structuredClone(data[key]), set: (key, value) => { data[key] = structuredClone(value); }, delete: key => { delete data[key]; } }; }
const lanLookup = async () => [{ address: '192.168.1.10' }];
const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });

test('macaroon permissions come from the macaroon itself: readonly accepted, admin and invoice refused', () => {
    assert.ok(nodes.readOnlyMacaroon(READONLY));
    assert.ok(nodes.readOnlyMacaroon(macaroon(Object.fromEntries(ENTITIES.map(e => [e, ['read']])), 'base64')), 'base64 works too');
    assert.equal(nodes.readOnlyMacaroon(ADMIN), false);
    assert.equal(nodes.readOnlyMacaroon(INVOICE), false);
    assert.deepEqual(nodes.macaroonPermissions(INVOICE)[0], { entity: 'address', actions: ['read', 'write'] });
    for (const bad of ['', 'zz', 'deadbeef', Buffer.from('readonly.macaroon').toString('hex')]) assert.throws(() => nodes.macaroonPermissions(bad), /bad-macaroon/);
});

/** A private folder with a macaroon file (binary, as LND writes it) and a certificate file. */
function lndFiles(mac = READONLY, cert = CERT) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-lnd-'));
    fs.writeFileSync(path.join(dir, 'nodie.macaroon'), Buffer.from(mac, 'hex'), { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'tls.cert'), cert);
    return { dir, macaroonPath: path.join(dir, 'nodie.macaroon'), certificatePath: path.join(dir, 'tls.cert') };
}

test('LND kind refuses a non-read-only macaroon before any network call, whatever it is called', async () => {
    let calls = 0;
    const store = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, request: () => { calls++; throw new Error('no'); } });
    for (const mac of [ADMIN, INVOICE]) {
        const { dir, macaroonPath, certificatePath } = lndFiles(mac);
        assert.deepEqual(await store.save('lnd', { url: 'https://192.168.1.10:8080', macaroonPath, certificatePath }), { code: 'not-read-only' });
        assert.deepEqual(await store.test('lnd', { url: 'https://192.168.1.10:8080', macaroonPath, certificatePath }), { code: 'not-read-only' });
        fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(calls, 0);
    assert.equal(store.saved('lnd'), false);
    assert.throws(() => nodes.lndClient({ url: 'https://x:8080', macaroon: ADMIN, certificate: CERT }), /not-read-only/);
});

test('LND kind keeps only the address and the two paths; the macaroon and certificate are never stored', async () => {
    const { dir, macaroonPath, certificatePath } = lndFiles();
    const data = memoryStore();
    const request = (url, options, onResponse) => {
        const { EventEmitter } = require('node:events');
        const req = new EventEmitter(); req.end = () => { const res = new EventEmitter(); res.statusCode = 200; onResponse(res); res.emit('data', Buffer.from('{"alias":"node-alias-here","version":"0.18.0"}')); res.emit('end'); }; req.destroy = () => {};
        return req;
    };
    const store = new ConnectionStore({ store: data, safeStorage: safeStorage(), lookup: async () => [{ address: '127.0.0.1' }], request });
    assert.equal((await store.save('lnd', { url: '', macaroonPath, certificatePath })).code, 'saved');
    const saved = JSON.stringify(data.data);
    assert.doesNotMatch(saved, new RegExp(READONLY, 'i'));
    assert.doesNotMatch(saved, /BEGIN CERTIFICATE|node-alias-here/);
    assert.deepEqual(store.config('lnd'), { url: 'https://127.0.0.1:8080', macaroonPath, certificatePath });
    assert.deepEqual(await store.test('lnd', { url: '', macaroonPath: 'relative/path.macaroon', certificatePath }), { code: 'macaroon-file' });
    assert.deepEqual(await store.test('lnd', { url: '', macaroonPath: path.join(dir, 'missing'), certificatePath }), { code: 'macaroon-file' });
    assert.deepEqual(await store.test('lnd', { url: '', macaroonPath, certificatePath: path.join(dir, 'missing') }), { code: 'certificate-file' });
    assert.deepEqual(await store.test('lnd', { url: 'http://127.0.0.1:8080', macaroonPath, certificatePath }), { code: 'invalid' }, 'https only');
    fs.rmSync(dir, { recursive: true, force: true });
});

/* ---- A connection saved by an earlier build: macaroon (hex, keyring) and certificate stored in Settings ---- */
function legacyStore(mac, { values = { url: 'https://127.0.0.1:8080' } } = {}) {
    const data = memoryStore(), storage = safeStorage(), seen = [];
    data.set('connections', { lnd: { values, secrets: { macaroon: storage.encryptString(mac).toString('base64'), certificate: CERT }, savedAt: 1 } });
    const request = (url, options, onResponse) => {
        seen.push({ url: String(url), method: options.method, macaroon: options.headers['Grpc-Metadata-macaroon'] });
        const { EventEmitter } = require('node:events');
        const req = new EventEmitter(); req.end = () => { const res = new EventEmitter(); res.statusCode = 200; onResponse(res); res.emit('data', Buffer.from('{"version":"0.18.0","num_pending_channels":0,"channels":[]}')); res.emit('end'); }; req.destroy = () => {};
        return req;
    };
    const store = new ConnectionStore({ store: data, safeStorage: storage, lookup: async () => [{ address: '127.0.0.1' }], request });
    return { store, data, seen, request };
}

test('legacy LND (stored read-only macaroon and certificate): still loads, checks and serves node status', async () => {
    const { store, seen, request } = legacyStore(READONLY);
    const config = store.config('lnd');
    assert.equal(config.legacy, true);
    assert.equal(config.macaroon, READONLY.toLowerCase());
    await store.check('lnd');
    assert.deepEqual(seen.map(s => [s.method, new URL(s.url).pathname]), [['GET', '/v1/getinfo']]);
    assert.equal(seen[0].macaroon, READONLY.toLowerCase());
    const page = store.settings('lnd');
    assert.equal(JSON.stringify(page).includes(READONLY), false, 'never sent to the page');
    assert.deepEqual(Object.keys(page.values).sort(), ['certificatePath', 'macaroonPath', 'url']);
    // Node status stays on the configured node (not the container).
    const client = nodes.savedLndClient({ saved: () => store.saved('lnd'), config: () => store.config('lnd'), build: (c, o) => nodes.lndClient(c, { ...o, request }) });
    const snapshot = await nodeSnapshot({ clients: { lnd: () => client, bitcoin: () => null }, run: async () => { throw new Error('the container must not be asked'); } });
    assert.equal(snapshot.lightning.state, 'checked');
});

test('legacy LND with an admin macaroon: never used, Settings says it needs fixing, node status does not fall back', async () => {
    const { store, seen } = legacyStore(ADMIN);
    assert.ok(store.config('lnd'), 'still loads, so the row is not dropped');
    await assert.rejects(store.check('lnd'), e => e.code === 'not-read-only');
    assert.equal(seen.length, 0, 'no request with it');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-lnd-status-'));
    const status = await createConnections({ mcpFile: () => path.join(dir, 'mcp.json'), configDir: path.join(dir, 'none'), nodeStatusFile: path.join(dir, 'none.json'), timeoutMs: 500, saved: id => id === 'lnd', check: id => store.check(id), pendingApply: () => false }).status();
    fs.rmSync(dir, { recursive: true, force: true });
    const item = status.items.find(i => i.id === 'lnd');
    assert.deepEqual({ state: item.state, detail: item.detail }, { state: 'needs-fixing', detail: 'not-read-only' });
    const line = copy.connectionStatus(item, require('../../unmute-service/connections/lnd.cjs').copy).line;
    assert.match(line, /can do more than read, so Nodie will not use it\. Save the path of a read-only macaroon/);
    let asked = 0;
    const client = nodes.savedLndClient({ saved: () => store.saved('lnd'), config: () => store.config('lnd') });
    const snapshot = await nodeSnapshot({ clients: { lnd: () => client, bitcoin: () => null }, run: async () => { asked++; throw new Error('no container'); } });
    assert.equal(snapshot.lightning.state, 'unavailable');
    assert.equal(asked <= 1, true); // bitcoin only
    await assert.rejects(client.get('/v1/getinfo'), e => e.code === 'not-read-only');
});

test('legacy LND: saving file paths takes precedence and drops the stored macaroon and certificate', async () => {
    const { store, data } = legacyStore(ADMIN);
    const { dir, macaroonPath, certificatePath } = lndFiles();
    assert.equal((await store.save('lnd', { url: '', macaroonPath, certificatePath })).code, 'saved');
    assert.deepEqual(store.config('lnd'), { url: 'https://127.0.0.1:8080', macaroonPath, certificatePath });
    assert.equal(JSON.stringify(data.data).includes('BEGIN CERTIFICATE'), false);
    // Paths win even when old secrets are still present beside them.
    const mixed = legacyStore(ADMIN, { values: { url: 'https://127.0.0.1:8080', macaroonPath, certificatePath } });
    assert.deepEqual(mixed.store.config('lnd'), { url: 'https://127.0.0.1:8080', macaroonPath, certificatePath });
    fs.rmSync(dir, { recursive: true, force: true });
});

test('manifests: legacySecrets must be secret or certificate keys outside the fields, with their own normalise', () => {
    const { defineConnection } = require('../../unmute-service/connections/helpers.cjs');
    const base = { id: 'x-test', fields: [{ key: 'url', kind: 'address', label: 'Address' }], settings: { test: async () => {}, normalise: i => i } };
    assert.throws(() => defineConnection({ ...base, settings: { ...base.settings, legacySecrets: [{ key: 'url', kind: 'secret' }] } }), /legacySecrets/);
    assert.throws(() => defineConnection({ ...base, settings: { ...base.settings, legacySecrets: [{ key: 'token', kind: 'text' }] } }), /legacySecrets/);
    assert.throws(() => defineConnection({ ...base, settings: { test: async () => {}, legacySecrets: [{ key: 'token', kind: 'secret' }] } }), /own normalise/);
    assert.ok(defineConnection({ ...base, settings: { ...base.settings, legacySecrets: [{ key: 'token', kind: 'secret' }] } }));
});

test('LND client: only read paths, macaroon header, TLS pinned to the node certificate', async () => {
    const seen = [];
    const request = (url, options, onResponse) => {
        seen.push({ url: String(url), options });
        const { EventEmitter } = require('node:events');
        const req = new EventEmitter(); req.end = () => { const res = new EventEmitter(); res.statusCode = 200; onResponse(res); res.emit('data', Buffer.from('{"version":"0.18.0","num_pending_channels":0}')); res.emit('end'); }; req.destroy = () => {};
        return req;
    };
    const client = nodes.lndClient({ url: 'https://192.168.1.10:8080', macaroon: READONLY, certificate: CERT }, { request });
    assert.equal((await client.get('/v1/getinfo')).version, '0.18.0');
    await assert.rejects(client.get('/v2/router/send'), /not-allowed/);
    await assert.rejects(client.get('/v1/payments', { amt: '1' }), /not-allowed/, 'unknown query keys are refused');
    await assert.rejects(client.get('/v1/payments', { index_offset: '1&x=2' }), /not-allowed/, 'free-form values are refused');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].options.ca, CERT);
    assert.equal(seen[0].options.method, 'GET');
    assert.equal(seen[0].options.headers['Grpc-Metadata-macaroon'], READONLY.toLowerCase());
});

test('Bitcoin Core client: only read methods; the rpcwhitelist check uses a call that cannot change anything', async () => {
    const sent = [];
    const fetchImpl = async (url, options) => { const body = JSON.parse(options.body); sent.push(body.method); return body.method === nodes.WHITELIST_PROBE ? { ok: false, status: 403, text: async () => '' } : json({ result: { chain: 'main' }, error: null }); };
    const client = nodes.bitcoinClient({ url: 'http://192.168.1.10:8332', username: 'nodie', password: 'pw' }, { fetchImpl });
    await assert.rejects(client.call('sendtoaddress', ['bc1q', 1]), /not-allowed/);
    await assert.rejects(client.call('stop'), /not-allowed/);
    assert.deepEqual(sent, [], 'refused before reaching the node');
    assert.deepEqual(await client.call('getblockchaininfo'), { chain: 'main' });
    assert.equal(await client.checkRestricted(), true);
    assert.deepEqual(sent, ['getblockchaininfo', nodes.WHITELIST_PROBE]);
    assert.ok(!nodes.READ_METHODS.includes(nodes.WHITELIST_PROBE));
    for (const method of nodes.READ_METHODS) { assert.match(method, /^(get|estimate|uptime)/); assert.doesNotMatch(method, /^(send|create|sign|wallet|stop|set|import|dump|backup|encrypt|abandon|bump|lock|generate|submit|prune|invalidate|add|disconnect|ban)/); }
});

test('Bitcoin Core: an RPC user that is not restricted by rpcwhitelist is never saved', async () => {
    // Unrestricted: the made-up method reaches bitcoind's dispatcher, which answers "method not found" (404, -32601).
    const unrestricted = async (url, options) => JSON.parse(options.body).method === nodes.WHITELIST_PROBE ? json({ result: null, error: { code: -32601, message: 'Method not found' } }, 404) : json({ result: {}, error: null });
    const store = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, fetchImpl: unrestricted });
    const input = { url: 'http://192.168.1.10:8332', username: 'nodie', password: 'pw' };
    assert.deepEqual(await store.save('bitcoin', input), { code: 'not-restricted' });
    assert.equal(store.saved('bitcoin'), false);
    const refused = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, fetchImpl: async () => ({ ok: false, status: 401, text: async () => '' }) });
    assert.deepEqual(await refused.test('bitcoin', input), { code: 'refused-credentials' });
    const notWhitelisted = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, fetchImpl: async () => ({ ok: false, status: 403, text: async () => '' }) });
    assert.deepEqual(await notWhitelisted.test('bitcoin', input), { code: 'not-whitelisted' });
    const restricted = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, fetchImpl: async (url, options) => JSON.parse(options.body).method === nodes.WHITELIST_PROBE ? { ok: false, status: 403, text: async () => '' } : json({ result: {}, error: null }) });
    assert.deepEqual(await restricted.save('bitcoin', input), { code: 'saved' });
});

test('rpcwhitelist guidance: the documented bitcoin.conf line lists exactly the calls Nodie makes', () => {
    const line = `rpcwhitelist=nodie:${nodes.READ_METHODS.join(',')}`;
    assert.ok(nodes.RPC_WHITELIST_LINES.includes(line));
    assert.ok(nodes.RPC_WHITELIST_LINES.includes('rpcwhitelistdefault=0'));
    const doc = fs.readFileSync('docs/CONNECTIONS.adoc', 'utf8');
    assert.ok(doc.includes(line), 'docs/CONNECTIONS.adoc shows the same line');
    assert.match(KINDS.bitcoin.fields.find(f => f.key === 'username').help, /rpcwhitelist/);
});

test('secrets go into the keyring only, and never come back to the page', async () => {
    const backing = memoryStore();
    const store = new ConnectionStore({ store: backing, safeStorage: safeStorage(), lookup: lanLookup });
    assert.deepEqual(await store.save('home-assistant', { url: 'http://192.168.1.10:8123', token: SECRET }), { code: 'saved', send: true });
    assert.ok(!JSON.stringify(backing.data).includes(SECRET), 'not in the settings store in plain text');
    const settings = store.settings('home-assistant');
    assert.deepEqual(settings, { id: 'home-assistant', saved: true, values: { url: 'http://192.168.1.10:8123' }, secrets: { token: true }, secureStorage: true, pendingApply: true });
    assert.ok(!JSON.stringify(settings).includes(SECRET));
    // A blank token keeps the saved one; the main process can still use it.
    assert.equal((await store.save('home-assistant', { url: 'http://192.168.1.10:8123/', token: '' })).code, 'saved');
    assert.equal(store.config('home-assistant').token, SECRET);
    // Results are codes only.
    for (const result of [await store.test('home-assistant', { url: 'http://192.168.1.10:8123', token: '' }), await store.save('home-assistant', { url: 'nope', token: SECRET })]) {
        assert.ok(Object.keys(result).every(key => ['code', 'warning', 'send', 'restartNodie', 'restartService'].includes(key)));
        assert.ok(!JSON.stringify(result).includes(SECRET));
    }
    // Unknown fields and over-long values are refused.
    assert.deepEqual(await store.save('home-assistant', { url: 'http://192.168.1.10:8123', token: SECRET, extra: 'x' }), { code: 'invalid' });
    assert.throws(() => store.settings('nope'), /unknown/);
});

test('no keyring: nothing is saved, and a missing secret is asked for', async () => {
    const backing = memoryStore();
    const store = new ConnectionStore({ store: backing, safeStorage: safeStorage(false), lookup: lanLookup });
    assert.deepEqual(await store.save('home-assistant', { url: 'http://192.168.1.10:8123', token: SECRET }), { code: 'no-keyring' });
    assert.deepEqual(backing.data, {});
    const keyring = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup });
    assert.deepEqual(await keyring.save('jellyfin', { url: 'http://192.168.1.10:8096', apiKey: '', userId: '' }), { code: 'missing-secret' });
});

test('local-network addresses only, unless the owner opts in (then a warning)', async () => {
    const remoteLookup = async () => [{ address: '203.0.113.9' }];
    const strict = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: remoteLookup });
    assert.deepEqual(await strict.save('home-assistant', { url: 'https://ha.example.com', token: SECRET }), { code: 'remote-host' });
    assert.deepEqual(await strict.save('home-assistant', { url: 'http://203.0.113.9:8123', token: SECRET }), { code: 'remote-host' });
    assert.equal((await strict.save('home-assistant', { url: 'http://homeassistant:8123', token: SECRET })).code, 'remote-host', 'a single-label name that resolves outside the home network');
    const open = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: remoteLookup, allowRemote: () => true });
    assert.deepEqual(await open.save('home-assistant', { url: 'https://ha.example.com', token: SECRET }), { code: 'saved', send: true, warning: 'remote' });
});

test('Test calls one read-only endpoint per kind and maps the answer to a code', async () => {
    const calls = [];
    const fetchImpl = async (url, options) => { calls.push({ url: String(url), method: options.method || 'GET' }); return json({ message: 'API running.' }); };
    const store = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, fetchImpl });
    assert.deepEqual(await store.test('home-assistant', { url: 'http://192.168.1.10:8123', token: SECRET }), { code: 'ok' });
    assert.deepEqual(await store.test('jellyfin', { url: 'http://192.168.1.10:8096', apiKey: 'abcdef0123456789abcdef', userId: '' }), { code: 'ok' });
    assert.deepEqual(await store.test('weather', { apiKey: 'WeatherKey0123456789abcdef', latitude: '51.5', longitude: '-0.12', placeName: '' }), { code: 'ok' });
    assert.deepEqual(calls.map(c => c.method), ['GET', 'GET', 'GET']);
    assert.match(calls[0].url, /\/api\/$/); assert.match(calls[1].url, /\/System\/Info$/); assert.match(calls[2].url, /metoffice/);
    const refused = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, fetchImpl: async () => ({ ok: false, status: 401 }) });
    assert.deepEqual(await refused.test('home-assistant', { url: 'http://192.168.1.10:8123', token: SECRET }), { code: 'refused-credentials' });
    const down = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, fetchImpl: async () => { throw new TypeError('fetch failed ' + SECRET); } });
    assert.deepEqual(await down.test('home-assistant', { url: 'http://192.168.1.10:8123', token: SECRET }), { code: 'unreachable' });
});

test('Send to the voice service: writes the same entries as the prepare scripts, keeps the others, never restarts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-apply-'));
    const file = path.join(dir, 'generated/mcp.json');
    const store = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, mcpFile: () => file });
    assert.deepEqual(store.apply(), { code: 'no-server-config' }, 'no generated folder: the voice service is not set up here');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { reverie: { command: 'node' } } }));
    await store.save('home-assistant', { url: 'http://127.0.0.1:8123', token: SECRET });
    assert.equal(store.pendingApply('home-assistant'), true);
    assert.deepEqual(store.apply(), { code: 'applied', send: false, restartService: true });
    const written = JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers;
    assert.deepEqual(Object.keys(written).sort(), ['homeassistant', 'reverie']);
    const expected = require('../../unmute-service/prepare-home-assistant.cjs').homeAssistantServerEntry(store.config('home-assistant'));
    assert.deepEqual(written.homeassistant, expected);
    assert.equal(written.homeassistant.env.HA_URL, 'http://host.docker.internal:8123', 'loopback rewritten for the container, like the script');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(store.pendingApply('home-assistant'), false);
    store.remove('home-assistant');
    store.apply();
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers), ['reverie'], 'its own entry removed, the rest kept');
});

test('status: a connection saved but not yet sent reads Needs fixing; a saved node gets a live check', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-status-'));
    fs.mkdirSync(path.join(dir, 'generated'));
    fs.writeFileSync(path.join(dir, 'generated/mcp.json'), JSON.stringify({ mcpServers: { homeassistant: {} } }));
    const base = { mcpFile: () => path.join(dir, 'generated/mcp.json'), configDir: path.join(dir, 'none'), nodeStatusFile: path.join(dir, 'none.json'), timeoutMs: 200 };
    let status = await createConnections({ ...base, saved: id => id === 'home-assistant', pendingApply: () => true }).status();
    assert.deepEqual(status.items.find(i => i.id === 'home-assistant'), { id: 'home-assistant', state: 'needs-fixing', place: 'server', detail: 'not-applied' });
    status = await createConnections({ ...base, saved: id => id === 'home-assistant', pendingApply: () => false }).status();
    assert.deepEqual(status.items.find(i => i.id === 'home-assistant'), { id: 'home-assistant', state: 'set-up', place: 'server' });
    status = await createConnections({ ...base, saved: id => id === 'bitcoin' || id === 'lnd', check: async id => { if (id === 'lnd') { const e = new Error('x'); e.code = 'not-read-only'; throw e; } } }).status();
    assert.deepEqual(status.items.find(i => i.id === 'bitcoin'), { id: 'bitcoin', state: 'connected', detail: 'live' });
    assert.deepEqual(status.items.find(i => i.id === 'lnd'), { id: 'lnd', state: 'needs-fixing', detail: 'not-read-only' });
    assert.equal(copy.connectionStatus({ id: 'bitcoin', state: 'connected', detail: 'live' }, require('../../unmute-service/connections/bitcoin.cjs').copy).label, 'Connected');
});

test('node snapshot uses saved read-only clients instead of docker', async () => {
    let docker = 0;
    const snapshot = await nodeSnapshot({
        run: async () => { docker++; throw new Error('no docker'); },
        clients: {
            bitcoin: () => ({ call: async method => { assert.equal(method, 'getnetworkinfo'); return { subversion: '/Satoshi:28.0.0/' }; } }),
            lnd: () => ({ get: async p => p === '/v1/getinfo' ? { version: '0.18.0', num_pending_channels: 0 } : { channels: [{ active: true, capacity: '100', local_balance: '60', remote_balance: '40', local_chan_reserve_sat: '1', remote_chan_reserve_sat: '1', unsettled_balance: '0' }] } })
        }
    });
    assert.equal(docker, 0);
    assert.deepEqual(snapshot.bitcoin, { state: 'checked', version: '/Satoshi:28.0.0/' });
    assert.equal(snapshot.lightning.openChannels, 1);
});

test('every result code has plain words; the restart step is spelled out', () => {
    for (const code of [...require('../../lib/connection-store').CODES, 'ok', 'saved', 'removed', 'applied', 'not-saved', 'invalid', 'missing-secret', 'no-keyring', 'locked', 'remote-host', 'unreachable', 'timeout', 'refused-credentials', 'quota', 'bad-reply', 'tls', 'not-restricted', 'not-whitelisted', 'not-read-only', 'bad-macaroon', 'bad-certificate', 'no-server-config', 'failed', 'unknown']) {
        const words = copy.connectionResult({ code });
        assert.ok(words.text && ['ok', 'warn', 'off'].includes(words.tone), code);
    }
    assert.match(copy.connectionResult({ code: 'applied', restartService: true }).text, /Restart the voice service/);
    assert.match(copy.connectionResult({ code: 'saved', send: true }).text, /Send to the voice service/);
    assert.match(copy.connectionResult({ code: 'saved', restartNodie: true }).text, /Restart Nodie/);
    assert.doesNotMatch(copy.connectionResult({ code: 'saved' }).text, /voice service/, 'local voice: no Send hint');
    assert.match(copy.connectionResult({ code: 'ok', warning: 'remote' }).text, /outside your home network/);
});

test('main.js: the editing IPC is Settings-only, and nothing hands a saved secret to a page', () => {
    const main = fs.readFileSync('main.js', 'utf8');
    for (const channel of ['connection-types', 'connection-settings', 'connection-test', 'connection-save', 'connection-remove', 'connections-apply']) assert.match(main, new RegExp(`handle\\('${channel}',[^\\n]*,true\\);`), channel);
    assert.doesNotMatch(main, /handle\('[^']+',[^\n]*connectionStore\.config\(/, 'config() (decrypted) is never an IPC answer');
});

test('a saved secret is reused only for the same scheme, host and port (Test and Save)', async () => {
    const seen = [];
    const store = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, fetchImpl: async (url, options) => { seen.push({ url: String(url), auth: options.headers?.Authorization }); return json({}); } });
    await store.save('home-assistant', { url: 'http://192.168.1.10:8123', token: SECRET });
    for (const url of ['http://192.168.1.11:8123', 'https://192.168.1.10:8123', 'http://192.168.1.10:9999']) {
        assert.deepEqual(await store.test('home-assistant', { url, token: '' }), { code: 'address-changed' }, url);
        assert.deepEqual(await store.save('home-assistant', { url, token: '' }), { code: 'address-changed' }, url);
    }
    assert.equal(seen.length, 0, 'the saved token was never sent to another address');
    assert.equal(store.config('home-assistant').url, 'http://192.168.1.10:8123');
    // Same origin (a different path is fine), or a new token for the new address.
    assert.deepEqual(await store.test('home-assistant', { url: 'http://192.168.1.10:8123/', token: '' }), { code: 'ok' });
    assert.equal((await store.save('home-assistant', { url: 'http://192.168.1.11:8123', token: SECRET + 'x' })).code, 'saved');
    assert.equal(store.config('home-assistant').token, SECRET + 'x');
    // Bitcoin Core and LND follow the same rule.
    const btc = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, fetchImpl: async (url, options) => JSON.parse(options.body).method === nodes.WHITELIST_PROBE ? { ok: false, status: 403, text: async () => '' } : json({ result: {}, error: null }) });
    await btc.save('bitcoin', { url: 'http://192.168.1.10:8332', username: 'nodie', password: 'pw' });
    assert.deepEqual(await btc.test('bitcoin', { url: 'http://192.168.1.12:8332', username: 'nodie', password: '' }), { code: 'address-changed' });
});

test('Settings never drops what the form has no field for: HA exclude list and music, weather time zone and limits', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-extras-'));
    const haFile = path.join(dir, 'home-assistant.json'), weatherFile = path.join(dir, 'weather.json'), mcp = path.join(dir, 'generated/mcp.json');
    fs.writeFileSync(haFile, JSON.stringify({ url: 'http://192.168.1.10:8123', token: SECRET, exclude: ['lock.*', 'alarm_control_panel.*'] }), { mode: 0o600 });
    fs.writeFileSync(weatherFile, JSON.stringify({ apiKey: 'WeatherKey0123456789abcdef', latitude: 51.5, longitude: -0.1, timeZone: 'Europe/Dublin', cacheMinutes: 30, dailyCallLimit: 99 }), { mode: 0o600 });
    fs.mkdirSync(path.dirname(mcp));
    const kinds = { ...KINDS, 'home-assistant': { ...KINDS['home-assistant'], setupFile: haFile }, weather: { ...KINDS.weather, setupFile: weatherFile } };
    const backing = memoryStore();
    const store = new ConnectionStore({ store: backing, safeStorage: safeStorage(), lookup: lanLookup, mcpFile: () => mcp, kinds });
    assert.equal((await store.save('home-assistant', { url: 'http://192.168.1.10:8123', token: SECRET })).code, 'saved');
    assert.equal((await store.save('weather', { apiKey: 'WeatherKey0123456789abcdef', latitude: '51.5', longitude: '-0.12', placeName: '' })).code, 'saved');
    store.apply();
    const env = JSON.parse(fs.readFileSync(mcp, 'utf8')).mcpServers;
    assert.deepEqual(JSON.parse(env.homeassistant.env.HA_EXCLUDE), ['lock.*', 'alarm_control_panel.*'], 'never "[]" over a configured list');
    assert.equal(env.weather.env.WEATHER_TIMEZONE, 'Europe/Dublin');
    assert.equal(env.weather.env.WEATHER_DAILY_LIMIT, '99');
    assert.equal(env.weather.env.WEATHER_CACHE_MINUTES, '30');
    // Kept with the saved connection too, so they survive the setup file going away.
    fs.unlinkSync(haFile);
    assert.deepEqual(store.config('home-assistant').exclude, ['lock.*', 'alarm_control_panel.*']);
    assert.ok(!JSON.stringify(backing.data).includes(SECRET), 'the token from the file is not copied into the store');
});

test('Send keeps an entry a prepare script regenerated after Settings removed its own', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-apply2-'));
    const file = path.join(dir, 'generated/mcp.json');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify({ mcpServers: {} }));
    const store = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, mcpFile: () => file });
    await store.save('home-assistant', { url: 'http://192.168.1.10:8123', token: SECRET });
    store.apply();
    const inode = fs.statSync(file).ino;
    store.remove('home-assistant');
    // prepare-home-assistant.cjs runs from the setup file in between.
    const fromScript = { command: 'node', args: ['/app/nodie/home-assistant-mcp.cjs'], env: { HA_URL: 'http://ha:8123', HA_TOKEN: 'file-token-0123456789abcdef', HA_EXCLUDE: '[]' } };
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { homeassistant: fromScript } }));
    store.apply();
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers.homeassistant, fromScript);
    assert.equal(fs.statSync(file).ino, inode, 'written in place: the single-file bind mount keeps seeing it');
});

test('a status refresh of a saved Bitcoin Core node only reads: the whitelist check is for Test and Save', async () => {
    const sent = [];
    const fetchImpl = async (url, options) => { const method = JSON.parse(options.body).method; sent.push(method); return method === nodes.WHITELIST_PROBE ? { ok: false, status: 403, text: async () => '' } : json({ result: {}, error: null }); };
    const store = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, fetchImpl });
    await store.save('bitcoin', { url: 'http://192.168.1.10:8332', username: 'nodie', password: 'pw' });
    sent.length = 0;
    await store.check('bitcoin');
    assert.deepEqual(sent, ['getblockchaininfo']);
});

test('local voice: Save says nothing about the voice service; a first Jellyfin connection asks for a restart', async () => {
    const store = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, fetchImpl: async () => json({}), voiceMode: () => 'local', restartNeeded: id => id === 'jellyfin' });
    assert.deepEqual(await store.save('home-assistant', { url: 'http://192.168.1.10:8123', token: SECRET }), { code: 'saved' });
    assert.deepEqual(await store.save('jellyfin', { url: 'http://192.168.1.10:8096', apiKey: 'abcdef0123456789abcdef', userId: '' }), { code: 'saved', restartNodie: true });
    assert.deepEqual(store.remove('home-assistant'), { code: 'removed' });
});

test('result codes: only known ones reach the page; a locked keyring is reported as such', async () => {
    const broken = { ...safeStorage(), decryptString: () => { throw new Error('/home/someone/.local/share/keyrings failed'); } };
    const backing = memoryStore();
    const store = new ConnectionStore({ store: backing, safeStorage: safeStorage(), lookup: lanLookup, fetchImpl: async () => json({}) });
    await store.save('home-assistant', { url: 'http://192.168.1.10:8123', token: SECRET });
    const locked = new ConnectionStore({ store: backing, safeStorage: broken, lookup: lanLookup, fetchImpl: async () => json({}) });
    assert.deepEqual(await locked.test('home-assistant', { url: 'http://192.168.1.10:8123', token: '' }), { code: 'locked' });
    const odd = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, fetchImpl: async () => { const e = new Error('x'); e.code = 'ECONNRESET-weird'; throw e; } });
    const kinds = { ...KINDS, 'home-assistant': { ...KINDS['home-assistant'], test: async () => { const e = new Error(SECRET); e.code = 'some-internal-thing'; throw e; } } };
    const strange = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, kinds });
    assert.deepEqual(await strange.test('home-assistant', { url: 'http://192.168.1.10:8123', token: SECRET }), { code: 'failed' });
    assert.equal((await odd.test('home-assistant', { url: 'http://192.168.1.10:8123', token: SECRET })).code, 'unreachable');
});

test('pinned fetch: connects to the checked addresses only, refuses redirects, caps the body and has a deadline', async () => {
    const { pinnedFetch } = require('../../lib/pinned-fetch');
    const { checkedEndpoint } = require('../../unmute-service/kit/hosts.cjs');
    const { seams } = require('../../unmute-service/kit/testing.cjs');
    const { EventEmitter } = require('node:events');
    const checked = await checkedEndpoint('http://homeassistant.local:8123', { lookup: async () => [{ address: '192.168.1.20', family: 4 }] });
    let options;
    const reply = (status, chunks) => (url, opts, onResponse) => {
        options = opts;
        const req = new EventEmitter(); req.write = () => {}; req.destroy = () => {};
        req.end = () => setImmediate(() => { const res = new EventEmitter(); res.statusCode = status; onResponse(res); for (const c of chunks) res.emit('data', Buffer.from(c)); res.emit('end'); });
        return req;
    };
    const ok = await pinnedFetch(checked, seams({ requestImpl: reply(200, ['{"a":1}']) }))('http://homeassistant.local:8123/api/', { headers: { A: 'b' } });
    assert.equal(options.lookup, checked.lookup);
    assert.equal(ok.status, 200); assert.equal(await ok.text(), '{"a":1}');
    const url = 'http://homeassistant.local:8123/x';
    await assert.rejects(pinnedFetch(checked, seams({ requestImpl: reply(302, []) }))(url), /RedirectError/);
    await assert.rejects(pinnedFetch(checked, { maxBytes: 5, ...seams({ requestImpl: reply(200, ['x'.repeat(10)]) }) })(url), /TooLarge/);
    const hang = () => { const req = new EventEmitter(); req.end = () => {}; req.destroy = () => {}; return req; };
    await assert.rejects(pinnedFetch(checked, { timeoutMs: 30, ...seams({ requestImpl: hang }) })(url), /TimeoutError/);
    // Only the kit's own check result counts, and only for the host it checked.
    await assert.rejects(pinnedFetch(checked, seams({ requestImpl: reply(200, ['{}']) }))('http://other.local:8123/'), /bad-check/);
    assert.throws(() => pinnedFetch(() => {}), /bad-check/);
    assert.throws(() => pinnedFetch(null), /bad-check/);
});

test('Send with a keyring that can no longer open a saved key: says locked, and leaves the file alone', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-apply-locked-'));
    const file = path.join(dir, 'generated/mcp.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const before = JSON.stringify({ mcpServers: { reverie: { command: 'node' } } });
    fs.writeFileSync(file, before);
    const keyring = safeStorage(), backing = memoryStore();
    const store = new ConnectionStore({ store: backing, safeStorage: keyring, lookup: lanLookup, mcpFile: () => file });
    await store.save('home-assistant', { url: 'http://127.0.0.1:8123', token: SECRET });
    keyring.decryptString = () => { throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.'); };
    assert.deepEqual(store.apply(), { code: 'locked' });
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.match(copy.connectionResult({ code: 'locked' }).text, /keyring|unlock|locked/i);
});

test('Remove asks plainly, and with the voice service says the key stays in its config until the next Send', () => {
    assert.match(copy.connectionRemoveQuestion(true), /stays in the voice service's config until you next Send\.$/);
    assert.doesNotMatch(copy.connectionRemoveQuestion(false), /Send/);
    assert.match(fs.readFileSync('settings.js', 'utf8'), /copy\.connectionRemoveQuestion\(/);
});
