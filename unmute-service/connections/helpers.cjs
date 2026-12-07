/**
 * What a connection manifest is, and the small helpers its Settings code uses (fixed error codes,
 * address checks, a bounded probe). Plain CommonJS with no Electron or network imports: the
 * prepare scripts load the registry on the host, and the copy tests load it from a scratch folder.
 */
const os = require('node:os');
const path = require('node:path');

const CONFIG_DIR = path.join(os.homedir(), '.config/nodie');
const TIMEOUT_MS = 5000;

class ConnectionError extends Error { constructor(code) { super(code); this.code = code; } }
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
/** Test's transport when the store gave none: the kit (local network only, pinned, capped, no redirects). */
const defaultFetch = (options = {}) => require('../kit/safe-fetch.cjs').fetchLike({ timeoutMs: TIMEOUT_MS, maxBytes: 1024 * 1024, ...options });
const statusCode = response => response.status === 401 || response.status === 403 ? 'refused-credentials' : response.status === 429 ? 'quota' : 'bad-reply';

const FIELD_KINDS = Object.freeze(['address', 'text', 'secret', 'certificate']);
const PROBES = Object.freeze(['voice', 'memory', 'tool', 'feed', 'node', 'sofa', 'media', 'youtube']);
const isFn = value => typeof value === 'function';

/**
 * Checks a manifest and freezes it. Every key but `id` is optional, so a connection can start as
 * a status row only and gain a bridge, a local skill or a Settings form later:
 *   id, name, description, doc        what it is (Settings → Connections shows these)
 *   fields [{key, kind, label...}]     the setup it needs; kind 'secret' is kept in the keyring
 *   editor                             a form of its own (memory) instead of the shared editor
 *   status { probe, timeoutState }     how lib/connections.js checks it (PROBES; extra keys per probe)
 *   bridge { server, entry, compose, tools(), prepare(getConfig), serverEntry(config, host, options) }
 *                                      the MCP server inside the voice service
 *   local { option, create(options), topic(text, history) }
 *                                      the same tools in local voice (topic: when they are offered)
 *   settings { normalise, test, setupFile, extras, remote, testBeforeSave }
 *                                      add, change and remove it in Settings (lib/connection-store.js)
 */
function defineConnection(manifest) {
    const problem = message => { throw new Error(`Connection manifest ${manifest?.id || '?'}: ${message}`); };
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(manifest?.id || '')) problem('id must be kebab-case');
    for (const key of ['name', 'description', 'doc']) if (manifest[key] !== undefined && typeof manifest[key] !== 'string') problem(`${key} must be text`);
    const fields = manifest.fields || [];
    if (!Array.isArray(fields)) problem('fields must be a list');
    for (const field of fields) if (!/^[a-zA-Z]\w*$/.test(field?.key || '') || !FIELD_KINDS.includes(field.kind)) problem('each field needs a key and a known kind');
    if (manifest.status) {
        if (!manifest.name || !manifest.description) problem('a status row needs a name and description');
        if (!PROBES.includes(manifest.status.probe)) problem(`unknown probe ${manifest.status.probe}`);
    }
    const { bridge, local, settings } = manifest;
    if (bridge) {
        if (!/^[a-z][a-z0-9]*$/.test(bridge.server || '')) problem('bridge.server must be a short lower-case name (it prefixes the tool names)');
        if (!/^[\w.-]+\.cjs$/.test(bridge.entry || '')) problem('bridge.entry must be a .cjs file in unmute-service');
        if (!isFn(bridge.prepare) || !isFn(bridge.tools)) problem('bridge needs prepare(getConfig) and tools()');
    }
    if (local && (!/^[a-zA-Z]\w*$/.test(local.option || '') || !isFn(local.create))) problem('local needs an option name and create()');
    if (settings) {
        if (!isFn(settings.normalise) || !isFn(settings.test)) problem('settings needs normalise() and test()');
        if (!fields.length) problem('settings needs fields');
    }
    return Object.freeze({ ...manifest, fields: Object.freeze(fields.map(field => Object.freeze({ ...field }))) });
}

module.exports = { defineConnection, ConnectionError, fail, pick, passes, httpAddress, probe, defaultFetch, statusCode, CONFIG_DIR, TIMEOUT_MS, FIELD_KINDS, PROBES };
