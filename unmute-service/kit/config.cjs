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
 * A small field schema shared with connection manifests:
 *   { key: { kind: 'url'|'text'|'secret'|'certificate'|'number'|'integer'|'boolean'|'enum'|'list',
 *            required, pattern, min, max, maxLength, values, protocols, default } }
 * Returns { ok, value, errors } where errors maps the field to a code (never the value):
 * required, type, pattern, range, too-long, url, unknown.
 */
function validateFields(fields, raw, { allowUnknown = false } = {}) {
    const errors = {}, value = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, value: null, errors: { '': 'type' } };
    if (!allowUnknown) for (const key of Object.keys(raw)) if (!Object.hasOwn(fields, key)) errors[key] = 'unknown';
    for (const [key, field] of Object.entries(fields)) {
        let v = raw[key];
        if (v === undefined || v === null || v === '') {
            if (field.default !== undefined) value[key] = field.default;
            else if (field.required) errors[key] = 'required';
            continue;
        }
        const kind = field.kind || 'text';
        if (kind === 'number' || kind === 'integer') {
            if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) v = Number(v);
            if (typeof v !== 'number' || !Number.isFinite(v) || (kind === 'integer' && !Number.isInteger(v))) { errors[key] = 'type'; continue; }
            if ((field.min !== undefined && v < field.min) || (field.max !== undefined && v > field.max)) { errors[key] = 'range'; continue; }
        } else if (kind === 'boolean') {
            if (v === 'true' || v === 'false') v = v === 'true';
            if (typeof v !== 'boolean') { errors[key] = 'type'; continue; }
        } else if (kind === 'list') {
            if (!Array.isArray(v) || v.some(item => typeof item !== 'string')) { errors[key] = 'type'; continue; }
            if (field.max !== undefined && v.length > field.max) { errors[key] = 'range'; continue; }
            if (field.pattern && v.some(item => !field.pattern.test(item))) { errors[key] = 'pattern'; continue; }
        } else {
            if (typeof v !== 'string') { errors[key] = 'type'; continue; }
            if (kind !== 'certificate') v = v.trim();
            if (v.length > (field.maxLength || (kind === 'certificate' ? 8192 : kind === 'secret' ? 4096 : 512))) { errors[key] = 'too-long'; continue; }
            if (kind === 'url') {
                let url;
                try { url = new URL(v); } catch { errors[key] = 'url'; continue; }
                if (!(field.protocols || ['http:', 'https:']).includes(url.protocol) || url.username || url.password || url.search || url.hash) { errors[key] = 'url'; continue; }
                v = url.toString().replace(/\/$/, '');
            } else if (kind === 'enum') {
                if (!(field.values || []).includes(v)) { errors[key] = 'type'; continue; }
            } else if (/[\u0000-\u001f\u007f]/.test(v) && kind !== 'certificate') { errors[key] = 'pattern'; continue; }
            if (field.pattern && !field.pattern.test(v)) { errors[key] = 'pattern'; continue; }
        }
        value[key] = v;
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

module.exports = { takeEnv, readPrivateJson, validateFields, loadConfig };
