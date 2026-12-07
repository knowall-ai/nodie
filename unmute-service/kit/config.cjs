/**
 * Private configuration for integrations, from one of two places:
 *  - the Unmute container: environment variables written into the private generated MCP config.
 *    They are read into a snapshot FIRST and only then removed from process.env, so child
 *    processes never inherit them and a lazy validation later still has the values.
 *  - the Electron app: a small JSON file under ~/.config/nodie that must be private (mode 600).
 *
 * Results never throw and never echo a value: { state: 'ok', config } or
 * { state: 'missing' | 'not-private' | 'invalid', errors? } where errors maps field → code.
 */
const fs = require('node:fs');

/** Read the named variables (and any starting with `prefix`) into a snapshot, then delete them. */
function takeEnv({ names = [], prefix, env = process.env, scrub = true } = {}) {
    const keys = new Set(names);
    if (prefix) for (const key of Object.keys(env)) if (key.startsWith(prefix)) keys.add(key);
    const snapshot = {};
    for (const key of keys) if (Object.hasOwn(env, key)) snapshot[key] = env[key];
    if (scrub) for (const key of keys) delete env[key];
    return snapshot;
}

/** Read a private JSON file: missing, not-private (group/world bits set), invalid (size, type, JSON). */
function readPrivateJson(file, { maxBytes = 16384, fsImpl = fs, platform = process.platform } = {}) {
    let stat;
    try { stat = fsImpl.statSync(file); } catch { return { state: 'missing' }; }
    if (typeof stat.isFile === 'function' && !stat.isFile()) return { state: 'invalid' };
    if (platform !== 'win32' && (stat.mode & 0o077)) return { state: 'not-private' };
    if (stat.size > maxBytes) return { state: 'invalid' };
    try {
        const raw = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? { state: 'ok', raw } : { state: 'invalid' };
    } catch { return { state: 'invalid' }; }
}

/**
 * The field vocabulary, shared by connection manifests (unmute-service/connections/*.cjs) and
 * integration config. A schema is a list [{ key, kind, ... }] or an object { key: { kind, ... } }:
 *   address       http(s) URL with no credentials, query or fragment (trailing slash removed)
 *   url           the same; `query: true` also allows a query string (url-with-query)
 *   text          one line; `maxLength`, `pattern`
 *   secret        kept in the keyring, never shown back; `pattern`
 *   certificate   a PEM block, kept as written
 *   number, integer   `min`, `max` (numeric strings are accepted from forms)
 *   boolean       true/false ('true'/'false' from forms)
 *   enum          one of `values`
 *   time          HH:MM (24 hour)
 *   time-range    HH:MM-HH:MM (may cross midnight), returned as { from, to }
 *   list          strings; `max` items, `pattern` per item
 *   group         an object of sub-fields (`fields`), e.g. a player's { entity, name }
 *   objects       a list of groups (`fields`, `max`): several instances of one thing
 * Every kind takes `required` and `default`. Returns { ok, value, errors } where errors maps the
 * field (dotted for sub-fields: "players.0.entity") to a code, never the value:
 * required, type, pattern, range, too-long, url, unknown.
 */
const FIELD_KINDS = Object.freeze(['address', 'url', 'text', 'secret', 'certificate', 'number', 'integer', 'boolean', 'enum', 'time', 'time-range', 'list', 'group', 'objects']);
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const asSchema = fields => Array.isArray(fields) ? Object.fromEntries(fields.map(field => [field.key, field])) : fields;

/** One value of one field: { value } or { error }, where `error` may be an object of sub-field codes. */
function checkField(field, v) {
    const kind = field.kind || 'text';
    if (kind === 'number' || kind === 'integer') {
        if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) v = Number(v);
        if (typeof v !== 'number' || !Number.isFinite(v) || (kind === 'integer' && !Number.isInteger(v))) return { error: 'type' };
        if ((field.min !== undefined && v < field.min) || (field.max !== undefined && v > field.max)) return { error: 'range' };
        return { value: v };
    }
    if (kind === 'boolean') {
        if (v === 'true' || v === 'false') v = v === 'true';
        return typeof v === 'boolean' ? { value: v } : { error: 'type' };
    }
    if (kind === 'list') {
        if (!Array.isArray(v) || v.some(item => typeof item !== 'string')) return { error: 'type' };
        if (field.max !== undefined && v.length > field.max) return { error: 'range' };
        if (field.pattern && v.some(item => !field.pattern.test(item))) return { error: 'pattern' };
        return { value: v.slice() };
    }
    if (kind === 'group') {
        const inner = validateFields(field.fields || [], v);
        return inner.ok ? { value: inner.value } : { error: inner.errors };
    }
    if (kind === 'objects') {
        if (!Array.isArray(v)) return { error: 'type' };
        if (field.max !== undefined && v.length > field.max) return { error: 'range' };
        const value = [], errors = {};
        v.forEach((item, index) => {
            const inner = validateFields(field.fields || [], item);
            if (inner.ok) value.push(inner.value);
            else for (const [key, code] of Object.entries(inner.errors)) errors[key ? `${index}.${key}` : String(index)] = code;
        });
        return Object.keys(errors).length ? { error: errors } : { value };
    }
    if (typeof v !== 'string') return { error: 'type' };
    if (kind !== 'certificate') v = v.trim();
    if (v.length > (field.maxLength || (kind === 'certificate' ? 8192 : kind === 'secret' ? 4096 : 512))) return { error: 'too-long' };
    if (kind === 'url' || kind === 'address') {
        let url;
        try { url = new URL(v); } catch { return { error: 'url' }; }
        if (!(field.protocols || ['http:', 'https:']).includes(url.protocol) || url.username || url.password || url.hash || (url.search && !(kind === 'url' && field.query))) return { error: 'url' };
        v = url.search ? url.toString() : url.toString().replace(/\/$/, '');
    } else if (kind === 'enum') {
        if (!(field.values || []).includes(v)) return { error: 'type' };
    } else if (kind === 'time') {
        if (!TIME.test(v)) return { error: 'pattern' };
    } else if (kind === 'time-range') {
        const [from, to, extra] = v.split(/\s*-\s*/);
        if (extra !== undefined || !TIME.test(from || '') || !TIME.test(to || '')) return { error: 'pattern' };
        return { value: { from, to } };
    } else if (kind !== 'certificate' && /[\u0000-\u001f\u007f]/.test(v)) return { error: 'pattern' };
    if (field.pattern && !field.pattern.test(v)) return { error: 'pattern' };
    return { value: v };
}

function validateFields(fields, raw, { allowUnknown = false } = {}) {
    const schema = asSchema(fields || {});
    const errors = {}, value = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, value: null, errors: { '': 'type' } };
    if (!allowUnknown) for (const key of Object.keys(raw)) if (!Object.hasOwn(schema, key)) errors[key] = 'unknown';
    for (const [key, field] of Object.entries(schema)) {
        const v = raw[key];
        if (v === undefined || v === null || v === '') {
            if (field.default !== undefined) value[key] = field.default;
            else if (field.required) errors[key] = 'required';
            continue;
        }
        const checked = checkField(field, v);
        if (checked.error === undefined) value[key] = checked.value;
        else if (typeof checked.error === 'string') errors[key] = checked.error;
        else for (const [sub, code] of Object.entries(checked.error)) errors[sub ? `${key}.${sub}` : key] = code;
    }
    return Object.keys(errors).length ? { ok: false, value: null, errors } : { ok: true, value, errors: {} };
}

function validate(schema, raw) {
    if (typeof schema === 'function') {
        try { const config = schema(raw); return config ? { state: 'ok', config } : { state: 'invalid' }; }
        catch { return { state: 'invalid' }; }
    }
    const result = validateFields(schema, raw);
    return result.ok ? { state: 'ok', config: Object.freeze(result.value) } : { state: 'invalid', errors: result.errors };
}

/**
 * Load an integration's configuration.
 *   vars: { field: 'ENV_NAME' } — one variable per field; or json: 'ENV_NAME' holding the whole object
 *   prefix: also scrub every variable with this prefix
 *   file: the private JSON file used when the environment has none of the variables
 *   schema: a field schema (above) or a function raw → config (throw or return null when invalid)
 * The environment is read before anything is deleted, and is scrubbed even when invalid.
 */
function loadConfig({ env = process.env, vars, json, prefix, file, schema, scrub = true, maxBytes } = {}) {
    const names = [...Object.values(vars || {}), ...(json ? [json] : [])];
    if (names.length || prefix) {
        const snapshot = takeEnv({ names, prefix, env, scrub });
        const present = names.some(name => snapshot[name] !== undefined && snapshot[name] !== '');
        if (present) {
            let raw;
            if (json) { try { raw = JSON.parse(snapshot[json]); } catch { return { state: 'invalid' }; } }
            else raw = Object.fromEntries(Object.entries(vars).filter(([, name]) => snapshot[name] !== undefined && snapshot[name] !== '').map(([field, name]) => [field, snapshot[name]]));
            return validate(schema, raw);
        }
        if (!file) return { state: 'missing' };
    }
    if (!file) return { state: 'missing' };
    const read = readPrivateJson(file, maxBytes ? { maxBytes } : {});
    return read.state === 'ok' ? validate(schema, read.raw) : read;
}

module.exports = { FIELD_KINDS, takeEnv, readPrivateJson, validateFields, loadConfig };
