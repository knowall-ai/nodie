/**
 * Settings result words per connection: a manifest's copy.results gives its own sentences for Test
 * and Save (never its status line), the store keeps the codes a manifest declares, and testBeforeSave works
 * for any manifest. No connection's wording shows for another.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
require('../../unmute-service/kit/testing.cjs');
const copy = require('../../modules/settings-copy');
const { defineConnection, fail } = require('../../unmute-service/connections/helpers.cjs');
const { ConnectionStore } = require('../../lib/connection-store');
const registry = require('../../unmute-service/connections/index.cjs');

const safeStorage = () => ({
    isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: text => Buffer.from('ENC:' + text), decryptString: buffer => buffer.toString().slice(4)
});
function memoryStore() { const data = {}; return { data, get: key => structuredClone(data[key]), set: (key, value) => { data[key] = structuredClone(value); }, delete: key => { delete data[key]; } }; }
const lanLookup = async () => [{ address: '192.168.1.10', family: 4 }];

test('a connection\'s own result sentence never shows for another connection', () => {
    const lnd = registry.byId('lnd').copy, bitcoin = registry.byId('bitcoin').copy;
    assert.match(copy.connectionResult({ code: 'not-read-only' }, lnd).text, /macaroon/);
    // Another connection with the same code (a photo library key that can do more than read): neutral words.
    for (const row of [undefined, {}, bitcoin]) assert.doesNotMatch(copy.connectionResult({ code: 'not-read-only' }, row).text, /macaroon/i);
    assert.doesNotMatch(copy.connectionResult({ code: 'tls' }).text, /tls\.cert|node/i);
    assert.doesNotMatch(copy.connectionResult({ code: 'not-restricted' }).text, /rpcwhitelist|bitcoin/i);
    assert.match(copy.connectionResult({ code: 'not-restricted' }, bitcoin).text, /rpcwhitelist/);
    // Every connection-specific sentence lives in a manifest, so the shared list names none of them.
    for (const c of registry.CONNECTIONS) for (const [code, text] of Object.entries(c.copy?.results || {})) {
        assert.equal(copy.connectionResult({ code }, c.copy).text, text, `${c.id}/${code}`);
        for (const other of registry.CONNECTIONS.filter(o => o !== c && !(o.copy?.results || {})[code])) assert.notEqual(copy.connectionResult({ code }, other.copy).text, text, `${c.id}/${code} leaks to ${other.id}`);
    }
});

// Status codes a connection row can carry (lib/connections.js), plus every code a manifest names.
const STATES = ['connected', 'set-up', 'not-set-up', 'unreachable', 'needs-fixing', 'stale', 'unknown', 'coming', 'checking'];
const SHARED_DETAILS = ['live', 'timeout', 'not-ready', 'no-health', 'bad-address', 'not-private', 'invalid', 'not-applied', 'refused', 'not-read-only', 'locked', 'no-server-config', 'local-partial', 'cant-listen', undefined];

test('the status line never uses Test and Save words: it is the row\'s own detail or the shared sentence', () => {
    for (const c of registry.CONNECTIONS) {
        const row = c.copy || {}, withoutResults = { ...row, results: undefined };
        const codes = new Set([...SHARED_DETAILS, ...Object.keys(row.results || {}), ...Object.keys(row.details || {}), ...Object.keys(row.labels || {})]);
        const resultWords = new Set(Object.values(row.results || {}));
        for (const state of STATES) for (const detail of codes) for (const place of ['here', 'server']) {
            const item = { id: c.id, state, detail, place, minutes: 90 };
            const shown = copy.connectionStatus(item, row);
            assert.deepEqual(shown, copy.connectionStatus(item, withoutResults), `${c.id} ${state}/${detail}`);
            if (!Object.values(row.details || {}).includes(shown.line)) assert.ok(!resultWords.has(shown.line), `${c.id} ${state}/${detail} shows a result sentence`);
        }
    }
    // The node rows never show a Save result sentence (such as "Not saved: that macaroon…") as their status.
    for (const id of ['lnd', 'bitcoin']) {
        // The Lightning row says what to do instead: a connection saved by an earlier build may hold a
        // pasted admin macaroon, and the fix is a read-only macaroon *path* (docs/LIGHTNING.adoc).
        assert.equal(copy.connectionStatus({ id, state: 'needs-fixing', detail: 'not-read-only' }, registry.byId(id).copy).line, id === 'lnd'
            ? 'The saved macaroon can do more than read, so Nodie will not use it. Save the path of a read-only macaroon (see the guide).'
            : 'It is not limited to reading, so Nodie will not use it. Set it up again with read-only access.');
        assert.equal(copy.connectionStatus({ id, state: 'needs-fixing', detail: 'refused' }, registry.byId(id).copy).line, 'It refused the saved password, key or token.');
    }
});

test('the store keeps codes a manifest declares, and testBeforeSave refuses to keep a failing setup for any manifest', async () => {
    const printer = defineConnection({
        id: 'printer', name: 'Printer', description: 'Ink.', status: { probe: 'sofa' },
        copy: { results: { 'auto-approve-user': 'Not saved: that user approves every request. Use one that asks first.' } },
        fields: [{ key: 'url', kind: 'address', required: true }, { key: 'token', kind: 'secret', required: true }],
        settings: { testBeforeSave: true, async test(config) { if (config.token === 'auto') fail('auto-approve-user'); if (config.token === 'odd') fail('something-undeclared'); } }
    });
    const kinds = { printer: { fields: printer.fields, ...printer.settings, resultCodes: Object.keys(printer.copy.results) } };
    const backing = memoryStore();
    const store = new ConnectionStore({ store: backing, safeStorage: safeStorage(), lookup: lanLookup, kinds });
    assert.deepEqual(await store.test('printer', { url: 'http://printer.lan', token: 'auto' }), { code: 'auto-approve-user' });
    assert.deepEqual(await store.test('printer', { url: 'http://printer.lan', token: 'odd' }), { code: 'failed' }, 'undeclared codes still collapse');
    assert.equal((await store.save('printer', { url: 'http://printer.lan', token: 'auto' })).code, 'auto-approve-user');
    assert.equal(store.saved('printer'), false, 'nothing kept when its test fails');
    assert.equal((await store.save('printer', { url: 'http://printer.lan', token: 'fine' })).code, 'saved');
    assert.equal(store.saved('printer'), true);
    assert.equal(copy.connectionResult({ code: 'auto-approve-user' }, printer.copy).text, printer.copy.results['auto-approve-user']);
    assert.equal(copy.connectionResult({ code: 'auto-approve-user' }, printer.copy).tone, 'warn');
    // The manifest check: codes are short words and sentences are text.
    assert.throws(() => defineConnection({ id: 'printer', name: 'P', description: 'P.', status: { probe: 'sofa' }, copy: { results: { 'Bad Code': 'x' } } }), /short lower-case/);
    assert.throws(() => defineConnection({ id: 'printer', name: 'P', description: 'P.', status: { probe: 'sofa' }, copy: { results: { odd: 3 } } }), /map codes to text/);
});

test('Settings Test and Save reach an address outside the home network over https only, even with the remote switch', async () => {
    const { KINDS } = require('../../lib/connection-kinds');
    const { seams } = require('../../unmute-service/kit/testing.cjs');
    const publicLookup = async () => [{ address: '203.0.113.7', family: 4 }];
    let sent = 0;
    const fetchImpl = async () => { sent++; return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) }; };
    const make = kinds => new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: publicLookup, allowRemote: () => true, fetchImpl, kinds });
    const store = make(KINDS);
    const token = 'token-value-1234567890abcdef';
    // A public address over plain http: refused before anything is sent, for every manifest with an address.
    for (const url of ['http://203.0.113.7:8123', 'http://ha.example.com:8123']) {
        assert.deepEqual(await store.test('home-assistant', { url, token }), { code: 'insecure-remote' }, url);
        assert.equal((await store.save('home-assistant', { url, token })).code, 'insecure-remote');
    }
    assert.deepEqual(await store.test('jellyfin', { url: 'http://203.0.113.7:8096', apiKey: 'a'.repeat(32), userId: '' }), { code: 'insecure-remote' });
    assert.equal(sent, 0, 'the key was never sent');
    assert.equal(store.saved('home-assistant'), false);
    // https to the same public address is allowed under the switch; the home network still works over http.
    assert.equal((await store.test('home-assistant', { url: 'https://ha.example.com:8123', token })).code, 'ok');
    const lan = new ConnectionStore({ store: memoryStore(), safeStorage: safeStorage(), lookup: lanLookup, allowRemote: () => true, fetchImpl, kinds: KINDS });
    assert.equal((await lan.test('home-assistant', { url: 'http://homeassistant.lan:8123', token })).code, 'ok');
    // A genuine check that required https cannot be reused for a plain-http call to the same host.
    const kit = require('../../unmute-service/kit/index.cjs');
    const { checkedEndpoint } = require('../../unmute-service/kit/hosts.cjs');
    const checked = await checkedEndpoint('https://ha.example.com:8123', { allowRemote: true, httpsForRemote: true, lookup: publicLookup });
    assert.equal(checked.refusal, null);
    await assert.rejects(kit.safeFetch('http://ha.example.com:8123/api/', { checked, ...seams({ fetchImpl }) }), error => error.code === 'insecure-remote');
    // Manifests can only opt out, explicitly; none does.
    assert.throws(() => defineConnection({ id: 'printer', fields: [{ key: 'url', kind: 'address' }], settings: { test() {}, httpsForRemote: true } }), /only be false/);
    assert.deepEqual(registry.CONNECTIONS.filter(c => c.settings && c.settings.httpsForRemote === false).map(c => c.id), []);
    assert.match(copy.connectionResult({ code: 'insecure-remote' }).text, /https/);
});
