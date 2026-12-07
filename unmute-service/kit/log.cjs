/**
 * Codes-only logging for integrations. There is no free-text parameter: an event name and a
 * fields object whose keys come from an allow-list and whose values are numbers, booleans or
 * short lower-case codes (letters, digits, - and _; no dots, colons or slashes, so no hostname,
 * address, URL or path fits, and no long hex or digit run, so no key or token does). This makes
 * accidental leaks unlikely, not impossible: a single word such as a name still fits the code
 * shape, so never pass names or titles as values. `codes` restricts a key to a fixed set.
 */
const KEYS = new Set(['code', 'status', 'tool', 'action', 'count', 'total', 'ms', 'durationMs', 'attempt', 'state', 'outcome', 'source', 'bytes']);
const CODE = /^[a-z][a-z0-9_-]{0,39}$/;
const EVENT = /^[a-z][a-z0-9._-]{0,63}$/;
// A key or token: 12+ hex characters, or 6+ digits in a row.
const SECRETISH = /[0-9a-f]{12,}|\d{6,}/;
const codeValue = value => CODE.test(value) && !SECRETISH.test(value);

function safeFields(fields = {}, keys = KEYS, codes = {}) {
    const out = {};
    if (!fields || typeof fields !== 'object') return out;
    for (const [key, value] of Object.entries(fields)) {
        if (!keys.has(key)) continue;
        if (typeof value === 'number' && Number.isFinite(value)) out[key] = Math.round(value * 1000) / 1000;
        else if (typeof value === 'boolean') out[key] = value;
        else if (typeof value === 'string' && (codes[key] ? codes[key].includes(value) : codeValue(value))) out[key] = value;
    }
    return out;
}

/**
 * createLogger({ write, scope, keys, codes }): write(level, event, fields) is the sink (the Electron
 * logger's write, or nothing in a bridge, whose stdout is the MCP protocol).
 * Returns log(event, fields) plus info/warn/error.
 */
function createLogger({ write = () => {}, scope = '', keys, codes = {} } = {}) {
    const allowed = keys ? new Set([...KEYS, ...keys]) : KEYS;
    const emit = (level, event, fields) => {
        if (typeof event !== 'string' || !EVENT.test(event)) return;
        try { write(level, scope ? `${scope}.${event}` : event, safeFields(fields, allowed, codes)); } catch { /* logging never breaks a tool */ }
    };
    const log = (event, fields) => emit('info', event, fields);
    log.info = log; log.warn = (event, fields) => emit('warn', event, fields); log.error = (event, fields) => emit('error', event, fields);
    return log;
}

module.exports = { createLogger, safeFields, LOG_KEYS: KEYS };
