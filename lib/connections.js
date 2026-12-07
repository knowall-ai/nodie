/**
 * Connections in Settings: every service Nodie is connected to, what it is for, and an honest
 * status for each. A registry of connection types (CONNECTION_TYPES): id, name, one-line
 * description, the doc that explains its setup, the fields its setup needs (for a later editing
 * screen; nothing here reads or writes them), and a read-only status probe.
 *
 * Rules every probe follows:
 *   - read-only: it reads a file's presence/age, the names of configured servers, or asks a
 *     service's health endpoint; it never changes anything;
 *   - bounded: each probe has its own time limit (a slow service reads "Can't reach", not a hang);
 *   - evidence only: "Connected" needs a live answer; a setup file is "Set up"; when Nodie cannot
 *     see the evidence from this computer it says so ("unknown") instead of guessing;
 *   - nothing private: results are fixed codes (state, detail, place, minutes), never addresses,
 *     user names, tokens, file contents or error text. `publicStatus` enforces that on the way out.
 */
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { CONNECTIONS } = require('../unmute-service/connections/index.cjs');
const { checkHost, allowRemoteAi } = require('../unmute-service/kit/hosts.cjs');
const { intentSettings } = require('../unmute-service/kit/intent.cjs');

const EVENTS_DIR = path.join(os.homedir(), '.config/nodie/events');
const CONFIG_DIR = path.join(os.homedir(), '.config/nodie');
const TIMEOUT_MS = 4000;
const MAX_FILE_BYTES = 64 * 1024;
// The same checks the skills themselves use, so "Set up" means the skill would accept the file.
const passes = check => data => { try { return Boolean(check(data)); } catch { return false; } };

/** What a status means. The page turns these into words (modules/settings-copy.js connectionStatus). */
const STATES = Object.freeze(['connected', 'set-up', 'not-set-up', 'unreachable', 'needs-fixing', 'stale', 'unknown', 'coming']);
/** Why, when there is more to say. Fixed codes only. */
const DETAILS = Object.freeze(['live', 'refused', 'not-read-only', 'locked', 'timeout', 'not-ready', 'no-health', 'bad-address', 'not-private', 'invalid', 'not-applied', 'no-server-config', 'no-socket', 'voice-off', 'local-partial', 'no-feed', 'off', 'needs-secret', 'cant-listen', 'waiting', 'heard', 'no-channels', 'some-failed', 'insecure-remote', 'intent-insecure-remote', 'intent-remote-host']);
/** Where the integration runs: on this computer (local voice) or inside the voice service. */
const PLACES = Object.freeze(['here', 'server']);

const result = (state, extra = {}) => ({ state, ...extra });

class TimeoutError extends Error { constructor() { super('timeout'); this.code = 'timeout'; } }
function withTimeout(work, ms) {
    let timer;
    const controller = new AbortController();
    return Promise.race([
        Promise.resolve().then(() => work(controller.signal)),
        new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new TimeoutError()); }, ms); })
    ]).finally(() => clearTimeout(timer));
}

/** A small private JSON file: { state: 'missing' | 'invalid' | 'not-private' | 'ok', data }. */
async function readPrivateJson(file, { requirePrivate = true } = {}) {
    let stat;
    try { stat = await fs.stat(file); } catch (error) { return { state: error?.code === 'ENOENT' ? 'missing' : 'unreadable' }; }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return { state: 'invalid' };
    if (requirePrivate && process.platform !== 'win32' && (stat.mode & 0o077)) return { state: 'not-private' };
    try { return { state: 'ok', data: JSON.parse(await fs.readFile(file, 'utf8')), mtimeMs: stat.mtimeMs }; }
    catch (error) { return { state: error?.code === 'EACCES' ? 'unreadable' : 'invalid' }; }
}

/**
 * The names of the tool servers the voice service was given (generated/mcp.json, written by the
 * prepare-*.cjs scripts). Only the names are kept; the entries hold credentials and are dropped here.
 * Returns null when the file is not on this computer (or cannot be read).
 */
/**
 * For a connection whose writes use the intent check model (status.intentModel): the fixed code
 * 'intent-insecure-remote' when that model server is outside the home network on plain http (with
 * or without the AI switch), or 'intent-remote-host' when it is outside and the switch is off: every
 * change would be refused. Otherwise null. Here (local voice): OLLAMA_URL under the AI switch.
 * On the server: the bridge's own intent settings in mcp.json (a value still to be filled in by the
 * voice service, such as ${KYUTAI_LLM_URL}, cannot be checked from here).
 */
async function intentModelProblem(ctx, place, serverName) {
    let url, allowRemote;
    if (place === 'here') {
        url = ctx.getConfig('OLLAMA_URL');
        allowRemote = allowRemoteAi(ctx.getConfig);
    } else {
        const read = await readPrivateJson(ctx.mcpFile(), { requirePrivate: false });
        const env = read.state === 'ok' ? read.data?.mcpServers?.[serverName]?.env : null;
        if (!env || typeof env !== 'object') return null;
        ({ url, allowRemote } = intentSettings(env));
    }
    if (typeof url !== 'string' || !url) return null;
    const lookup = ctx.lookup ? { lookup: ctx.lookup } : {};
    try {
        // Plain http outside the home network is refused whether or not the AI switch is on.
        if ((await checkHost(url, { allowRemote: true, ...lookup })).refusal === 'insecure-remote') return 'intent-insecure-remote';
        // Outside the home network with the switch off: refused too.
        return (await checkHost(url, { allowRemote, ...lookup })).refusal === 'remote-host' ? 'intent-remote-host' : null;
    } catch { return null; }
}

async function serverToolNames(file) {
    if (!file) return null;
    const read = await readPrivateJson(file, { requirePrivate: false });
    if (read.state !== 'ok') return null;
    const servers = read.data?.mcpServers;
    return servers && typeof servers === 'object' && !Array.isArray(servers) ? new Set(Object.keys(servers)) : new Set();
}

/** ws://host:port/path → http://host:port/path/v1/health (Unmute's health endpoint). */
function healthUrl(address) {
    const url = new URL(address);
    if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password) throw new Error('bad-address');
    url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
    url.pathname = url.pathname.replace(/\/+$/, '') + '/v1/health';
    url.search = ''; url.hash = '';
    return url.toString();
}
/** Reads at most `limit` bytes of a response body (a wrong address must not stream forever). */
async function cappedText(response, limit = 4096) {
    const reader = response.body?.getReader?.();
    if (!reader) return (await response.text()).slice(0, limit);
    let text = '', bytes = 0;
    const decoder = new TextDecoder();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength; text += decoder.decode(value, { stream: true });
        if (bytes >= limit) { reader.cancel().catch(() => {}); break; }
    }
    return text;
}

/* ---- Probes. Each gets `ctx` (see createConnections) and the abort signal of its time limit. ---- */

async function voiceProbe(ctx, signal) {
    if (ctx.mode() === 'local') {
        // Local voice: transcription, speech and the language model on this computer (LocalVoice.health).
        const health = await ctx.localHealth();
        if (health?.ready) return result('connected', { place: 'here' });
        return result('needs-fixing', { place: 'here', detail: 'local-partial' });
    }
    let url;
    try { url = healthUrl(ctx.backendUrl()); } catch { return result('needs-fixing', { detail: 'bad-address' }); }
    let response;
    // No redirects: the check goes to the address in Settings and nowhere else.
    try { response = await ctx.fetch(url, { signal, redirect: 'error', headers: { Accept: 'application/json' } }); }
    catch (error) { return result('unreachable', signal.aborted || error?.name === 'TimeoutError' ? { detail: 'timeout' } : {}); }
    let body = null;
    try { body = JSON.parse(await cappedText(response)); } catch { /* not the health endpoint */ }
    if (!response.ok || typeof body?.ok !== 'boolean') return result('unknown', { detail: 'no-health' });
    return body.ok ? result('connected') : result('needs-fixing', { detail: 'not-ready' });
}

async function memoryProbe(ctx) {
    const overview = await ctx.memory();
    if (overview?.status === 'connected') return result('connected');
    if (overview?.status === 'not-configured') return result('not-set-up');
    return result('unreachable');
}

/**
 * A tool that runs inside the voice service (Unmute) or, in local voice, in Nodie herself.
 * `serverName` is its entry in generated/mcp.json; `localFile(ctx)` its private setup file (or null),
 * from the manifest: ctx.getConfig for a configured path, ctx.configDir for ~/.config/nodie.
 */
const toolProbe = options => async ctx => {
    const status = await toolStatus(options, ctx);
    // Set up, but every change it makes would be refused: say why on its own row.
    if (options.intentModel && status.state === 'set-up') {
        const problem = await intentModelProblem(ctx, status.place, options.serverName);
        if (problem) return result('needs-fixing', { place: status.place, detail: problem });
    }
    return status;
};
const toolStatus = async ({ id, serverName, localFile, validate = () => true }, ctx) => {
    const saved = ctx.saved(id);
    const file = localFile(ctx);
    const local = file ? await readPrivateJson(file) : { state: 'missing' };
    const localState = local.state === 'ok' ? (validate(local.data) ? 'ok' : 'invalid') : local.state;
    if (ctx.mode() === 'local') {
        // Saved in Settings (keyring) or a private setup file: either is what the skill uses.
        if (saved || localState === 'ok') return result('set-up', { place: 'here' });
        if (localState === 'missing') return result('not-set-up', { place: 'here' });
        return result('needs-fixing', { place: 'here', detail: localState === 'not-private' ? 'not-private' : 'invalid' });
    }
    const names = await serverToolNames(ctx.mcpFile());
    // Saved or changed in Settings since the voice service was last given it.
    if (names && saved && ctx.pendingApply(id)) return result('needs-fixing', { place: 'server', detail: 'not-applied' });
    if (names?.has(serverName)) return result('set-up', { place: 'server' });
    // The setup is here but the voice service was not given it: the prepare step was not run (again).
    if (names && (saved || localState === 'ok')) return result('needs-fixing', { place: 'server', detail: 'not-applied' });
    if (names) return result('not-set-up', { place: 'server' });
    return result('unknown', { place: 'server', detail: 'no-server-config' });
};

async function sofaProbe(ctx) {
    if (!await ctx.sofaAvailable()) return result('not-set-up', { detail: 'no-socket' });
    return ctx.voiceServiceRunning() ? result('connected') : result('needs-fixing', { detail: 'voice-off' });
}

/**
 * The Sonarr/Radarr listener (lib/media-announcements.js status()). Its address and the titles it heard
 * are dropped here: only what state it is in, and whether Sonarr or Radarr has been in touch.
 */
async function mediaProbe(ctx) {
    const status = await ctx.mediaStatus();
    switch (status?.state) {
        case 'listening': {
            const heard = ['sonarr', 'radarr'].includes(status.last?.source) && status.last?.outcome !== 'invalid';
            return heard ? result('connected', { place: 'here', detail: 'heard' }) : result('set-up', { place: 'here', detail: 'waiting' });
        }
        case 'needs-secret': return result('not-set-up', { place: 'here', detail: 'needs-secret' });
        case 'invalid-address': return result('needs-fixing', { place: 'here', detail: 'bad-address' });
        case 'error': return result('needs-fixing', { place: 'here', detail: 'cant-listen' });
        case 'off': return result('not-set-up', { place: 'here', detail: 'off' });
        default: return result('unknown', { place: 'here' });
    }
}

/** YouTube channels (lib/youtube-announcements.js health()): no channel names or ids leave here. */
async function youtubeProbe(ctx) {
    const health = await ctx.youtubeHealth();
    if (!health) return result('unknown', { place: 'here' });
    if (!health.enabled) return result('not-set-up', { place: 'here', detail: 'off' });
    if (!health.following) return result('not-set-up', { place: 'here', detail: 'no-channels' });
    if (!health.lastCheck) return result('set-up', { place: 'here', detail: 'waiting' });
    if (health.failed && health.failed >= health.checked) return result('unreachable', { place: 'here' });
    return result('connected', { place: 'here', detail: health.failed ? 'some-failed' : 'heard' });
}

/** A status feed written on this computer: fresh, out of date, or missing. */
const feedProbe = ({ file, freshMs, checked }) => async ctx => {
    const read = await readPrivateJson(file(ctx), { requirePrivate: false });
    if (read.state === 'missing') return result('not-set-up', { detail: 'no-feed' });
    if (read.state !== 'ok') return result('needs-fixing', { detail: 'invalid' });
    const at = Date.parse(read.data?.checkedAt);
    if (!Number.isFinite(at)) return result('needs-fixing', { detail: 'invalid' });
    const age = ctx.now() - at;
    if (age > freshMs) return result('stale', { minutes: Math.round(age / 60000) });
    return checked(read.data) ? result('connected') : result('unreachable');
};
/** A node saved in Settings: one read-only call now. Otherwise the status feed. */
const nodeProbe = ({ id, feed }) => async (ctx, signal) => {
    if (!ctx.saved(id)) return feed(ctx, signal);
    try { await ctx.check(id); return result('connected', { detail: 'live' }); }
    catch (error) {
        const detail = { timeout: 'timeout', 'refused-credentials': 'refused', 'not-restricted': 'not-read-only', 'not-read-only': 'not-read-only', locked: 'locked', 'insecure-remote': 'insecure-remote' }[error?.code];
        return ['refused', 'not-read-only', 'locked', 'insecure-remote'].includes(detail) ? result('needs-fixing', { detail }) : result('unreachable', detail ? { detail } : {});
    }
};

/* ---- The registry: a view of the connection manifests (unmute-service/connections/*.cjs) ---- */

/** A manifest's `status` section → its probe. Feeds name a ctx file (serverStatusFile, nodeStatusFile). */
function probeFor({ id, status, bridge }) {
    const feed = () => feedProbe({ file: ctx => ctx[status.file], freshMs: status.freshMs, checked: status.checked });
    switch (status.probe) {
        case 'voice': return voiceProbe;
        case 'memory': return memoryProbe;
        case 'sofa': return sofaProbe;
        case 'media': return mediaProbe;
        case 'youtube': return youtubeProbe;
        case 'feed': return feed();
        case 'node': return nodeProbe({ id, feed: feed() });
        case 'tool': return toolProbe({ id, serverName: bridge.server, localFile: status.localFile, validate: passes(status.validate), intentModel: status.intentModel === true });
        // A read-only check the app runs itself (main passes ctx.live[id]); fixed codes only, filtered by publicStatus.
        case 'live': return async (ctx, signal) => typeof ctx.live?.[id] === 'function' ? ctx.live[id](signal) : result('unknown');
        default: throw new Error(`Unknown probe for ${id}`);
    }
}

/**
 * Field kinds: 'address' and 'text' (shown), 'secret' (keyring, never shown back), 'certificate'
 * (kept, shown only as "Saved"). `editable` types are added and changed in Settings through
 * lib/connection-store.js with the fields, validation and Test of their manifest's `settings`.
 */
const CONNECTION_TYPES = Object.freeze(CONNECTIONS.filter(connection => connection.status).map(connection => Object.freeze({
    id: connection.id, name: connection.name, description: connection.description, doc: connection.doc,
    ...(connection.docSection ? { docSection: connection.docSection } : {}), copy: connection.copy || {},
    ...(connection.editor ? { editor: connection.editor } : {}), ...(connection.settings ? { editable: true } : {}),
    fields: connection.fields, probe: probeFor(connection), ...(connection.status.timeoutState ? { timeoutState: connection.status.timeoutState } : {})
})));

// A connection may also give the detail codes its manifest words in copy.details (its own row only).
const OWN_DETAILS = Object.freeze(Object.fromEntries(CONNECTIONS.map(connection => [connection.id, Object.keys(connection.copy?.details || {})])));
/** Keeps only known codes and a bounded number of minutes: nothing else can reach the page. */
function publicStatus(id, value) {
    const out = { id, state: STATES.includes(value?.state) ? value.state : 'unknown' };
    if (DETAILS.includes(value?.detail) || OWN_DETAILS[id]?.includes(value?.detail)) out.detail = value.detail;
    if (PLACES.includes(value?.place)) out.place = value.place;
    if (Number.isInteger(value?.minutes) && value.minutes >= 0) out.minutes = Math.min(value.minutes, 525600);
    return out;
}

/**
 * ctx: mode() 'local'|'unmute'; backendUrl(); localHealth(); memory() (memory overview);
 * sofaAvailable(); voiceServiceRunning(); mediaStatus(); youtubeHealth(); getConfig(key); mcpFile(); fetch; now();
 * saved(id), pendingApply(id), check(id) (the Settings connection store); live { id: signal => status } ('live' probes);
 * configDir (private setup files), serverStatusFile, nodeStatusFile; timeoutMs.
 */
function createConnections(options = {}) {
    const ctx = {
        mode: () => 'unmute', backendUrl: () => '', localHealth: async () => null, memory: async () => null,
        sofaAvailable: async () => false, mediaStatus: async () => null, youtubeHealth: async () => null, voiceServiceRunning: () => false, getConfig: () => null, mcpFile: () => null,
        // Connections saved in Settings (lib/connection-store.js).
        saved: () => false, pendingApply: () => false, check: async () => { throw new Error('not-saved'); },
        fetch: (...args) => fetch(...args), now: Date.now,
        configDir: CONFIG_DIR,
        serverStatusFile: path.join(EVENTS_DIR, 'server-status.json'), nodeStatusFile: path.join(EVENTS_DIR, 'node-status.json'),
        timeoutMs: TIMEOUT_MS, types: CONNECTION_TYPES, ...options
    };
    async function check(type) {
        try { return publicStatus(type.id, await withTimeout(signal => type.probe(ctx, signal), ctx.timeoutMs)); }
        catch (error) {
            if (error instanceof TimeoutError) return publicStatus(type.id, { state: type.timeoutState || 'unknown', detail: 'timeout' });
            return publicStatus(type.id, { state: 'unknown' });
        }
    }
    let pending = null;
    return {
        /** Every connection, checked in parallel. Overlapping requests share one check. */
        status() {
            pending ||= Promise.all(ctx.types.map(check))
                .then(items => ({ checkedAt: new Date(ctx.now()).toISOString(), mode: ctx.mode() === 'local' ? 'local' : 'unmute', items }))
                .finally(() => { pending = null; });
            return pending;
        }
    };
}

module.exports = { CONNECTION_TYPES, STATES, DETAILS, PLACES, createConnections, probeFor, publicStatus, healthUrl, serverToolNames, readPrivateJson, withTimeout };
