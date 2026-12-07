const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CONNECTION_TYPES, STATES, DETAILS, createConnections, publicStatus, healthUrl } = require('../../lib/connections');
const copy = require('../../modules/settings-copy');
// A row's words: the shared lines plus its manifest's own copy, as Settings shows them.
const { FIELD_KINDS } = require('../../unmute-service/kit/config.cjs');
const words = item => copy.connectionStatus(item, require('../../unmute-service/connections/index.cjs').byId(item.id)?.copy);

const SECRET_TOKEN = 'secretTOKENabcdefghij0123456789xyz';
const SECRET_KEY = 'JellyKey0123456789abcdef';
const PRIVATE_HOST = 'ha.private-house.example';
const BACKEND_HOST = 'voicebox.private-house.example';

function workdir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-connections-')); }
function writeFile(file, value, mode = 0o600) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode }); fs.chmodSync(file, mode); return file; }
const json = body => ({ ok: true, status: 200, body: null, text: async () => JSON.stringify(body) });
const homeAssistant = { url: `http://${PRIVATE_HOST}:8123`, token: SECRET_TOKEN };
const weather = { apiKey: 'WeatherKey0123456789abcdef', latitude: 51.5, longitude: -0.1 };
const jellyfin = { url: 'http://192.168.1.20:8096', apiKey: SECRET_KEY };

/** Every probe stubbed so each test changes only what it is about. */
function setup(dir, overrides = {}) {
    return createConnections({
        mode: () => 'unmute', backendUrl: () => `ws://${BACKEND_HOST}:8000`,
        fetch: async () => json({ ok: true }), memory: async () => ({ status: 'connected' }),
        sofaAvailable: async () => true, voiceServiceRunning: () => true,
        getConfig: key => key === 'JELLYFIN_CONFIG_PATH' ? path.join(dir, 'jellyfin.json') : null, mcpFile: () => path.join(dir, 'generated/mcp.json'),
        configDir: dir,
        serverStatusFile: path.join(dir, 'events/server-status.json'), nodeStatusFile: path.join(dir, 'events/node-status.json'),
        now: () => Date.parse('2026-12-07T12:00:00Z'), timeoutMs: 200, ...overrides
    });
}
const byId = status => Object.fromEntries(status.items.map(item => [item.id, item]));

test('registry: every type has an id, name, description, fields and a probe; settings.html has exactly one row per type', () => {
    const ids = CONNECTION_TYPES.map(type => type.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const type of CONNECTION_TYPES) {
        assert.match(type.id, /^[a-z-]+$/);
        assert.ok(type.name && type.description && Array.isArray(type.fields) && typeof type.probe === 'function', type.id);
        for (const field of type.fields) assert.ok(FIELD_KINDS.includes(field.kind), `${type.id}.${field.key}`);
        if (type.doc) assert.ok(fs.existsSync(type.doc), `${type.id} points at a doc that exists: ${type.doc}`);
    }
    // Rows with a form of their own are in the page, first; settings.js builds the rest from the manifests, in order.
    const html = fs.readFileSync('settings.html', 'utf8');
    const rows = [...html.matchAll(/data-connection="([a-z-]+)"/g)].map(m => m[1]);
    assert.deepEqual(rows, ['voice', 'memory']);
    assert.deepEqual(ids.slice(0, rows.length), rows);
    for (const type of CONNECTION_TYPES.filter(type => rows.includes(type.id))) assert.ok(html.includes(`<code>${type.doc}</code>`), `${type.id} row names its doc`);
    assert.ok(ids.includes('media-announcements') && ids.includes('youtube'), 'the announcement sources have rows');
});

test('voice service (Unmute): health ok → Connected, not ok → Needs fixing, other answers → Can\'t check', async () => {
    const dir = workdir();
    const calls = [];
    const fetchOk = async (url, options) => { calls.push({ url, options }); return json({ ok: true, tts_up: true }); };
    assert.deepEqual(byId(await setup(dir, { fetch: fetchOk }).status()).voice, { id: 'voice', state: 'connected' });
    assert.equal(calls[0].url, `http://${BACKEND_HOST}:8000/v1/health`);
    assert.equal(calls[0].options.redirect, 'error', 'never follows a redirect elsewhere');
    assert.deepEqual(byId(await setup(dir, { fetch: async () => json({ ok: false }) }).status()).voice, { id: 'voice', state: 'needs-fixing', detail: 'not-ready' });
    assert.deepEqual(byId(await setup(dir, { fetch: async () => ({ ok: false, status: 404, text: async () => 'Not found' }) }).status()).voice, { id: 'voice', state: 'unknown', detail: 'no-health' });
    assert.deepEqual(byId(await setup(dir, { fetch: async () => { throw new TypeError('fetch failed: ECONNREFUSED ' + BACKEND_HOST); } }).status()).voice, { id: 'voice', state: 'unreachable' });
    assert.deepEqual(byId(await setup(dir, { backendUrl: () => 'not a url' }).status()).voice, { id: 'voice', state: 'needs-fixing', detail: 'bad-address' });
});

test('voice service: a hung health check times out as Can\'t reach, and the request is aborted', async () => {
    const dir = workdir();
    let aborted = false;
    const hang = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }));
    const started = Date.now();
    const status = await setup(dir, { fetch: hang, timeoutMs: 50 }).status();
    assert.ok(Date.now() - started < 1000);
    assert.deepEqual(byId(status).voice, { id: 'voice', state: 'unreachable', detail: 'timeout' });
    assert.ok(aborted);
});

test('every probe is time-limited: a hung memory, Sofa or local-voice check cannot hold up the list', async () => {
    const dir = workdir();
    const never = () => new Promise(() => {});
    const status = byId(await setup(dir, { memory: never, sofaAvailable: never, timeoutMs: 40 }).status());
    assert.deepEqual(status.memory, { id: 'memory', state: 'unreachable', detail: 'timeout' });
    assert.deepEqual(status.sofa, { id: 'sofa', state: 'unknown', detail: 'timeout' });
    const local = byId(await setup(dir, { mode: () => 'local', localHealth: never, timeoutMs: 40 }).status());
    assert.deepEqual(local.voice, { id: 'voice', state: 'unreachable', detail: 'timeout' });
});

test('healthUrl: ws→http, wss→https, keeps a path, refuses credentials in the address', () => {
    assert.equal(healthUrl('ws://localhost:8000'), 'http://localhost:8000/v1/health');
    assert.equal(healthUrl('wss://box.example/unmute/'), 'https://box.example/unmute/v1/health');
    assert.throws(() => healthUrl('ws://user:pass@box.example'));
    assert.throws(() => healthUrl('http://box.example'));
});

test('voice service (local voice): ready → Connected on this computer; missing parts → Needs fixing', async () => {
    const dir = workdir();
    assert.deepEqual(byId(await setup(dir, { mode: () => 'local', localHealth: async () => ({ ready: true }) }).status()).voice, { id: 'voice', state: 'connected', place: 'here' });
    assert.deepEqual(byId(await setup(dir, { mode: () => 'local', localHealth: async () => ({ ready: false, unavailable: ['speech'] }) }).status()).voice, { id: 'voice', state: 'needs-fixing', place: 'here', detail: 'local-partial' });
});

test('memory: connected / not configured / unavailable', async () => {
    const dir = workdir();
    const memory = async value => byId(await setup(dir, { memory: async () => value }).status()).memory;
    assert.deepEqual(await memory({ status: 'connected', total: 3 }), { id: 'memory', state: 'connected' });
    assert.deepEqual(await memory({ status: 'not-configured', reason: 'x' }), { id: 'memory', state: 'not-set-up' });
    assert.deepEqual(await memory({ status: 'unavailable', reason: 'x' }), { id: 'memory', state: 'unreachable' });
});

test('tools in local voice: valid private file → Set up here; missing → Not set up; shared or broken file → Needs fixing', async () => {
    const dir = workdir();
    const local = async () => byId(await setup(dir, { mode: () => 'local' }).status());
    let status = await local();
    for (const id of ['jellyfin', 'home-assistant', 'weather']) assert.deepEqual(status[id], { id, state: 'not-set-up', place: 'here' });
    writeFile(path.join(dir, 'home-assistant.json'), homeAssistant);
    writeFile(path.join(dir, 'weather.json'), weather);
    writeFile(path.join(dir, 'jellyfin.json'), jellyfin);
    status = await local();
    for (const id of ['jellyfin', 'home-assistant', 'weather']) assert.deepEqual(status[id], { id, state: 'set-up', place: 'here' });
    if (process.platform !== 'win32') {
        fs.chmodSync(path.join(dir, 'home-assistant.json'), 0o644);
        assert.deepEqual((await local())['home-assistant'], { id: 'home-assistant', state: 'needs-fixing', place: 'here', detail: 'not-private' });
    }
    writeFile(path.join(dir, 'weather.json'), { apiKey: 'short' });
    assert.deepEqual((await local()).weather, { id: 'weather', state: 'needs-fixing', place: 'here', detail: 'invalid' });
    writeFile(path.join(dir, 'jellyfin.json'), '{not json');
    assert.deepEqual((await local()).jellyfin, { id: 'jellyfin', state: 'needs-fixing', place: 'here', detail: 'invalid' });
});

test('jellyfin in local voice: no JELLYFIN_CONFIG_PATH → Not set up', async () => {
    const dir = workdir();
    assert.deepEqual(byId(await setup(dir, { mode: () => 'local', getConfig: () => null }).status()).jellyfin, { id: 'jellyfin', state: 'not-set-up', place: 'here' });
});

test('tools in Unmute: the generated server list decides; without it Nodie says she can\'t check from here', async () => {
    const dir = workdir();
    let status = byId(await setup(dir).status());
    for (const id of ['jellyfin', 'home-assistant', 'weather']) assert.deepEqual(status[id], { id, state: 'unknown', place: 'server', detail: 'no-server-config' });
    writeFile(path.join(dir, 'generated/mcp.json'), { mcpServers: { reverie: {}, homeassistant: { env: { HA_URL: `http://${PRIVATE_HOST}`, HA_TOKEN: SECRET_TOKEN } } } });
    writeFile(path.join(dir, 'weather.json'), weather);
    status = byId(await setup(dir).status());
    assert.deepEqual(status['home-assistant'], { id: 'home-assistant', state: 'set-up', place: 'server' });
    assert.deepEqual(status.weather, { id: 'weather', state: 'needs-fixing', place: 'server', detail: 'not-applied' }, 'set up here but never given to the voice service');
    assert.deepEqual(status.jellyfin, { id: 'jellyfin', state: 'not-set-up', place: 'server' });
});

test('Sofa Launcher: socket and voice service → Connected; no socket → Not found; socket but no voice service → Needs fixing', async () => {
    const dir = workdir();
    const sofa = async (available, running) => byId(await setup(dir, { sofaAvailable: async () => available, voiceServiceRunning: () => running }).status()).sofa;
    assert.deepEqual(await sofa(true, true), { id: 'sofa', state: 'connected' });
    assert.deepEqual(await sofa(false, true), { id: 'sofa', state: 'not-set-up', detail: 'no-socket' });
    assert.deepEqual(await sofa(true, false), { id: 'sofa', state: 'needs-fixing', detail: 'voice-off' });
});

test('status feeds (server health, node): fresh → Connected, old → Out of date with minutes, missing → Not set up, broken → Needs fixing', async () => {
    const dir = workdir();
    const now = Date.parse('2026-12-07T12:00:00Z');
    let status = byId(await setup(dir).status());
    assert.deepEqual(status['server-health'], { id: 'server-health', state: 'not-set-up', detail: 'no-feed' });
    assert.deepEqual(status.bitcoin, { id: 'bitcoin', state: 'not-set-up', detail: 'no-feed' });
    writeFile(path.join(dir, 'events/server-status.json'), { state: 'checked', checkedAt: new Date(now - 60000).toISOString(), problems: [] });
    writeFile(path.join(dir, 'events/node-status.json'), { checkedAt: new Date(now - 30 * 60000).toISOString(), bitcoin: { state: 'checked' } });
    status = byId(await setup(dir).status());
    assert.deepEqual(status['server-health'], { id: 'server-health', state: 'connected' });
    assert.deepEqual(status.bitcoin, { id: 'bitcoin', state: 'stale', minutes: 30 });
    writeFile(path.join(dir, 'events/node-status.json'), { checkedAt: new Date(now).toISOString(), bitcoin: { state: 'unavailable' }, lightning: { state: 'unavailable' } });
    assert.deepEqual(byId(await setup(dir).status()).bitcoin, { id: 'bitcoin', state: 'unreachable' });
    writeFile(path.join(dir, 'events/server-status.json'), 'garbage');
    assert.deepEqual(byId(await setup(dir).status())['server-health'], { id: 'server-health', state: 'needs-fixing', detail: 'invalid' });
});

test('New episodes and films: the listener state maps to fixed codes; its address and titles never leave', async () => {
    const media = status => async () => byId(await setup(workdir(), { mediaStatus: async () => status }).status())['media-announcements'];
    const row = (state, detail) => ({ id: 'media-announcements', state, place: 'here', ...(detail ? { detail } : {}) });
    assert.deepEqual(await media({ state: 'off' })(), row('not-set-up', 'off'));
    assert.deepEqual(await media({ state: 'needs-secret' })(), row('not-set-up', 'needs-secret'));
    assert.deepEqual(await media({ state: 'invalid-address' })(), row('needs-fixing', 'bad-address'));
    assert.deepEqual(await media({ state: 'error', code: 'EADDRINUSE', host: '192.168.1.9', port: 8798 })(), row('needs-fixing', 'cant-listen'));
    assert.deepEqual(await media({ state: 'listening', host: '192.168.1.9', port: 8798 })(), row('set-up', 'waiting'));
    assert.deepEqual(await media({ state: 'listening', host: '192.168.1.9', port: 8798, last: { source: 'sonarr', outcome: 'announced', at: 1, title: 'Secret Show' } })(), row('connected', 'heard'));
    assert.deepEqual(await media({ state: 'listening', host: '192.168.1.9', port: 8798, last: { source: 'radarr', outcome: 'invalid', at: 1 } })(), row('set-up', 'waiting'), 'something it did not understand is not evidence');
    assert.deepEqual(await media(null)(), row('unknown'));
    const out = JSON.stringify(await media({ state: 'listening', host: '192.168.1.9', port: 8798, last: { source: 'sonarr', outcome: 'announced', at: 1, title: 'Secret Show' } })());
    assert.doesNotMatch(out, /192\.168|8798|Secret Show/);
    assert.equal(words(row('not-set-up', 'off')).label, 'Switched off');
    assert.match(words(row('not-set-up', 'needs-secret')).line, /MEDIA_WEBHOOK_SECRET/);
    assert.match(words(row('connected', 'heard')).line, /Sonarr or Radarr has been in touch/);
    assert.match(words(row('needs-fixing', 'bad-address')).line, /MEDIA_WEBHOOK_HOST/);
});

test('New YouTube videos: switched on, following and the last check decide; no channel names or ids leave', async () => {
    const yt = health => async () => byId(await setup(workdir(), { youtubeHealth: async () => health }).status()).youtube;
    const row = (state, detail) => ({ id: 'youtube', state, place: 'here', ...(detail ? { detail } : {}) });
    assert.deepEqual(await yt({ enabled: false, following: true })(), row('not-set-up', 'off'));
    assert.deepEqual(await yt({ enabled: true, following: false })(), row('not-set-up', 'no-channels'));
    assert.deepEqual(await yt({ enabled: true, following: true, lastCheck: null })(), row('set-up', 'waiting'));
    assert.deepEqual(await yt({ enabled: true, following: true, lastCheck: 1, checked: 2, failed: 0 })(), row('connected', 'heard'));
    assert.deepEqual(await yt({ enabled: true, following: true, lastCheck: 1, checked: 2, failed: 1 })(), row('connected', 'some-failed'));
    assert.deepEqual(await yt({ enabled: true, following: true, lastCheck: 1, checked: 2, failed: 2 })(), row('unreachable'));
    assert.deepEqual(await yt(null)(), row('unknown'));
    assert.match(words(row('unreachable')).line, /YouTube didn't answer/);
    assert.match(words(row('not-set-up', 'no-channels')).line, /aren't following any channels/);
});

test('YouTubeAnnouncer.health(): counts only, from the last check', async () => {
    const { YouTubeAnnouncer } = require('../../lib/youtube-announcements');
    const data = { youtubeChannels: [{ id: 'UC' + 'a'.repeat(22), name: 'Private Channel Name', enabled: true, addedAt: 1 }] };
    const store = { get: key => data[key], set: (key, value) => { data[key] = value; } };
    const announcer = new YouTubeAnnouncer({ enabled: () => true, store, fetch: async () => { throw Object.assign(new Error('down'), { code: 'network' }); }, deliver: () => {}, now: () => 1000 });
    assert.deepEqual(announcer.health(), { enabled: true, following: true, lastCheck: null, checked: 0, failed: 0 });
    await announcer.poll();
    const health = announcer.health();
    assert.deepEqual(health, { enabled: true, following: true, lastCheck: 1000, checked: 1, failed: 1 });
    assert.doesNotMatch(JSON.stringify(health), /Private Channel|UCa/);
});

test('nothing private crosses the IPC: no tokens, keys, hosts, paths or error text, only known codes', async () => {
    const dir = workdir();
    writeFile(path.join(dir, 'home-assistant.json'), homeAssistant);
    writeFile(path.join(dir, 'jellyfin.json'), jellyfin);
    writeFile(path.join(dir, 'generated/mcp.json'), { mcpServers: { homeassistant: { env: { HA_URL: `http://${PRIVATE_HOST}`, HA_TOKEN: SECRET_TOKEN } }, jellyfin: { env: { JELLYFIN_API_KEY: SECRET_KEY } } } });
    for (const mode of ['local', 'unmute']) {
        const status = await setup(dir, { mode: () => mode, localHealth: async () => ({ ready: false, unavailable: ['speech'], model: 'secret-model', note: BACKEND_HOST }), memory: async () => ({ status: 'unavailable', reason: `bolt://${PRIVATE_HOST}:7687 refused` }), fetch: async () => { throw new Error(`connect ECONNREFUSED ${BACKEND_HOST}`); } }).status();
        const text = JSON.stringify(status);
        for (const secret of [SECRET_TOKEN, SECRET_KEY, PRIVATE_HOST, BACKEND_HOST, '192.168.', dir, 'secret-model', 'ECONNREFUSED', 'refused']) assert.ok(!text.includes(secret), `${mode}: ${secret} must not leak`);
        assert.deepEqual(Object.keys(status).sort(), ['checkedAt', 'items', 'mode']);
        for (const item of status.items) {
            assert.ok(Object.keys(item).every(key => ['id', 'state', 'detail', 'place', 'minutes'].includes(key)), JSON.stringify(item));
            assert.ok(STATES.includes(item.state));
            if (item.detail) assert.ok(DETAILS.includes(item.detail));
        }
    }
});

test('publicStatus drops anything that is not a known code', () => {
    assert.deepEqual(publicStatus('x', { state: 'connected', detail: 'http://evil', place: 'mars', minutes: 1.5, reason: SECRET_TOKEN, url: PRIVATE_HOST }), { id: 'x', state: 'connected' });
    assert.deepEqual(publicStatus('x', { state: 'pwned' }), { id: 'x', state: 'unknown' });
    assert.deepEqual(publicStatus('x', null), { id: 'x', state: 'unknown' });
});

test('a probe that throws reads Can\'t check, and does not stop the others', async () => {
    const types = [{ id: 'a', probe: async () => { throw new Error(SECRET_TOKEN); } }, { id: 'b', probe: async () => ({ state: 'connected' }) }];
    const status = await createConnections({ types, timeoutMs: 100 }).status();
    assert.deepEqual(status.items, [{ id: 'a', state: 'unknown' }, { id: 'b', state: 'connected' }]);
});

test('overlapping checks share one run', async () => {
    let runs = 0;
    const connections = createConnections({ types: [{ id: 'a', probe: async () => { runs++; await new Promise(r => setTimeout(r, 20)); return { state: 'connected' }; } }] });
    await Promise.all([connections.status(), connections.status()]);
    assert.equal(runs, 1);
});

test('wording: every state and detail has plain words; "Connected" only for a live answer', () => {
    for (const type of CONNECTION_TYPES) {
        for (const state of [...STATES, 'checking']) {
            for (const detail of [undefined, ...DETAILS]) {
                for (const place of [undefined, 'here', 'server']) {
                    const said = words({ id: type.id, state, detail, place, minutes: 42 });
                    assert.ok(said.label && typeof said.line === 'string', `${type.id}/${state}/${detail}`);
                    assert.doesNotMatch(`${said.label} ${said.line}`, /undefined|null|NaN/);
                    assert.ok(['ok', 'warn', 'off', 'unknown'].includes(said.tone));
                }
            }
        }
    }
    assert.equal(words({ id: 'home-assistant', state: 'set-up', place: 'server' }).label, 'Set up');
    assert.equal(words({ id: 'weather', state: 'unknown', detail: 'no-server-config' }).label, "Can't check from here");
    assert.equal(words({ id: 'server-health', state: 'connected' }).label, 'Up to date');
    assert.equal(words({ id: 'sofa', state: 'not-set-up', detail: 'no-socket' }).label, 'Not found');
    assert.match(words({ id: 'bitcoin', state: 'stale', minutes: 130 }).line, /2 hours ago/);
});

test('the TV list value: what needs looking at first, else how many are set up', () => {
    assert.equal(copy.listStatus({ connections: [{ state: 'connected' }, { state: 'set-up' }, { state: 'not-set-up' }] }).connections, '2 set up');
    assert.equal(copy.listStatus({ connections: [{ state: 'connected' }, { state: 'stale' }] }).connections, '1 thing to look at');
    assert.equal(copy.listStatus({}).connections, '');
});

test('main.js: the status IPC is Settings-only and preload exposes only the status call', () => {
    const main = fs.readFileSync('main.js', 'utf8'), preload = fs.readFileSync('preload.js', 'utf8');
    assert.match(main, /handle\('connections-status',\(\)=>connections\.status\(\),true\);/);
    assert.match(preload, /connectionsStatus:\(\)=>ipcRenderer\.invoke\('connections-status'\)/);
});

test('Home Assistant row: a model server the intent check would refuse (outside, plain http) shows on the row, not only in a log', async () => {
    const dir = workdir();
    try {
        writeFile(path.join(dir, 'home-assistant.json'), homeAssistant);
        const publicLookup = async () => [{ address: '203.0.113.9', family: 4 }];
        // Local voice: the conversation's model (OLLAMA_URL) checks each change, under the AI switch.
        const local = values => setup(dir, { mode: () => 'local', getConfig: key => values[key] ?? null, lookup: publicLookup });
        let row = byId(await local({ OLLAMA_URL: 'http://llm.example.com:11434', NODIE_ALLOW_REMOTE_AI: '1' }).status())['home-assistant'];
        assert.deepEqual([row.state, row.detail], ['needs-fixing', 'intent-insecure-remote']);
        assert.match(words(row).line, /plain http, so every change is refused/);
        // Refused whatever the AI switch says: plain http outside, or any outside server with the switch off.
        row = byId(await local({ OLLAMA_URL: 'http://llm.example.com:11434' }).status())['home-assistant'];
        assert.deepEqual([row.state, row.detail], ['needs-fixing', 'intent-insecure-remote']);
        row = byId(await local({ OLLAMA_URL: 'https://llm.example.com:11434' }).status())['home-assistant'];
        assert.deepEqual([row.state, row.detail], ['needs-fixing', 'intent-remote-host']);
        assert.match(words(row).line, /remote AI is off/);
        // https, or a home-network model server: set up as before.
        assert.equal(byId(await local({ OLLAMA_URL: 'https://llm.example.com:11434', NODIE_ALLOW_REMOTE_AI: '1' }).status())['home-assistant'].state, 'set-up');
        assert.equal(byId(await local({ OLLAMA_URL: 'http://192.168.1.30:11434' }).status())['home-assistant'].state, 'set-up');
        // On the voice service: the bridge's own intent settings in mcp.json.
        const servers = env => writeFile(path.join(dir, 'generated/mcp.json'), { mcpServers: { homeassistant: { command: 'node', env } } });
        servers({ HA_INTENT_LLM_URL: 'http://203.0.113.9:11434', HA_INTENT_ALLOW_REMOTE: '1' });
        row = byId(await setup(dir, { lookup: publicLookup }).status())['home-assistant'];
        assert.deepEqual([row.state, row.place, row.detail], ['needs-fixing', 'server', 'intent-insecure-remote']);
        // A value the voice service fills in later cannot be checked from here.
        servers({ HA_INTENT_LLM_URL: '${KYUTAI_LLM_URL}', HA_INTENT_ALLOW_REMOTE: '1' });
        assert.equal(byId(await setup(dir, { lookup: publicLookup }).status())['home-assistant'].state, 'set-up');
        // Jellyseerr's request goes through the same check, so its row says so too.
        writeFile(path.join(dir, 'jellyseerr.json'), { url: 'http://192.168.1.21:5055', apiKey: 'b'.repeat(32), userId: 7 });
        const jellyseerr = byId(await local({ OLLAMA_URL: 'http://llm.example.com:11434', NODIE_ALLOW_REMOTE_AI: '1' }).status()).jellyseerr;
        assert.deepEqual([jellyseerr.state, jellyseerr.detail], ['needs-fixing', 'intent-insecure-remote']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
