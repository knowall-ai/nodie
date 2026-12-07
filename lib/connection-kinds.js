/**
 * Connections the owner can add, change and remove in Settings → Connections. Each kind lists its
 * fields (shown in the editor), turns the editor's input into a validated config (`normalise`,
 * which throws a ConnectionError with a fixed code) and can `test` a config with one read-only call.
 *
 * Field kinds: 'address' and 'text' are shown back; 'secret' (tokens, keys, passwords, macaroons)
 * is kept in the OS keyring and never sent back to the page; 'certificate' is public but long, so
 * it is kept but shown only as "Saved".
 *
 * `setupFile` / `extras`: settings with no field in the form (Home Assistant's exclude list and music
 * players, the weather's time zone, cache and daily limit) are taken from the private setup file and
 * kept with the saved connection, so saving in Settings never drops them.
 *
 * Result and error codes are fixed words, mapped to sentences by modules/settings-copy.js; nothing
 * a service replies, and no address or secret, is ever put in one.
 */
const os = require('node:os');
const path = require('node:path');
const { endpointRefusal } = require('./ai-endpoints');
const nodes = require('./node-connections');
// Without the store's pinned fetch (a direct call), Test still goes through the kit: local network only, capped, no redirects.
const defaultFetch = () => require('../unmute-service/kit/safe-fetch.cjs').fetchLike({ timeoutMs: TIMEOUT_MS, maxBytes: 1024 * 1024 });
const CONFIG_DIR = path.join(os.homedir(), '.config/nodie');

class ConnectionError extends Error { constructor(code) { super(code); this.code = code; } }
const TIMEOUT_MS = 5000;
const fail = code => { throw new ConnectionError(code); };
const pick = (data, keys) => Object.fromEntries(keys.filter(key => data && typeof data === 'object' && data[key] !== undefined).map(key => [key, data[key]]));
const passes = check => { try { return check(); } catch { return fail('invalid'); } };

/** An http(s) address without credentials, query or fragment: "http://host:port" (path kept). */
function httpAddress(value, protocols = ['http:', 'https:']) {
    let url;
    try { url = new URL(String(value || '').trim()); } catch { return fail('invalid'); }
    if (!protocols.includes(url.protocol) || url.username || url.password || url.search || url.hash) fail('invalid');
    return url.toString().replace(/\/$/, '');
}
/** A fetch that maps failures to codes. */
async function probe(fetchImpl, url, options = {}) {
    try { return await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(options.timeoutMs || TIMEOUT_MS), ...options }); }
    catch (error) { return fail(error?.name === 'TimeoutError' ? 'timeout' : 'unreachable'); }
}
const statusCode = response => response.status === 401 || response.status === 403 ? 'refused-credentials' : response.status === 429 ? 'quota' : 'bad-reply';

const KINDS = Object.freeze({
    'home-assistant': {
        fields: [
            { key: 'url', kind: 'address', label: 'Address', placeholder: 'http://homeassistant.local:8123', required: true },
            { key: 'token', kind: 'secret', label: 'Long-lived access token', help: 'In Home Assistant: your profile → Security → Long-lived access tokens.', required: true }
        ],
        setupFile: path.join(CONFIG_DIR, 'home-assistant.json'),
        extras: data => pick(data, ['exclude', 'music']),
        normalise: (input, extras = {}) => passes(() => require('../unmute-service/home-assistant.cjs').validateConfig({ ...extras, url: httpAddress(input.url), token: String(input.token || '').trim() })),
        async test(config, { fetchImpl = defaultFetch() } = {}) {
            const response = await probe(fetchImpl, config.url + '/api/', { headers: { Authorization: `Bearer ${config.token}`, Accept: 'application/json' } });
            if (!response.ok) fail(statusCode(response));
        },
        mcpServer: (config, host, options) => require('../unmute-service/prepare-home-assistant.cjs').homeAssistantServerEntry(config, host, options)
    },
    jellyfin: {
        fields: [
            { key: 'url', kind: 'address', label: 'Address', placeholder: 'http://jellyfin.local:8096', required: true },
            { key: 'apiKey', kind: 'secret', label: 'API key', help: 'In Jellyfin: Dashboard → API Keys.', required: true },
            { key: 'userId', kind: 'text', label: 'User ID (optional)', help: 'Whose watch history to use. Leave blank for the whole library.' }
        ],
        normalise: input => passes(() => ({ ...require('../unmute-service/jellyfin-core.cjs').validConfig({ url: httpAddress(input.url), apiKey: String(input.apiKey || '').trim(), userId: String(input.userId || '').trim() }) })),
        async test(config, { fetchImpl = defaultFetch() } = {}) {
            const response = await probe(fetchImpl, config.url + '/System/Info', { headers: { Accept: 'application/json', Authorization: `MediaBrowser Client="Nodie", Device="Nodie", DeviceId="nodie-voice", Version="1.1.0", Token="${config.apiKey}"` } });
            if (!response.ok) fail(statusCode(response));
        },
        mcpServer: (config, host, options) => require('../unmute-service/prepare-jellyfin.cjs').jellyfinServerEntry(config, host, options)
    },
    weather: {
        fields: [
            { key: 'apiKey', kind: 'secret', label: 'Met Office API key', help: 'From the Met Office Weather DataHub (Site Specific plan).', required: true },
            { key: 'latitude', kind: 'text', label: 'Latitude', placeholder: '51.5', required: true },
            { key: 'longitude', kind: 'text', label: 'Longitude', placeholder: '-0.12', required: true },
            { key: 'placeName', kind: 'text', label: 'Place name (optional)', help: 'What Nodie calls it, e.g. "home".' }
        ],
        // A well-known public service: no address to check.
        remote: true,
        allowHosts: [require('../unmute-service/weather.cjs').API_HOST],
        setupFile: path.join(CONFIG_DIR, 'weather.json'),
        extras: data => pick(data, ['timeZone', 'cacheMinutes', 'dailyCallLimit']),
        normalise(input, extras = {}) {
            const config = require('../unmute-service/weather.cjs').normalizeConfig({ ...extras, apiKey: input.apiKey, latitude: input.latitude, longitude: input.longitude, placeName: input.placeName || undefined });
            return config || fail('invalid');
        },
        // One forecast request (it counts towards the daily allowance).
        async test(config, { fetchImpl = defaultFetch() } = {}) {
            const { API_BASE } = require('../unmute-service/weather.cjs');
            const url = new URL('daily', API_BASE);
            url.search = new URLSearchParams({ latitude: String(config.latitude), longitude: String(config.longitude), excludeParameterMetadata: 'true' });
            const response = await probe(fetchImpl, url, { headers: { apikey: config.apiKey, accept: 'application/json' } });
            if (!response.ok) fail(statusCode(response));
        },
        mcpServer: config => require('../unmute-service/weather.cjs').weatherServerEntry(config)
    },
    bitcoin: {
        fields: [
            { key: 'url', kind: 'address', label: 'RPC address', placeholder: 'http://bitcoin.local:8332', required: true },
            { key: 'username', kind: 'text', label: 'RPC user', help: 'A read-only user, limited with rpcwhitelist in bitcoin.conf.', required: true },
            { key: 'password', kind: 'secret', label: 'RPC password', required: true }
        ],
        // Saving runs the test, which must prove bitcoind restricts this user.
        testBeforeSave: true,
        normalise(input) {
            const username = String(input.username || '').trim(), password = String(input.password || '');
            if (!/^[A-Za-z0-9._-]{1,64}$/.test(username) || !password || password.length > 1024 || /[\r\n]/.test(password)) fail('invalid');
            return { url: httpAddress(input.url), username, password };
        },
        // status: a status refresh only reads; the rpcwhitelist check runs on Test and Save.
        async test(config, { fetchImpl, status = false } = {}) {
            const client = nodes.bitcoinClient(config, fetchImpl ? { fetchImpl } : {});
            try {
                await client.call('getblockchaininfo');
                if (!status && !await client.checkRestricted()) fail('not-restricted');
            } catch (error) { if (error instanceof ConnectionError) throw error; fail(error.code === 'forbidden' ? 'not-whitelisted' : error.code || 'unreachable'); }
        }
    },
    lnd: {
        fields: [
            { key: 'url', kind: 'address', label: 'REST address', placeholder: 'https://lnd.local:8080', required: true },
            { key: 'macaroon', kind: 'secret', label: 'Read-only macaroon', help: 'readonly.macaroon as hex: xxd -ps -u -c 10000 readonly.macaroon. Admin and invoice macaroons are refused.', required: true },
            { key: 'certificate', kind: 'certificate', label: 'TLS certificate', help: "The node's tls.cert (it starts with -----BEGIN CERTIFICATE-----).", required: true }
        ],
        testBeforeSave: true,
        normalise(input) {
            const macaroon = String(input.macaroon || '').trim(), certificate = String(input.certificate || '').trim();
            let readOnly;
            try { readOnly = nodes.readOnlyMacaroon(macaroon); } catch { fail('bad-macaroon'); }
            if (!readOnly) fail('not-read-only');
            if (!/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$/.test(certificate) || certificate.length > 8192) fail('bad-certificate');
            return { url: httpAddress(input.url, ['https:']), macaroon: nodes.macaroonBytes(macaroon).toString('hex'), certificate };
        },
        async test(config, { request, checked } = {}) {
            try { await nodes.lndClient(config, { ...(request ? { request } : {}), ...(checked ? { checked } : {}) }).get('/v1/getinfo'); }
            catch (error) { fail(error.code || 'unreachable'); }
        }
    }
});

/**
 * The private-host check (kit checkedEndpoint): { refusal } or { refusal: null, checked }, where
 * `checked` is the kit's genuine result: calls made with it go only to the addresses it approved.
 * A kind with no address (an internet service) has checked null and names its hosts instead.
 */
async function checkAddress(kind, config, { allowRemote = false, lookup } = {}) {
    if (kind.remote || !config.url) return { refusal: null, checked: null };
    const checked = await require('../unmute-service/kit/hosts.cjs').checkedEndpoint(config.url, { allowRemote, ...(lookup ? { lookup } : {}) });
    const refusal = checked.refusal === 'bad-url' ? 'invalid' : checked.refusal === 'dns-failed' ? 'unreachable' : checked.refusal;
    return refusal ? { refusal } : { refusal: null, checked };
}
/** Whether an allowed address is outside the home network (only possible when the owner opted in). */
async function isRemote(kind, config, { lookup } = {}) {
    if (kind.remote || !config.url) return false;
    // Judged like the check itself: a LAN name that resolves privately is not remote.
    return await endpointRefusal(config.url, { resolveNames: true, ...(lookup ? { lookup } : {}) }) === 'remote-host';
}
/** scheme://host:port of an address, for deciding whether a saved secret may be reused. */
function origin(value) { try { const url = new URL(String(value || '').trim()); return `${url.protocol}//${url.hostname.toLowerCase()}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`; } catch { return null; } }

module.exports = { KINDS, ConnectionError, checkAddress, isRemote, origin, httpAddress };
