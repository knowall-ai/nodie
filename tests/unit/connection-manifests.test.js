const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '../..');
const registry = require('../../unmute-service/connections/index.cjs');
const { defineConnection } = require('../../unmute-service/connections/helpers.cjs');
const { CONNECTIONS } = registry;

test('connections.json is generated from the manifests and up to date', () => {
    execFileSync(process.execPath, [path.join(ROOT, 'unmute-service/connections/build.cjs'), '--check']);
    const listing = JSON.parse(fs.readFileSync(path.join(ROOT, 'unmute-service/connections/connections.json'), 'utf8'));
    assert.deepEqual(listing.connections.map(c => c.id), CONNECTIONS.map(c => c.id));
    // Data only: field definitions say which values are secret, and no value is ever written.
    for (const c of listing.connections) for (const field of c.fields) assert.deepEqual(Object.keys(field), ['key', 'kind', 'secret', 'required']);
});

test('every registry file is a manifest in the registry, and every manifest is a file of its own', () => {
    const files = fs.readdirSync(path.join(ROOT, 'unmute-service/connections')).filter(f => f.endsWith('.cjs') && !['index.cjs', 'helpers.cjs', 'build.cjs'].includes(f));
    assert.deepEqual(files.map(f => f.replace(/\.cjs$/, '')).sort(), CONNECTIONS.map(c => c.id).sort());
});

test('Settings, Settings → Connections and the store are views of the manifests', () => {
    const { CONNECTION_TYPES } = require('../../lib/connections');
    const { KINDS } = require('../../lib/connection-kinds');
    const { SERVER_NAMES } = require('../../lib/connection-store');
    assert.deepEqual(CONNECTION_TYPES.map(t => t.id), CONNECTIONS.filter(c => c.status).map(c => c.id));
    assert.deepEqual(CONNECTION_TYPES.filter(t => t.editable).map(t => t.id), CONNECTIONS.filter(c => c.settings).map(c => c.id));
    assert.deepEqual(Object.keys(KINDS), CONNECTIONS.filter(c => c.settings).map(c => c.id));
    for (const type of CONNECTION_TYPES) assert.equal(type.fields, registry.byId(type.id).fields);
    assert.deepEqual(SERVER_NAMES, { jellyfin: 'jellyfin', 'home-assistant': 'homeassistant', weather: 'weather' });
});

test('each bridge exists, is mounted, lists the tools its server serves, and keeps its results whole', () => {
    const backend = fs.readFileSync(path.join(ROOT, 'unmute-service/prepare-backend.py'), 'utf8');
    assert.match(backend, /connections\.json/);
    const override = fs.readFileSync(path.join(ROOT, 'unmute-service/compose.override.yml'), 'utf8');
    for (const c of CONNECTIONS.filter(c => c.bridge)) {
        assert.ok(fs.existsSync(path.join(ROOT, 'unmute-service', c.bridge.entry)), `${c.id} entry`);
        const compose = c.bridge.compose ? fs.readFileSync(path.join(ROOT, 'unmute-service', c.bridge.compose), 'utf8') : '';
        assert.ok(compose.includes(c.bridge.entry) || override.includes(c.bridge.entry), `${c.id} bridge is mounted`);
        const names = c.bridge.tools();
        assert.ok(names.length && names.every(name => /^[a-z_]+$/.test(name)), c.id);
    }
    assert.deepEqual(registry.condensePrefixes(), ['jellyfin.', 'downloads.', 'homeassistant.', 'weather.']);
});

test('local voice offers the skills of manifests with a local section, and an option replaces or turns one off', () => {
    const { LocalVoice } = require('../../lib/local-voice');
    const fake = { tools: [], handles: () => false, call: async () => ({}) };
    const voice = new LocalVoice({ jellyfin: fake, downloads: null, homeAssistant: fake });
    assert.deepEqual(voice.skills.map(s => s.id), CONNECTIONS.filter(c => c.local).map(c => c.id));
    assert.equal(voice.jellyfin, fake); assert.equal(voice.downloads, null);
    voice.jellyfin = null;
    assert.equal(voice.skills.find(s => s.id === 'jellyfin').skill, null);
});

test('a malformed manifest is refused when it is defined, not when it is first used', () => {
    const ok = { id: 'printer', name: 'Printer', description: 'Ink levels.', doc: 'docs/PRINTER.adoc', status: { probe: 'tool' } };
    assert.ok(defineConnection(ok));
    assert.throws(() => defineConnection({ ...ok, id: 'Printer!' }), /kebab-case/);
    assert.throws(() => defineConnection({ ...ok, fields: [{ key: 'pin', kind: 'password' }] }), /known kind/);
    assert.throws(() => defineConnection({ ...ok, status: { probe: 'ping' } }), /unknown probe/);
    assert.throws(() => defineConnection({ ...ok, bridge: { server: 'printer', entry: 'printer.cjs' } }), /prepare/);
    assert.throws(() => defineConnection({ ...ok, bridge: { server: 'Printer-1', entry: 'printer.cjs', prepare() {}, tools() {} } }), /lower-case/);
    assert.throws(() => defineConnection({ ...ok, settings: { normalise() {}, test() {} } }), /needs fields/);
});
