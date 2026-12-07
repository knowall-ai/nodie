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

test('LND kind refuses a non-read-only macaroon before any network call, whatever it is called', async () => {
    let calls = 0;
    const store = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, request: () => { calls++; throw new Error('no'); } });
    for (const mac of [ADMIN, INVOICE]) {
        assert.deepEqual(await store.save('lnd', { url: 'https://192.168.1.10:8080', macaroon: mac, certificate: CERT }), { code: 'not-read-only' });
        assert.deepEqual(await store.test('lnd', { url: 'https://192.168.1.10:8080', macaroon: mac, certificate: CERT }), { code: 'not-read-only' });
    }
    assert.equal(calls, 0);
    assert.equal(store.saved('lnd'), false);
    assert.throws(() => nodes.lndClient({ url: 'https://x:8080', macaroon: ADMIN, certificate: CERT }), /not-read-only/);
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
    await assert.rejects(client.get('/v1/invoices'), /not-allowed/);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].options.ca, CERT);
    assert.equal(seen[0].options.method, 'GET');
    assert.equal(seen[0].options.headers['Grpc-Metadata-macaroon'], READONLY.toLowerCase());
});

test('Bitcoin Core client: only read methods; the rpcwhitelist check uses a call that cannot change anything', async () => {
    const sent = [];
    const fetchImpl = async (url, options) => { const body = JSON.parse(options.body); sent.push(body.method); return body.method === 'sendrawtransaction' ? { ok: false, status: 403, text: async () => '' } : json({ result: { chain: 'main' }, error: null }); };
    const client = nodes.bitcoinClient({ url: 'http://192.168.1.10:8332', username: 'nodie', password: 'pw' }, { fetchImpl });
    await assert.rejects(client.call('sendtoaddress', ['bc1q', 1]), /not-allowed/);
    await assert.rejects(client.call('stop'), /not-allowed/);
    assert.deepEqual(sent, [], 'refused before reaching the node');
    assert.deepEqual(await client.call('getblockchaininfo'), { chain: 'main' });
    assert.equal(await client.checkRestricted(), true);
    assert.deepEqual(sent, ['getblockchaininfo', 'sendrawtransaction']);
    for (const method of nodes.READ_METHODS) { assert.match(method, /^(get|estimate|uptime)/); assert.doesNotMatch(method, /^(send|create|sign|wallet|stop|set|import|dump|backup|encrypt|abandon|bump|lock|generate|submit|prune|invalidate|add|disconnect|ban)/); }
});

test('Bitcoin Core: an RPC user that is not restricted by rpcwhitelist is never saved', async () => {
    // Unrestricted: sendrawtransaction("00") is accepted and fails to decode (-22), nothing is broadcast.
    const unrestricted = async (url, options) => JSON.parse(options.body).method === 'sendrawtransaction' ? json({ result: null, error: { code: -22, message: 'TX decode failed' } }, 500) : json({ result: {}, error: null });
    const store = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, fetchImpl: unrestricted });
    const input = { url: 'http://192.168.1.10:8332', username: 'nodie', password: 'pw' };
    assert.deepEqual(await store.save('bitcoin', input), { code: 'not-restricted' });
    assert.equal(store.saved('bitcoin'), false);
    const refused = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, fetchImpl: async () => ({ ok: false, status: 401, text: async () => '' }) });
    assert.deepEqual(await refused.test('bitcoin', input), { code: 'refused-credentials' });
    const notWhitelisted = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, fetchImpl: async () => ({ ok: false, status: 403, text: async () => '' }) });
    assert.deepEqual(await notWhitelisted.test('bitcoin', input), { code: 'not-whitelisted' });
    const restricted = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, fetchImpl: async (url, options) => JSON.parse(options.body).method === 'sendrawtransaction' ? { ok: false, status: 403, text: async () => '' } : json({ result: {}, error: null }) });
    assert.deepEqual(await restricted.save('bitcoin', input), { code: 'saved', restart: false });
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
    assert.deepEqual(await store.save('home-assistant', { url: 'http://192.168.1.10:8123', token: SECRET }), { code: 'saved', restart: true });
    assert.ok(!JSON.stringify(backing.data).includes(SECRET), 'not in the settings store in plain text');
    const settings = store.settings('home-assistant');
    assert.deepEqual(settings, { id: 'home-assistant', saved: true, values: { url: 'http://192.168.1.10:8123' }, secrets: { token: true }, secureStorage: true, pendingApply: true });
    assert.ok(!JSON.stringify(settings).includes(SECRET));
    // A blank token keeps the saved one; the main process can still use it.
    assert.equal((await store.save('home-assistant', { url: 'http://192.168.1.11:8123', token: '' })).code, 'saved');
    assert.equal(store.config('home-assistant').token, SECRET);
    // Results are codes only.
    for (const result of [await store.test('home-assistant', { url: 'http://192.168.1.10:8123', token: '' }), await store.save('home-assistant', { url: 'nope', token: SECRET })]) {
        assert.ok(Object.keys(result).every(key => ['code', 'warning', 'restart'].includes(key)));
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
    assert.deepEqual(await open.save('home-assistant', { url: 'https://ha.example.com', token: SECRET }), { code: 'saved', restart: true, warning: 'remote' });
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
    assert.deepEqual(store.apply(), { code: 'applied', restart: true });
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
    const base = { mcpFile: () => path.join(dir, 'generated/mcp.json'), homeAssistantFile: path.join(dir, 'none.json'), nodeStatusFile: path.join(dir, 'none.json'), timeoutMs: 200 };
    let status = await createConnections({ ...base, saved: id => id === 'home-assistant', pendingApply: () => true }).status();
    assert.deepEqual(status.items.find(i => i.id === 'home-assistant'), { id: 'home-assistant', state: 'needs-fixing', place: 'server', detail: 'not-applied' });
    status = await createConnections({ ...base, saved: id => id === 'home-assistant', pendingApply: () => false }).status();
    assert.deepEqual(status.items.find(i => i.id === 'home-assistant'), { id: 'home-assistant', state: 'set-up', place: 'server' });
    status = await createConnections({ ...base, saved: id => id === 'bitcoin' || id === 'lnd', check: async id => { if (id === 'lnd') { const e = new Error('x'); e.code = 'not-read-only'; throw e; } } }).status();
    assert.deepEqual(status.items.find(i => i.id === 'bitcoin'), { id: 'bitcoin', state: 'connected', detail: 'live' });
    assert.deepEqual(status.items.find(i => i.id === 'lnd'), { id: 'lnd', state: 'needs-fixing', detail: 'not-read-only' });
    assert.equal(copy.connectionStatus({ id: 'bitcoin', state: 'connected', detail: 'live' }).label, 'Connected');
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
    for (const code of ['ok', 'saved', 'removed', 'applied', 'not-saved', 'invalid', 'missing-secret', 'no-keyring', 'locked', 'remote-host', 'unreachable', 'timeout', 'refused-credentials', 'quota', 'bad-reply', 'tls', 'not-restricted', 'not-whitelisted', 'not-read-only', 'bad-macaroon', 'bad-certificate', 'no-server-config', 'failed', 'unknown']) {
        const words = copy.connectionResult({ code });
        assert.ok(words.text && ['ok', 'warn', 'off'].includes(words.tone), code);
    }
    assert.match(copy.connectionResult({ code: 'applied', restart: true }).text, /Restart the voice service/);
    assert.match(copy.connectionResult({ code: 'saved', restart: true }).text, /restart the voice service/);
    assert.match(copy.connectionResult({ code: 'ok', warning: 'remote' }).text, /outside your home network/);
});

test('main.js: the editing IPC is Settings-only, and nothing hands a saved secret to a page', () => {
    const main = fs.readFileSync('main.js', 'utf8');
    for (const channel of ['connection-types', 'connection-settings', 'connection-test', 'connection-save', 'connection-remove', 'connections-apply']) assert.match(main, new RegExp(`handle\\('${channel}',[^\\n]*,true\\);`), channel);
    assert.doesNotMatch(main, /handle\('[^']+',[^\n]*connectionStore\.config\(/, 'config() (decrypted) is never an IPC answer');
});
