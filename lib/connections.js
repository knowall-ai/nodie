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
const { KINDS } = require('./connection-kinds');

const EVENTS_DIR = path.join(os.homedir(), '.config/nodie/events');
const CONFIG_DIR = path.join(os.homedir(), '.config/nodie');
const TIMEOUT_MS = 4000;
// Feeds written by a job on this computer: the server-health job every 30 s, the node status every 30 s.
const SERVER_FRESH_MS = 10 * 60 * 1000, NODE_FRESH_MS = 5 * 60 * 1000;
const MAX_FILE_BYTES = 64 * 1024;
// The same checks the skills themselves use, so "Set up" means the skill would accept the file.
const passes = check => data => { try { return Boolean(check(data)); } catch { return false; } };
const validHomeAssistant = passes(data => require('../unmute-service/home-assistant.cjs').validateConfig(data));
const validWeather = passes(data => require('../unmute-service/weather.cjs').normalizeConfig(data));
const validJellyfin = passes(data => require('../unmute-service/jellyfin-core.cjs').validConfig(data));

/** What a status means. The page turns these into words (modules/settings-copy.js connectionStatus). */
const STATES = Object.freeze(['connected', 'set-up', 'not-set-up', 'unreachable', 'needs-fixing', 'stale', 'unknown', 'coming']);
/** Why, when there is more to say. Fixed codes only. */
const DETAILS = Object.freeze(['live', 'refused', 'not-read-only', 'locked', 'timeout', 'not-ready', 'no-health', 'bad-address', 'not-private', 'invalid', 'not-applied', 'no-server-config', 'no-socket', 'voice-off', 'local-partial', 'no-feed', 'off', 'needs-secret', 'cant-listen', 'waiting', 'heard', 'no-channels', 'some-failed']);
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
 * `serverName` is its entry in generated/mcp.json; `localFile()` its private setup file (or null).
 */
const toolProbe = ({ id, serverName, localFile, validate = () => true }) => async ctx => {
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
        const detail = { timeout: 'timeout', 'refused-credentials': 'refused', 'not-restricted': 'not-read-only', 'not-read-only': 'not-read-only', locked: 'locked' }[error?.code];
        return ['refused', 'not-read-only', 'locked'].includes(detail) ? result('needs-fixing', { detail }) : result('unreachable', detail ? { detail } : {});
    }
};

/* ---- The registry ---- */

/**
 * Field kinds: 'address' and 'text' (shown), 'secret' (keyring, never shown back), 'certificate'
 * (kept, shown only as "Saved"). `editable` types are added and changed in Settings through
 * lib/connection-store.js with the fields, validation and Test of lib/connection-kinds.js.
 */
const CONNECTION_TYPES = Object.freeze([
    { id: 'voice', name: 'Voice service', description: 'Hears you, thinks of a reply and speaks it.', doc: 'docs/UNMUTE.adoc',
        fields: [{ key: 'address', kind: 'address' }], probe: voiceProbe, timeoutState: 'unreachable' },
    { id: 'memory', name: 'Memory', description: 'Where Nodie keeps what she remembers about you.', doc: 'docs/MEMORY.adoc',
        // Edited by its own form (lib/memory-settings.js), which keeps the password in the keyring.
        editor: 'memory', fields: [{ key: 'uri', kind: 'address' }, { key: 'database', kind: 'text' }, { key: 'username', kind: 'text' }, { key: 'password', kind: 'secret' }], probe: memoryProbe, timeoutState: 'unreachable' },
    { id: 'jellyfin', name: 'Jellyfin library', description: 'Lets Nodie find films, programmes and music in your library.', doc: 'README.md',
        editable: true, fields: KINDS.jellyfin.fields,
        probe: toolProbe({ id: 'jellyfin', serverName: 'jellyfin', localFile: ctx => ctx.jellyfinFile(), validate: validJellyfin }) },
    { id: 'home-assistant', name: 'Home Assistant', description: 'Lets Nodie check and switch your lights and devices.', doc: 'docs/HOME-ASSISTANT.adoc',
        editable: true, fields: KINDS['home-assistant'].fields,
        probe: toolProbe({ id: 'home-assistant', serverName: 'homeassistant', localFile: ctx => ctx.homeAssistantFile, validate: validHomeAssistant }) },
    { id: 'weather', name: 'Met Office weather', description: 'The forecast for where you live.', doc: 'docs/WEATHER.adoc',
        editable: true, fields: KINDS.weather.fields,
        probe: toolProbe({ id: 'weather', serverName: 'weather', localFile: ctx => ctx.weatherFile, validate: validWeather }) },
    // Read-only family photos (lib/immich.js); its setup file is edited by hand for now (docs/IMMICH.adoc).
    require('./immich').immichConnection,
    { id: 'sofa', name: 'Sofa Launcher', description: 'Lets Nodie change what is on the TV, and answer the remote’s microphone button.', doc: 'docs/SOFA-SCREEN.adoc',
        fields: [], probe: sofaProbe },
    { id: 'server-health', name: 'Server health', description: 'Lets Nodie tell you how the server is doing: disks, backups and problems.', doc: 'docs/SOLUTION_DESIGN.adoc',
        fields: [], probe: feedProbe({ file: ctx => ctx.serverStatusFile, freshMs: SERVER_FRESH_MS, checked: data => data?.state === 'checked' }) },
    { id: 'bitcoin', name: 'Bitcoin Core', description: 'Lets Nodie tell you how your Bitcoin node is doing. Read only: it can never send or spend.', doc: 'docs/CONNECTIONS.adoc',
        editable: true, fields: KINDS.bitcoin.fields, timeoutState: 'unreachable',
        probe: nodeProbe({ id: 'bitcoin', feed: feedProbe({ file: ctx => ctx.nodeStatusFile, freshMs: NODE_FRESH_MS, checked: data => data?.bitcoin?.state === 'checked' }) }) },
    { id: 'lnd', name: 'Lightning (LND)', description: 'Lets Nodie tell you about your Lightning channels and balances. Read only: it can never pay or create invoices.', doc: 'docs/CONNECTIONS.adoc',
        editable: true, fields: KINDS.lnd.fields, timeoutState: 'unreachable',
        probe: nodeProbe({ id: 'lnd', feed: feedProbe({ file: ctx => ctx.nodeStatusFile, freshMs: NODE_FRESH_MS, checked: data => data?.lightning?.state === 'checked' }) }) },
    { id: 'media-announcements', name: 'New episodes and films', description: 'Sonarr and Radarr tell Nodie when something new arrives, so she can say so.', doc: 'docs/INSTALLATION.adoc',
        fields: [], probe: mediaProbe },
    { id: 'youtube', name: 'New YouTube videos', description: 'Nodie checks the channels you follow and tells you about new videos.', doc: 'docs/INSTALLATION.adoc',
        fields: [], probe: youtubeProbe }
]);

/** Keeps only known codes and a bounded number of minutes: nothing else can reach the page. */
function publicStatus(id, value) {
    const out = { id, state: STATES.includes(value?.state) ? value.state : 'unknown' };
    if (DETAILS.includes(value?.detail)) out.detail = value.detail;
    if (PLACES.includes(value?.place)) out.place = value.place;
    if (Number.isInteger(value?.minutes) && value.minutes >= 0) out.minutes = Math.min(value.minutes, 525600);
    return out;
}

/**
 * ctx: mode() 'local'|'unmute'; backendUrl(); localHealth(); memory() (memory overview);
 * sofaAvailable(); voiceServiceRunning(); mediaStatus(); youtubeHealth(); jellyfinFile(); mcpFile(); fetch; now(); immich (lib/immich.js Immich);
 * saved(id), pendingApply(id), check(id) (the Settings connection store);
 * homeAssistantFile, weatherFile, serverStatusFile, nodeStatusFile; timeoutMs.
 */
function createConnections(options = {}) {
    const ctx = {
        mode: () => 'unmute', backendUrl: () => '', localHealth: async () => null, memory: async () => null,
        sofaAvailable: async () => false, mediaStatus: async () => null, youtubeHealth: async () => null, voiceServiceRunning: () => false, jellyfinFile: () => null, mcpFile: () => null,
        // Connections saved in Settings (lib/connection-store.js).
        saved: () => false, pendingApply: () => false, check: async () => { throw new Error('not-saved'); },
        fetch: (...args) => fetch(...args), now: Date.now,
        homeAssistantFile: path.join(CONFIG_DIR, 'home-assistant.json'), weatherFile: path.join(CONFIG_DIR, 'weather.json'),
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

module.exports = { CONNECTION_TYPES, STATES, DETAILS, PLACES, createConnections, publicStatus, healthUrl, serverToolNames, readPrivateJson, withTimeout };
