/**
 * One remote switch for connections (NODIE_ALLOW_REMOTE_CONNECTIONS, or the older
 * NODIE_ALLOW_REMOTE_AI), read from Nodie's configuration and passed in explicitly: Settings Test,
 * saved connections, local voice and the bridges agree, and process.env is never consulted.
 */
// Unit-test fakes for the kit's transport are honoured only once this test module is loaded.
require('../../unmute-service/kit/testing.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REMOTE = 'http://203.0.113.7'; // a public address: allowed only with the owner's switch
const REMOTE_HTTPS = 'https://203.0.113.7'; // the same, over https: the only way it is used
const config = values => (key, fallback = null) => values[key] ?? fallback;

function withProcessEnv(t, values) {
    const before = { ...process.env };
    Object.assign(process.env, values);
    t.after(() => { for (const key of Object.keys(values)) if (!(key in before)) delete process.env[key]; Object.assign(process.env, before); });
}

test('Home Assistant in local voice: the switch comes from config, not process.env', async t => {
    // The old behaviour read process.env, which config.js never fills from .env.
    withProcessEnv(t, { NODIE_ALLOW_REMOTE_AI: '1', NODIE_ALLOW_REMOTE_CONNECTIONS: '1' });
    const { HomeAssistantSkill } = require('../../lib/home-assistant-skill');
    const calls = [];
    const fetchImpl = async url => { calls.push(url); return Response.json(String(url).endsWith('/api/states') ? [] : []); };
    const load = () => ({ url: `${REMOTE}:8123`, token: 'token-value-1234567890' });
    const refused = new HomeAssistantSkill({ load, fetchImpl });
    assert.match(JSON.parse(await refused.call('get_home_status', {}, { utterance: '' })).reason, /not on the local network/);
    assert.deepEqual(calls, []);
    // With the switch, a public address is still refused over plain http (the token would travel in the clear)...
    const insecure = new HomeAssistantSkill({ load, fetchImpl, allowRemote: () => true });
    assert.match(JSON.parse(await insecure.call('get_home_status', {}, { utterance: '' })).reason, /not https/);
    assert.deepEqual(calls, []);
    // ...and used over https.
    const allowed = new HomeAssistantSkill({ load: () => ({ ...load(), url: `${REMOTE_HTTPS}:8123` }), fetchImpl, allowRemote: () => true });
    assert.equal(JSON.parse(await allowed.call('get_home_status', {}, { utterance: '' })).status, 'ok');
    assert.ok(calls.length >= 1);
});

test('Jellyfin in local voice, from a connection saved in Settings, honours NODIE_ALLOW_REMOTE_CONNECTIONS', async t => {
    withProcessEnv(t, { NODIE_ALLOW_REMOTE_AI: '1' });
    const { createJellyfinSkill } = require('../../lib/jellyfin');
    const calls = [];
    const fetchImpl = async url => { calls.push(url); return Response.json({ Items: [], TotalRecordCount: 0 }); };
    const saved = () => ({ url: `${REMOTE}:8096`, apiKey: 'a'.repeat(32) });
    const off = createJellyfinSkill({ config: config({}), saved, fetchImpl });
    assert.equal((await off.call('search_library', { query: 'x' })).status, 'unavailable');
    assert.deepEqual(calls, []);
    // With the switch, plain http to a public address is still refused: https only outside the home network.
    const insecure = createJellyfinSkill({ config: config({ NODIE_ALLOW_REMOTE_CONNECTIONS: '1' }), saved, fetchImpl });
    const refused = await insecure.call('search_library', { query: 'x' });
    assert.equal(refused.status, 'unavailable');
    assert.match(refused.reason, /not https/);
    assert.deepEqual(calls, []);
    const savedHttps = () => ({ ...saved(), url: `${REMOTE_HTTPS}:8096` });
    const on = createJellyfinSkill({ config: config({ NODIE_ALLOW_REMOTE_CONNECTIONS: '1' }), saved: savedHttps, fetchImpl });
    assert.equal((await on.call('search_library', { query: 'x' })).status, 'ok');
    // The older AI switch still allows connections, as it did before Settings had its own.
    const legacy = createJellyfinSkill({ config: config({ NODIE_ALLOW_REMOTE_AI: 'true' }), saved: savedHttps, fetchImpl });
    assert.equal((await legacy.call('search_library', { query: 'x' })).status, 'ok');
});

test('the prepare scripts read the switch from config and pass it to the bridge', t => {
    withProcessEnv(t, { NODIE_ALLOW_REMOTE_AI: '1' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-remote-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'home-assistant.json');
    fs.writeFileSync(file, JSON.stringify({ url: `${REMOTE}:8123`, token: 'token-value-1234567890' }), { mode: 0o600 });
    const { homeAssistantMcpServer } = require('../../unmute-service/prepare-home-assistant.cjs');
    assert.equal(homeAssistantMcpServer({ configPath: file, getConfig: config({}) }).env.HA_ALLOW_REMOTE, undefined, 'process.env is not consulted');
    assert.equal(homeAssistantMcpServer({ configPath: file, getConfig: config({ NODIE_ALLOW_REMOTE_CONNECTIONS: '1' }) }).env.HA_ALLOW_REMOTE, '1');
    // A dotted LAN name needs no switch: it is checked by what it resolves to, on every request.
    const lan = path.join(dir, 'jellyfin.json');
    fs.writeFileSync(lan, JSON.stringify({ url: 'http://jellyfin.home.arpa:8096', apiKey: 'b'.repeat(32) }), { mode: 0o600 });
    const { jellyfinMcpServers } = require('../../unmute-service/prepare-jellyfin.cjs');
    assert.equal(jellyfinMcpServers(config({ JELLYFIN_CONFIG_PATH: lan })).jellyfin.env.JELLYFIN_URL, 'http://jellyfin.home.arpa:8096');
});

test('Settings: a LAN name passes Test with no switch and is not flagged as remote', async () => {
    const { checkAddress, isRemote } = require('../../lib/connection-kinds');
    const kind = {}, config = { url: 'http://ha.home.arpa:8123' };
    const lan = async () => [{ address: '192.168.1.5', family: 4 }];
    const checked = await checkAddress(kind, config, { lookup: lan });
    assert.equal(checked.refusal, null);
    assert.equal(await isRemote(kind, config, { lookup: lan }), false);
    const pub = async () => [{ address: '93.184.216.34', family: 4 }];
    assert.equal((await checkAddress(kind, config, { lookup: pub })).refusal, 'remote-host');
    // With the switch, a public address is used over https only (plain http would send the key in the clear).
    assert.equal((await checkAddress(kind, config, { lookup: pub, allowRemote: true })).refusal, 'insecure-remote');
    assert.equal((await checkAddress(kind, { url: 'https://ha.home.arpa:8123' }, { lookup: pub, allowRemote: true })).refusal, null);
    assert.equal(await isRemote(kind, config, { lookup: pub }), true);
});

test('Home Assistant intent model: the AI switch only, the same in the bridge and in local voice', () => {
    const { homeAssistantServerEntry } = require('../../unmute-service/prepare-home-assistant.cjs');
    const ha = { url: 'http://192.168.1.5:8123', token: 'token-value-1234567890', exclude: [] };
    const connectionsOnly = homeAssistantServerEntry(ha, undefined, { allowRemote: true, allowRemoteAi: false }).env;
    assert.equal(connectionsOnly.HA_ALLOW_REMOTE, '1');
    assert.equal(connectionsOnly.HA_INTENT_ALLOW_REMOTE, undefined, 'the connections switch does not open the model server');
    assert.equal(homeAssistantServerEntry(ha, undefined, { allowRemoteAi: true }).env.HA_INTENT_ALLOW_REMOTE, '1');
    const { intentSettings } = require('../../unmute-service/kit/intent.cjs');
    assert.equal(intentSettings({ HA_ALLOW_REMOTE: '1' }).allowRemote, false);
    assert.equal(intentSettings({ HA_INTENT_ALLOW_REMOTE: '1' }).allowRemote, true);
    // The bridge reads HA_INTENT_ALLOW_REMOTE for its intent check, never HA_ALLOW_REMOTE.
    const bridge = fs.readFileSync(path.join(__dirname, '../../unmute-service/home-assistant-mcp.cjs'), 'utf8');
    assert.match(bridge, /core\.checkControlIntent\(\{ \.\.\.\(fetchImpl \? \{ fetchImpl \} : \{\}\), allowRemote: remoteModel,/);
    // Local voice: HomeAssistantSkill's allowRemoteModel is main.js's AI switch (connection context allowRemoteAi).
    assert.match(fs.readFileSync(path.join(__dirname, '../../unmute-service/connections/home-assistant.cjs'), 'utf8'), /allowRemoteModel: ctx\.allowRemoteAi/);
});
