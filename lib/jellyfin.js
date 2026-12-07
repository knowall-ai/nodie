/** Jellyfin media-library tools for local voice mode (Ollama function format). Read-only; opt-in via JELLYFIN_CONFIG_PATH. */
const { createJellyfin, loadConfig, DEFAULT_CONFIG_PATH } = require('../unmute-service/jellyfin-core.cjs');

/** Returns null unless JELLYFIN_CONFIG_PATH is configured, so existing tool lists stay unchanged. */
function createJellyfinSkill({ config, fetchImpl = fetch, onHandoff } = {}) {
    const file = config?.('JELLYFIN_CONFIG_PATH');
    if (!file) return null;
    // Re-read the small private file each call so credential changes apply without a restart.
    const client = createJellyfin({ config: () => loadConfig(file), fetchImpl, onHandoff });
    return {
        tools: client.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } })),
        handles: client.handles,
        call: client.call
    };
}
// Offer the Jellyfin tools only on media turns (or a short follow-up to one) to keep the small model's context small.
// False positives only offer the tools; false negatives mean the library cannot be checked on that turn.
const MEDIA_TOPIC = /\b(films?|movies?|cinema|tv|telly|television|shows?|series|episodes?|seasons?|documentar(?:y|ies)|cartoons?|music|songs?|albums?|tracks?|artists?|bands?|soundtracks?|watch\w*|play|listen\w*|what'?s new|recently added|library|jellyfin|do we have|have we got|got any|anything (?:by|with|from)|starring|directed by)\b/i;
function requiresMedia(text, history = []) {
    if (MEDIA_TOPIC.test(text)) return true;
    if (text.length >= 80) return false;
    // "What about the second one?" or "Play it" right after a media question.
    const last = history.filter(m => m.role === 'user' && typeof m.content === 'string').at(-1);
    return Boolean(last && MEDIA_TOPIC.test(last.content));
}
module.exports = { createJellyfinSkill, requiresMedia, DEFAULT_CONFIG_PATH };
