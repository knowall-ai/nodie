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

const { FIELD_KINDS, validateFields } = require('../kit/config.cjs');
// 'live': a read-only check the app itself runs (ctx.live[id](signal)), for a connection with no bridge.
const PROBES = Object.freeze(['voice', 'memory', 'tool', 'feed', 'node', 'sofa', 'media', 'youtube', 'live']);
// What the shared Settings form can show. A list is one text box, one item per line;
// groups and several instances live in the setup file (settings.extras).
const FORM_KINDS = Object.freeze(['address', 'url', 'text', 'secret', 'certificate', 'number', 'integer', 'boolean', 'enum', 'time', 'time-range', 'list']);
/** A list field's form text (one item per line) as the array validateFields expects; arrays pass through.
 *  Commas stay inside an item: album and place names often have them. */
const formList = value => { if (typeof value !== 'string') return value; const items = value.split(/\r?\n/).map(item => item.trim()).filter(Boolean); return items.length ? items : ''; };
/** How the store keeps a list field: one item per line, the same text the form shows. */
const listText = value => Array.isArray(value) ? value.map(item => String(item).trim()).filter(Boolean).join('\n') : String(value);
const fromForm = (fields, input) => input && typeof input === 'object' && !Array.isArray(input) ? Object.fromEntries(Object.entries(input).map(([key, value]) => [key, fields.find(field => field.key === key)?.kind === 'list' ? formList(value) : value])) : input;
const isFn = value => typeof value === 'function';

// Every key a manifest may use, per section. Anything else is a mistake, refused when the file loads.
const KEYS = {
    top: ['id', 'order', 'name', 'description', 'doc', 'docSection', 'fields', 'editor', 'status', 'copy', 'bridge', 'local', 'settings'],
    field: ['key', 'kind', 'label', 'placeholder', 'help', 'required', 'default', 'pattern', 'min', 'max', 'maxLength', 'values', 'protocols', 'query', 'fields'],
    status: {
        tool: ['probe', 'timeoutState', 'localFile', 'validate', 'intentModel'],
        feed: ['probe', 'timeoutState', 'file', 'freshMs', 'checked'],
        node: ['probe', 'timeoutState', 'file', 'freshMs', 'checked'],
        other: ['probe', 'timeoutState']
    },
    copy: ['feed', 'connected', 'notSetUp', 'unreachable', 'details', 'labels', 'results'],
    bridge: ['server', 'entry', 'compose', 'tools', 'prepare', 'serverEntry'],
    local: ['option', 'create', 'topic', 'deep', 'refresh'],
    settings: ['normalise', 'test', 'setupFile', 'extras', 'remote', 'allowHosts', 'testBeforeSave', 'httpsForRemote', 'legacySecrets']
};

function checkFields(fields, problem, where = 'fields') {
    if (!Array.isArray(fields)) problem(`${where} must be a list`);
    const keys = new Set();
    for (const field of fields) {
        if (!field || typeof field !== 'object') problem(`${where}: each field must be an object`);
        const unknown = Object.keys(field).filter(key => !KEYS.field.includes(key));
        if (unknown.length) problem(`${where}.${field.key || '?'}: unknown ${unknown.join(', ')}`);
        if (!/^[a-zA-Z]\w*$/.test(field.key || '') || !FIELD_KINDS.includes(field.kind)) problem(`${where}: each field needs a key and a known kind (${FIELD_KINDS.join(', ')})`);
        if (keys.has(field.key)) problem(`${where}: ${field.key} appears twice`);
        keys.add(field.key);
        if (field.kind === 'enum' && !(Array.isArray(field.values) && field.values.length)) problem(`${where}.${field.key}: an enum needs values`);
        if (['group', 'objects'].includes(field.kind)) checkFields(field.fields, problem, `${where}.${field.key}`);
        else if (field.fields !== undefined) problem(`${where}.${field.key}: only group and objects have sub-fields`);
    }
}
const onlyKeys = (value, allowed, where, problem) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) problem(`${where} must be an object`);
    const unknown = Object.keys(value).filter(key => !allowed.includes(key));
    if (unknown.length) problem(`unknown ${where === 'manifest' ? '' : `${where} `}key${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')}`);
};

/**
 * Checks a manifest strictly (unknown keys are refused) and freezes it. Every key but `id` is
 * optional, so a connection can start as a status row only and gain a bridge, a local skill or a
 * Settings form later:
 *   id, name, description, doc, docSection   what it is (Settings → Connections shows these)
 *   order                              where Settings shows it: lower first; none = after, by id
 *   fields [{key, kind, label...}]     the setup it needs, in the kit's field vocabulary
 *                                      (kit/config.cjs); kind 'secret' is kept in the keyring
 *   editor                             a form of its own (memory) instead of the shared editor
 *   status { probe, timeoutState, ... } how lib/connections.js checks it (PROBES; keys per probe).
 *                                      A 'tool' probe needs a bridge, validate(data) and localFile(ctx).
 *   copy { feed, connected, notSetUp, unreachable, details, labels, results }
 *                                      this row's own words in Settings (modules/settings-copy.js).
 *                                      results: { code: sentence } for Test and Save (not the status line);
 *                                      a code listed here is also one its settings.test may throw
 *                                      (the store keeps it instead of reporting `failed`)
 *   bridge { server, entry, compose, tools(), prepare(getConfig), serverEntry(config, host, options) }
 *                                      the MCP server inside the voice service. prepare returns its
 *                                      one entry or null; the registry files it under `server`.
 *   local { option, create(context), topic(text, history), deep(topic), refresh(skill) }
 *                                      the same tools in local voice (topic: when they are offered;
 *                                      deep: this turn's topic needs thinking first (lib/thinking.js);
 *                                      refresh: after its Settings connection changes)
 *   settings { normalise, test, setupFile, extras, remote, allowHosts, testBeforeSave, legacySecrets }
 *                                      add, change and remove it in Settings (lib/connection-store.js).
 *                                      normalise defaults to the kit's validateFields over `fields`.
 */
function defineConnection(manifest) {
    const problem = message => { throw new Error(`Connection manifest ${manifest?.id || '?'}: ${message}`); };
    onlyKeys(manifest, KEYS.top, 'manifest', problem);
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(manifest.id || '')) problem('id must be kebab-case');
    if (manifest.order !== undefined && !(Number.isInteger(manifest.order) && manifest.order >= 0 && manifest.order <= 100000)) problem('order must be a whole number (Settings shows lower first)');
    for (const key of ['name', 'description', 'doc', 'docSection', 'editor']) if (manifest[key] !== undefined && typeof manifest[key] !== 'string') problem(`${key} must be text`);
    const fields = manifest.fields || [];
    checkFields(fields, problem);
    const { status, copy, bridge, local, settings } = manifest;
    if (status) {
        if (!manifest.name || !manifest.description) problem('a status row needs a name and description');
        if (!PROBES.includes(status.probe)) problem(`unknown probe ${status.probe}`);
        onlyKeys(status, KEYS.status[status.probe] || KEYS.status.other, 'status', problem);
        if (status.intentModel !== undefined && status.intentModel !== true) problem('status.intentModel can only be true (its writes use the intent check model)');
        if (status.probe === 'tool' && (!bridge || !isFn(status.validate) || !isFn(status.localFile))) problem('a tool probe needs a bridge, status.validate(data) and status.localFile(ctx)');
        if (['feed', 'node'].includes(status.probe) && (typeof status.file !== 'string' || !isFn(status.checked) || !Number.isInteger(status.freshMs))) problem('a feed needs status.file, freshMs and checked(data)');
    }
    if (copy !== undefined) {
        if (!status) problem('copy needs a status row');
        onlyKeys(copy, KEYS.copy, 'copy', problem);
        for (const key of ['details', 'labels', 'results']) if (copy[key] !== undefined) {
            onlyKeys(copy[key], Object.keys(copy[key]), key, problem);
            if (Object.values(copy[key]).some(text => typeof text !== 'string')) problem(`copy.${key} must map codes to text`);
            if (Object.keys(copy[key]).some(code => !/^[a-z][a-z0-9-]{1,39}$/.test(code))) problem(`copy.${key} codes are short lower-case words`);
        }
    }
    if (bridge) {
        onlyKeys(bridge, KEYS.bridge, 'bridge', problem);
        if (!/^[a-z][a-z0-9]*$/.test(bridge.server || '')) problem('bridge.server must be a short lower-case name (it prefixes the tool names)');
        if (!/^[\w.-]+\.cjs$/.test(bridge.entry || '')) problem('bridge.entry must be a .cjs file in unmute-service');
        if (bridge.compose !== undefined && !/^compose\.[\w.-]+\.yml$/.test(bridge.compose)) problem('bridge.compose must be a compose.*.yml file in unmute-service');
        if (!isFn(bridge.prepare) || !isFn(bridge.tools)) problem('bridge needs prepare(getConfig) and tools()');
    }
    if (local) {
        onlyKeys(local, KEYS.local, 'local', problem);
        if (!/^[a-zA-Z]\w*$/.test(local.option || '') || !isFn(local.create)) problem('local needs an option name and create(context)');
        for (const key of ['topic', 'deep', 'refresh']) if (local[key] !== undefined && !isFn(local[key])) problem(`local.${key} must be a function`);
    }
    let shaped = settings;
    if (settings) {
        onlyKeys(settings, KEYS.settings, 'settings', problem);
        if (!isFn(settings.test)) problem('settings needs test()');
        if (!fields.length) problem('settings needs fields');
        const unshown = fields.filter(field => !FORM_KINDS.includes(field.kind));
        if (unshown.length) problem(`Settings cannot show ${unshown.map(f => `${f.key} (${f.kind})`).join(', ')}: keep it in the setup file (settings.extras)`);
        if (settings.normalise !== undefined && !isFn(settings.normalise)) problem('settings.normalise must be a function');
        // Secrets an earlier build saved for fields this one no longer has: read back for normalise, never shown or saved again.
        if (settings.legacySecrets !== undefined && (!Array.isArray(settings.legacySecrets) || settings.legacySecrets.some(l => !l || !/^[a-z][A-Za-z0-9]{1,40}$/.test(l.key || '') || !['secret', 'certificate'].includes(l.kind) || fields.some(f => f.key === l.key)))) problem('settings.legacySecrets lists { key, kind: secret|certificate } not among the fields');
        if (settings.legacySecrets !== undefined && !isFn(settings.normalise)) problem('settings.legacySecrets needs its own normalise');
        // https for addresses outside the home network is the default; the only allowed value is an explicit opt-out.
        if (settings.httpsForRemote !== undefined && settings.httpsForRemote !== false) problem('settings.httpsForRemote can only be false (an explicit opt-out); https is the default');
        // By default the form is checked against the same fields, with the setup file's extras kept.
        shaped = Object.freeze({ ...settings, normalise: settings.normalise || ((input, extras = {}) => {
            const result = validateFields(fields, fromForm(fields, input));
            return result.ok ? { ...extras, ...result.value } : fail('invalid');
        }) });
    }
    const freezeFields = list => Object.freeze(list.map(field => Object.freeze({ ...field, ...(field.fields ? { fields: freezeFields(field.fields) } : {}) })));
    return Object.freeze({ ...manifest, fields: freezeFields(fields), ...(settings ? { settings: shaped } : {}) });
}

/** A prepare() result: one MCP server entry ({ command, args, env }) or null when it is not set up. */
function checkEntry(id, entry) {
    if (entry === null || entry === undefined) return null;
    if (!entry || typeof entry !== 'object' || typeof entry.command !== 'string' || !Array.isArray(entry.args)) throw new Error(`Connection ${id}: prepare() must return one MCP server entry or null`);
    return entry;
}

module.exports = { formList, listText, defineConnection, checkEntry, ConnectionError, fail, pick, passes, httpAddress, probe, defaultFetch, statusCode, CONFIG_DIR, TIMEOUT_MS, FIELD_KINDS, FORM_KINDS, PROBES };
