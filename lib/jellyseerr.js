/**
 * Jellyseerr request tools for local voice mode (Electron main process). The API key stays in the
 * main process: it comes from ~/.config/nodie/jellyseerr.json or JELLYSEERR_API_KEY and never
 * reaches the renderer, model, logs or tool results. request_media passes the same two-step
 * confirmation and fail-closed intent check as the Unmute bridge, using the real transcribed turn.
 */
const core = require('../unmute-service/jellyseerr-core.cjs');
const { requiresMedia } = require('./jellyfin');

const allowRemote = config => ['1', 'true', 'yes'].includes(String(config?.('NODIE_ALLOW_REMOTE_AI') || '').toLowerCase());

class JellyseerrSkill {
    constructor({ config, fetchImpl = fetch, logger, intent = core.checkRequestIntent, lookup } = {}) {
        Object.assign(this, { config, fetch: fetchImpl, logger, intent, lookup });
        this.file = config?.('JELLYSEERR_CONFIG_PATH') || core.DEFAULT_CONFIG_PATH;
    }
    /** Re-read the small private file each turn so setup needs no restart; log a problem once, as a code. */
    settings() {
        try { return core.loadConfig(this.file, { apiKey: this.config?.('JELLYSEERR_API_KEY') || undefined, allowRemote: allowRemote(this.config) }); }
        catch (error) {
            if (error.code !== 'not-configured' && !this.warned) this.logger?.write('warn', 'jellyseerr.config', { code: error.code || 'invalid-config' });
            this.warned = error.code !== 'not-configured';
            return null;
        }
    }
    configured() { return Boolean(this.settings()); }
    /** Offered to the model only when a valid private configuration exists. */
    tools() { return this.configured() ? core.TOOLS.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } })) : []; }
    handles(name) { return core.TOOLS.some(t => t.name === name); }
    /** Returns the JSON tool-result content for one call. */
    async call(name, args, { utterance, history = [], ollamaUrl, model, signal } = {}) {
        const cfg = this.settings();
        const users = history.filter(m => m.role === 'user');
        const turn = { utterance, previousUser: users.at(-1)?.content || '', previousAssistant: history.at(-1)?.role === 'assistant' ? history.at(-1).content : '' };
        const client = core.createJellyseerr({ config: () => { if (!cfg) throw new core.JellyseerrError('not-configured'); return cfg; }, fetchImpl: this.fetch, lookup: this.lookup,
            authorize: proposal => this.intent({ fetchImpl: this.fetch, url: ollamaUrl, model, turn, proposal, signal }) });
        const result = await client.call(name, args, { signal, turn });
        // Debug trail without titles, names, URLs or keys.
        this.logger?.write('info', 'jellyseerr.tool', { tool: name, status: result.status, ...(result.code ? { code: result.code } : {}) });
        return JSON.stringify(result);
    }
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

module.exports = { JellyseerrSkill, requiresRequests };
