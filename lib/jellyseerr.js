/**
 * Jellyseerr tools for local voice mode (Electron main process), on the same kit tool host as the
 * Unmute bridge. The key stays in the main process: it comes from a Settings connection (keyring),
 * ~/.config/nodie/jellyseerr.json or JELLYSEERR_API_KEY, and never reaches the renderer, model,
 * logs or tool results. request_media gets the real turn from local voice (turnOf), and the host
 * refuses it without one and runs the intent gate on the conversation's own model.
 */
const core = require('../unmute-service/jellyseerr-core.cjs');
const kit = require('../unmute-service/kit/index.cjs');
const { requiresMedia } = require('./jellyfin');

/**
 * config: Nodie's getConfig. saved(): a Settings connection's config, or null. allowRemote /
 * allowRemoteModel: the owner's connections and AI switches (from main.js via the manifest context).
 * fetchImpl/lookup/intentFetch: unit-test seams.
 */
function createJellyseerrSkill({ config, saved = () => null, logger, allowRemote = () => false, allowRemoteModel = () => false, fetchImpl, lookup, intentFetch } = {}) {
    const file = () => config?.('JELLYSEERR_CONFIG_PATH') || core.DEFAULT_CONFIG_PATH;
    // A Settings connection wins; otherwise re-read the small private file each call (no restart needed).
    const load = () => { const own = saved(); if (own) return core.fromRaw(own); return core.loadConfig(file(), { apiKey: config?.('JELLYSEERR_API_KEY') || undefined }); };
    // The intent model is the one this turn talks to: local voice passes it with each call.
    let model = {};
    const intent = { get settings() { return { ...model, allowRemote: allowRemoteModel() === true }; }, ...(intentFetch ? { fetchImpl: intentFetch } : {}) };
    const host = core.createJellyseerrHost({ config: load, allowRemote: () => allowRemote() === true, intent, fetchImpl, lookup });
    const log = kit.createLogger({ write: (level, event, fields) => logger?.write(level, event, fields), scope: 'jellyseerr' });
    let warned = false;
    return {
        /** Offered only when a valid configuration exists; a problem is logged once, as a code. */
        tools() {
            const loaded = load();
            if (loaded.state !== 'ok' && loaded.state !== 'missing' && !warned) { log.warn('config', { code: loaded.state }); warned = true; }
            return loaded.state === 'ok' ? host.localTools : [];
        },
        handles: host.handles,
        async call(name, args, { turn, ollamaUrl, model: llm, signal } = {}) {
            model = { url: ollamaUrl, model: llm };
            const result = await host.call(name, args, { signal, turn });
            // Debug trail without titles, names, URLs or keys.
            log('tool', { tool: name, status: result.status, ...(result.code ? { code: result.code } : {}) });
            return result;
        },
        refresh() { warned = false; }
    };
}

// Request words, or any media topic. "Yes" after her own "shall I request it?" counts as a follow-up.
const REQUEST_TOPIC = /\b(request\w*|download\w*|jellyseerr|overseerr|get hold of|waiting to|add (?:it|that|them) to (?:the )?(?:library|list))\b/i;
const FOLLOW_UP_MS = 2 * 60 * 1000;
function requiresRequests(text, history = [], now = Date.now()) {
    if (REQUEST_TOPIC.test(text) || requiresMedia(text, [])) return true;
    if (text.length >= 80) return false;
    const last = history.at(-1);
    if (last?.role === 'assistant' && typeof last.content === 'string' && /\brequest\b/i.test(last.content) && !(last.at && now - Date.parse(last.at) > FOLLOW_UP_MS)) return true;
    const users = history.filter(m => m.role === 'user' && typeof m.content === 'string').slice(-3).reverse();
    for (const turn of users) {
        if (turn.at && now - Date.parse(turn.at) > FOLLOW_UP_MS) return false;
        if (REQUEST_TOPIC.test(turn.content) || requiresMedia(turn.content, [])) return true;
        if (turn.content.length >= 80) return false;
    }
    return false;
}

module.exports = { createJellyseerrSkill, requiresRequests };
