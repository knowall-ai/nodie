/**
 * Settings result words per connection: a manifest's copy.results gives its own sentences for Test,
 * Save and its status line, the store keeps the codes a manifest declares, and testBeforeSave works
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
    // The status line uses them too.
    assert.match(copy.connectionStatus({ id: 'x', state: 'needs-fixing', detail: 'auto-approve-user' }, { results: { 'auto-approve-user': 'That user approves every request.' } }).line, /approves every request/);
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
