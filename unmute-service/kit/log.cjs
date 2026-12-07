/**
 * Codes-only logging for integrations. There is no free-text parameter: an event name and a
 * fields object whose keys come from an allow-list and whose values are short codes, counts or
 * durations. Anything else is dropped, so titles, names, URLs and secrets cannot be logged by accident.
 */
const KEYS = new Set(['code', 'status', 'tool', 'action', 'count', 'total', 'ms', 'durationMs', 'attempt', 'state', 'outcome', 'source', 'bytes']);
const CODE = /^[a-z0-9][a-z0-9._:-]{0,47}$/i;

function safeFields(fields = {}, keys = KEYS) {
    const out = {};
    if (!fields || typeof fields !== 'object') return out;
    for (const [key, value] of Object.entries(fields)) {
        if (!keys.has(key)) continue;
        if (typeof value === 'number' && Number.isFinite(value)) out[key] = Math.round(value * 1000) / 1000;
        else if (typeof value === 'boolean') out[key] = value;
        else if (typeof value === 'string' && CODE.test(value)) out[key] = value;
    }
    return out;
}

/**
 * createLogger({ write, scope, keys }): write(level, event, fields) is the sink (the Electron
 * logger's write, or nothing in a bridge, whose stdout is the MCP protocol).
 * Returns log(event, fields) plus info/warn/error.
 */
function createLogger({ write = () => {}, scope = '', keys } = {}) {
    const allowed = keys ? new Set([...KEYS, ...keys]) : KEYS;
    const emit = (level, event, fields) => {
        if (typeof event !== 'string' || !CODE.test(event)) return;
        try { write(level, scope ? `${scope}.${event}` : event, safeFields(fields, allowed)); } catch { /* logging never breaks a tool */ }
    };
    const log = (event, fields) => emit('info', event, fields);
    log.info = log; log.warn = (event, fields) => emit('warn', event, fields); log.error = (event, fields) => emit('error', event, fields);
    return log;
}

module.exports = { createLogger, safeFields, LOG_KEYS: KEYS };
