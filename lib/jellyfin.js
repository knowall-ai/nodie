/** Jellyfin media-library tools for local voice mode (Ollama function format). Read-only; opt-in via JELLYFIN_CONFIG_PATH. */
const { createJellyfin, createJellyfinHost, loadConfig, JellyfinError, DEFAULT_CONFIG_PATH } = require('../unmute-service/jellyfin-core.cjs');
const { allowRemoteConnections } = require('../unmute-service/kit/hosts.cjs');

/**
 * Returns null unless JELLYFIN_CONFIG_PATH is configured or a connection is saved in Settings
 * (`saved()`: its config from the keyring, or null), so existing tool lists stay unchanged.
 * fetchImpl is a unit-test seam; production uses the kit's pinned fetch.
 */
function createJellyfinSkill({ config, fetchImpl, onHandoff, saved = () => null } = {}) {
    const file = config?.('JELLYFIN_CONFIG_PATH');
    if (!file && !saved()) return null;
    // Re-read each call so credential changes apply without a restart; the Settings connection wins.
    // Same kit tool host as the Unmute bridge.
    const host = createJellyfinHost(createJellyfin({ config: () => { const own = saved(); if (own) return own; if (file) return loadConfig(file); throw new JellyfinError('not-configured'); }, fetchImpl, onHandoff, allowRemote: () => Boolean(config) && allowRemoteConnections(config) }));
    return { tools: host.localTools, handles: host.handles, call: host.call };
}
// Offer the Jellyfin tools only on media turns (or a short follow-up to one) to keep the small model's context small.
// Deliberately generous: false positives only offer the tools; false negatives mean the library cannot be checked.
const MEDIA_TOPIC = /\b(films?|movies?|cinema|tv|telly|television|shows?|series|episodes?|seasons?|documentar(?:y|ies)|cartoons?|music|songs?|albums?|tracks?|artists?|bands?|soundtracks?|watch\w*|play|listen\w*|what'?s new|recently added|library|jellyfin|do we have|have we got|got any|is there any|(?:put|stick) on(?! (?:the |a )?(?:lights?|lamps?|heating|radiators?|fan|kettle|oven|alarm)\b)|resume|continue(?! (?:to )?(?:rain|snow|drizzl)\w*)|find(?! out)|search for|who'?s in|who directed|how long is|(?:some|any)thing (?:by|with|from|new|good|to watch)|anything (?:by|with|from)|starring|directed|director|actors?|actress(?:es)?|comed(?:y|ies)|horror|thrillers?|sci-?fi|anime|kids|what did we see)\b/i;
const FOLLOW_UP_MS = 2 * 60 * 1000;
function requiresMedia(text, history = [], now = Date.now()) {
    if (MEDIA_TOPIC.test(text)) return true;
    if (text.length >= 80) return false;
    // Walk back through short follow-ups ("What year was it?" then "Who directed it?") to a recent media question.
    const users = history.filter(m => m.role === 'user' && typeof m.content === 'string').slice(-3).reverse();
    for (const turn of users) {
        if (turn.at && now - Date.parse(turn.at) > FOLLOW_UP_MS) return false;
        if (MEDIA_TOPIC.test(turn.content)) return true;
        if (turn.content.length >= 80) return false;
    }
    return false;
}
module.exports = { createJellyfinSkill, MEDIA_TOPIC, requiresMedia, DEFAULT_CONFIG_PATH };
