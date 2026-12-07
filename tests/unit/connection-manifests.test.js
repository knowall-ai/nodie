const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '../..');
const registry = require('../../unmute-service/connections/index.cjs');
const { defineConnection } = require('../../unmute-service/connections/helpers.cjs');
const { CONNECTIONS } = registry;

test('the connection list is generated when it is needed, never committed', () => {
    assert.ok(!fs.existsSync(path.join(ROOT, 'unmute-service/connections/connections.json')), 'nothing to keep in step by hand');
    const listing = JSON.parse(execFileSync(process.execPath, [path.join(ROOT, 'unmute-service/connections/build.cjs')], { encoding: 'utf8' }));
    assert.deepEqual(listing.connections.map(c => c.id), CONNECTIONS.map(c => c.id));
    // Data only: field definitions say which values are secret, and no value is ever written.
    for (const c of listing.connections) for (const field of c.fields) assert.deepEqual(Object.keys(field), ['key', 'kind', 'secret', 'required']);
});

test('the registry is the folder: every manifest file is loaded, ordered by `order` then id', () => {
    const orders = CONNECTIONS.map(c => [c.order ?? Infinity, c.id]);
    for (let i = 1; i < orders.length; i++) assert.ok(orders[i - 1][0] < orders[i][0] || (orders[i - 1][0] === orders[i][0] && orders[i - 1][1] < orders[i][1]), `${orders[i - 1][1]} before ${orders[i][1]}`);
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'unmute-service/connections/index.cjs'), 'utf8'), /require\('\.\/[a-z-]+\.cjs'\)(?<!helpers\.cjs'\))/, 'no hand-kept list of manifests');
    assert.throws(() => defineConnection({ id: 'printer', order: 1.5 }), /order must be a whole number/);
    // Payments sits right after LND.
    const ids = CONNECTIONS.map(c => c.id);
    assert.equal(ids.indexOf('payments'), ids.indexOf('lnd') + 1);
});

test('the registry loads only plain files named <id>.cjs: never a dotfile, folder, link or backup copy', () => {
    const os = require('node:os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-manifests-'));
    try {
        for (const name of ['printer.cjs', 'jellyfin.bak.cjs', '.hidden.cjs', 'Upper.cjs', 'notes.js', 'index.cjs', 'helpers.cjs', 'build.cjs']) fs.writeFileSync(path.join(dir, name), 'throw new Error("must not load")');
        fs.mkdirSync(path.join(dir, 'folder.cjs'));
        fs.symlinkSync(path.join(dir, 'printer.cjs'), path.join(dir, 'linked.cjs'));
        assert.deepEqual(registry.manifestFiles(dir), ['printer.cjs']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('every registry file is a manifest in the registry, and every manifest is a file of its own', () => {
    const files = registry.manifestFiles(path.join(ROOT, 'unmute-service/connections'));
    // Nothing in the folder looks like a manifest but is skipped.
    assert.deepEqual(fs.readdirSync(path.join(ROOT, 'unmute-service/connections')).filter(f => f.endsWith('.cjs') && !['index.cjs', 'helpers.cjs', 'build.cjs'].includes(f)).sort(), files);
    // Each manifest file is named after its id.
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
    // Derived, not hand-kept: every Settings connection whose bridge Settings can write, named by its server.
    assert.deepEqual(SERVER_NAMES, Object.fromEntries(CONNECTIONS.filter(c => c.settings && c.bridge?.serverEntry).map(c => [c.id, c.bridge.server])));
    assert.equal(new Set(Object.values(SERVER_NAMES)).size, Object.keys(SERVER_NAMES).length, 'no two connections share a server');
    for (const [id, server] of Object.entries(SERVER_NAMES)) assert.match(server, /^[a-z][a-z0-9]*$/, id);
});

test('each bridge exists, is mounted, lists the tools its server serves, and keeps its results whole', () => {
    const backend = fs.readFileSync(path.join(ROOT, 'unmute-service/prepare-backend.py'), 'utf8');
    assert.match(backend, /connections'\) \/ 'build\.cjs'/, 'prepare-backend.py lists the bridges from the manifests');
    const override = fs.readFileSync(path.join(ROOT, 'unmute-service/compose.override.yml'), 'utf8');
    for (const c of CONNECTIONS.filter(c => c.bridge)) {
        assert.ok(fs.existsSync(path.join(ROOT, 'unmute-service', c.bridge.entry)), `${c.id} entry`);
        const compose = c.bridge.compose ? fs.readFileSync(path.join(ROOT, 'unmute-service', c.bridge.compose), 'utf8') : '';
        assert.ok(compose.includes(c.bridge.entry) || override.includes(c.bridge.entry), `${c.id} bridge is mounted`);
        const names = c.bridge.tools();
        assert.ok(names.length && names.every(name => /^[a-z_]+$/.test(name)), c.id);
    }
    // Every bridge's results are kept whole: one prefix per bridge, its own server name, in registry order.
    const prefixes = registry.condensePrefixes();
    assert.deepEqual(prefixes, CONNECTIONS.filter(c => c.bridge).map(c => `${c.bridge.server}.`));
    assert.equal(new Set(prefixes).size, prefixes.length, 'no duplicate prefixes');
    for (const prefix of prefixes) assert.match(prefix, /^[a-z][a-z0-9]*\.$/);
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
    const bridge = { server: 'printer', entry: 'printer.cjs', tools: () => ['printer_ink'], prepare: () => null };
    const ok = { id: 'printer', name: 'Printer', description: 'Ink levels.', doc: 'docs/PRINTER.adoc', status: { probe: 'tool', localFile: () => null, validate: () => true }, bridge };
    assert.ok(defineConnection(ok));
    assert.throws(() => defineConnection({ ...ok, id: 'Printer!' }), /kebab-case/);
    assert.throws(() => defineConnection({ ...ok, fields: [{ key: 'pin', kind: 'password' }] }), /known kind/);
    assert.throws(() => defineConnection({ ...ok, status: { probe: 'ping' } }), /unknown probe/);
    assert.throws(() => defineConnection({ ...ok, bridge: { server: 'printer', entry: 'printer.cjs' } }), /prepare/);
    assert.throws(() => defineConnection({ ...ok, bridge: { ...bridge, server: 'Printer-1' } }), /lower-case/);
    assert.throws(() => defineConnection({ ...ok, settings: { test() {} } }), /needs fields/);
    // Strict: a misspelt or misplaced key is refused, not silently ignored.
    assert.throws(() => defineConnection({ ...ok, decription: 'x' }), /unknown key decription/);
    assert.throws(() => defineConnection({ ...ok, bridge: { ...bridge, prefix: 'printer.' } }), /unknown bridge key prefix/);
    assert.throws(() => defineConnection({ ...ok, local: { option: 'printer', create() {}, topics() {} } }), /unknown local key topics/);
    assert.throws(() => defineConnection({ ...ok, settings: { test() {}, normalize() {} }, fields: [{ key: 'url', kind: 'address' }] }), /unknown settings key normalize/);
    assert.throws(() => defineConnection({ ...ok, status: { ...ok.status, file: 'x' } }), /unknown status key file/);
    assert.throws(() => defineConnection({ ...ok, fields: [{ key: 'url', kind: 'address', lable: 'Address' }] }), /unknown lable/);
    // A tool probe reads the bridge's setup: it needs the bridge and a validator.
    assert.throws(() => defineConnection({ ...ok, bridge: undefined }), /tool probe needs a bridge/);
    assert.throws(() => defineConnection({ ...ok, status: { probe: 'tool', localFile: () => null } }), /tool probe needs/);
    // The shared form shows only what it can render; the rest belongs in the setup file.
    assert.throws(() => defineConnection({ ...ok, fields: [{ key: 'players', kind: 'objects', fields: [{ key: 'entity', kind: 'text' }] }], settings: { test() {} } }), /Settings cannot show players \(objects\)/);
    assert.throws(() => defineConnection({ ...ok, fields: [{ key: 'mode', kind: 'enum' }] }), /enum needs values/);
});

test('prepare() returns one entry; the registry files it under the manifest\'s server name', () => {
    const { mcpServers } = registry;
    const entries = mcpServers(() => null);
    assert.deepEqual(Object.keys(entries).filter(key => !CONNECTIONS.some(c => c.bridge?.server === key)), [], 'only manifest server names');
    const { checkEntry } = require('../../unmute-service/connections/helpers.cjs');
    assert.equal(checkEntry('x', null), null);
    assert.throws(() => checkEntry('x', { jellyfin: { command: 'node', args: [] } }), /one MCP server entry/);
    assert.deepEqual(checkEntry('x', { command: 'node', args: ['/app/nodie/x.cjs'], env: {} }).args, ['/app/nodie/x.cjs']);
});

test('one field vocabulary: manifests and the kit share kinds and validation, and Settings defaults to it', () => {
    const { validateFields } = require('../../unmute-service/kit/config.cjs');
    const fields = [
        { key: 'url', kind: 'url', query: true, required: true },
        { key: 'port', kind: 'integer', min: 1, max: 65535, default: 8080 },
        { key: 'enabled', kind: 'boolean' },
        { key: 'quiet', kind: 'time-range' },
        { key: 'at', kind: 'time' },
        { key: 'mode', kind: 'enum', values: ['fast', 'slow'] },
        { key: 'tags', kind: 'list', max: 3 },
        { key: 'owner', kind: 'group', fields: [{ key: 'name', kind: 'text', required: true }] },
        { key: 'players', kind: 'objects', max: 4, fields: [{ key: 'entity', kind: 'text', pattern: /^media_player\.\w+$/, required: true }, { key: 'name', kind: 'text' }] }
    ];
    const good = validateFields(fields, { url: 'https://feeds.example/rss?channel=abc', enabled: 'true', quiet: '22:00-07:00', at: '07:30', mode: 'slow', tags: ['a'], owner: { name: 'Owner' }, players: [{ entity: 'media_player.kitchen' }, { entity: 'media_player.lounge', name: 'Lounge' }] });
    assert.equal(good.ok, true, JSON.stringify(good.errors));
    assert.deepEqual(good.value.quiet, { from: '22:00', to: '07:00' });
    assert.equal(good.value.port, 8080);
    assert.equal(good.value.enabled, true);
    assert.equal(good.value.url, 'https://feeds.example/rss?channel=abc');
    const bad = validateFields(fields, { url: 'https://a.example/?q=1#x', at: '25:00', quiet: '22:00', mode: 'medium', tags: ['a', 'b', 'c', 'd'], owner: {}, players: [{ entity: 'light.kitchen' }] });
    assert.deepEqual(bad.errors, { url: 'url', at: 'pattern', quiet: 'pattern', mode: 'type', tags: 'range', 'owner.name': 'required', 'players.0.entity': 'pattern' });
    assert.equal(validateFields([{ key: 'url', kind: 'address' }], { url: 'http://h.local/?q=1' }).errors.url, 'url', 'an address never carries a query');
    // A Settings form with no normalise of its own is checked against its fields, and keeps the setup file's extras.
    const printer = defineConnection({ id: 'printer', fields: [{ key: 'url', kind: 'address', required: true }, { key: 'copies', kind: 'integer', min: 1, max: 9 }], settings: { test() {} } });
    assert.deepEqual(printer.settings.normalise({ url: 'http://printer.lan/', copies: '2' }, { tray: 'A' }), { tray: 'A', url: 'http://printer.lan', copies: 2 });
    assert.throws(() => printer.settings.normalise({ url: 'http://printer.lan', copies: '12' }), error => error.code === 'invalid');
    for (const c of CONNECTIONS) for (const field of c.fields) assert.ok(require('../../unmute-service/kit/config.cjs').FIELD_KINDS.includes(field.kind), `${c.id}.${field.key}`);
});

test('the registry loads without lib/: manifests require Electron-side code only inside functions', () => {
    // prepare-memory.cjs and build.cjs run where lib/ may not be (the container, a copied service folder).
    const work = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'nodie-registry-'));
    try {
        fs.cpSync(path.join(ROOT, 'unmute-service'), path.join(work, 'unmute-service'), { recursive: true, filter: source => !/[\\/](generated|node_modules)$/.test(source) });
        assert.ok(!fs.existsSync(path.join(work, 'lib')));
        const out = execFileSync(process.execPath, ['-e', `
            const registry = require(${JSON.stringify(path.join(work, 'unmute-service/connections/index.cjs'))});
            const listing = registry.describe();
            const servers = registry.mcpServers(() => null);
            process.stdout.write(JSON.stringify({ ids: listing.connections.map(c => c.id), servers: Object.keys(servers) }));
        `], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: work } });
        const result = JSON.parse(out);
        assert.deepEqual(result.ids, CONNECTIONS.map(c => c.id));
        assert.deepEqual(result.servers, [], 'nothing is set up in an empty home');
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
    // And no manifest has a top-level require of lib/ that the copy above could miss.
    for (const file of fs.readdirSync(path.join(ROOT, 'unmute-service/connections')).filter(f => f.endsWith('.cjs'))) {
        const top = fs.readFileSync(path.join(ROOT, 'unmute-service/connections', file), 'utf8').split('\n').filter(line => /^(const|let|var|module\.exports)\b.*require\(['"]\.\.\/\.\.\/lib/.test(line) && !/=>/.test(line));
        assert.deepEqual(top, [], file);
    }
});

test('local skills are built from a context, and an explicit undefined turns a skill off', async () => {
    const { LocalVoice } = require('../../lib/local-voice');
    const off = new LocalVoice({ jellyfin: undefined, downloads: null, homeAssistant: undefined });
    assert.equal(off.jellyfin, null);
    assert.equal(off.homeAssistant, null);
    // The default context allows nothing remote and has no saved connections.
    let seen;
    const created = new LocalVoice({ connections: { config: () => null, saved: id => (seen = id, null) } });
    assert.ok(created.homeAssistant);
    assert.equal(created.jellyfin, null, 'no setup, no skill');
    created.homeAssistant.client();
    assert.equal(seen, 'home-assistant', 'the skill reads the saved connection through the context');
    // The turn itself reaching a skill is checked in jellyfin.test.js (local voice on a media turn).
});

test('Settings forms show list fields as one text box: one item per line, commas kept inside an item', () => {
    const { formList, listText } = require('../../unmute-service/connections/helpers.cjs');
    assert.deepEqual(formList('Family, Holidays\r\n Garden \n\n'), ['Family, Holidays', 'Garden'], 'a comma never splits an item: "Cornwall, 2019" is one album');
    assert.deepEqual(formList('Cornwall, 2019'), ['Cornwall, 2019']);
    assert.equal(formList(' \n \n'), '', 'an empty list counts as missing');
    assert.deepEqual(formList(['a']), ['a']);
    assert.equal(listText(['Family 2024', 'Cornwall, 2019', ' ']), 'Family 2024\nCornwall, 2019', 'kept one item per line, the same text the form shows');
    assert.deepEqual(formList(listText(['Cornwall, 2019', 'Gran'])), ['Cornwall, 2019', 'Gran'], 'what is saved reads back as the same items');
    const photos = defineConnection({ id: 'photos', fields: [{ key: 'url', kind: 'address', required: true }, { key: 'albums', kind: 'list', required: true, max: 2 }, { key: 'people', kind: 'list' }], settings: { test() {} } });
    assert.deepEqual(photos.settings.normalise({ url: 'http://photos.lan', albums: 'Family\nHolidays, 2019', people: '' }), { url: 'http://photos.lan', albums: ['Family', 'Holidays, 2019'] });
    assert.throws(() => photos.settings.normalise({ url: 'http://photos.lan', albums: ' ' }), error => error.code === 'invalid', 'a required list may not be blank');
    assert.throws(() => photos.settings.normalise({ url: 'http://photos.lan', albums: 'a\nb\nc' }), error => error.code === 'invalid', 'max items still applies');
    assert.throws(() => defineConnection({ id: 'photos', fields: [{ key: 'owner', kind: 'group', fields: [{ key: 'name', kind: 'text' }] }], settings: { test() {} } }), /Settings cannot show owner \(group\)/);
});

test('a live probe: the app runs its own read-only check; without one the row is unknown; only fixed codes leave', async () => {
    const { probeFor, createConnections } = require('../../lib/connections');
    const manifest = defineConnection({ id: 'photos', name: 'Photos', description: 'Family photos.', status: { probe: 'live' } });
    const type = { id: manifest.id, name: manifest.name, description: manifest.description, fields: [], probe: probeFor(manifest) };
    let given;
    const live = { photos: async signal => { given = signal; return { state: 'needs-fixing', detail: 'not-read-only', place: 'here', address: 'http://secret.lan' }; } };
    const row = async options => (await createConnections({ types: [type], ...options }).status()).items.find(item => item.id === 'photos');
    assert.deepEqual(await row({ live }), { id: 'photos', state: 'needs-fixing', detail: 'not-read-only', place: 'here' });
    assert.ok(given instanceof AbortSignal);
    assert.deepEqual(await row({}), { id: 'photos', state: 'unknown' });
    const slow = { photos: () => new Promise(() => {}) };
    assert.deepEqual((await createConnections({ types: [{ ...type, timeoutState: 'unreachable' }], live: slow, timeoutMs: 50 }).status()).items[0], { id: 'photos', state: 'unreachable', detail: 'timeout' });
});
