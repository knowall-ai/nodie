/** Download-progress tool for local voice mode (Ollama function format). Read-only; opt-in via DOWNLOADS_CONFIG_PATH. */
const { createDownloads, createDownloadsHost, loadConfig } = require('../unmute-service/downloads-core.cjs');
const { allowRemoteConnections } = require('../unmute-service/kit/hosts.cjs');

/** Returns null unless DOWNLOADS_CONFIG_PATH is configured, so existing tool lists stay unchanged. */
function createDownloadsSkill({ config, fetchImpl } = {}) {
    const file = config?.('DOWNLOADS_CONFIG_PATH');
    if (!file) return null;
    // Re-read the small private file each call so credential changes apply without a restart.
    // Same kit tool host as the Unmute bridge; fetchImpl is a unit-test seam (production uses the kit's pinned fetch).
    const host = createDownloadsHost(createDownloads({ config: () => loadConfig(file), fetchImpl, allowRemote: () => allowRemoteConnections(config) }));
    return { tools: host.localTools, handles: host.handles, call: host.call };
}
// Offer the tool only on download-ish turns (or a short follow-up to one) to keep the small model's context small.
const DOWNLOAD_TOPIC = /\b(?:download\w*|torrent\w*|sonarr|radarr|transmission)\b|\b(?:ready|done|finished|here) yet\b|\bhow long (?:until|till|before)\b.*\b(?:ready|done|finished|here|watch)\b/i;
const FOLLOW_UP_MS = 2 * 60 * 1000;
function requiresDownloads(text, history = [], now = Date.now()) {
    if (DOWNLOAD_TOPIC.test(text)) return true;
    if (text.length >= 80) return false;
    const users = history.filter(m => m.role === 'user' && typeof m.content === 'string').slice(-3).reverse();
    for (const turn of users) {
        if (turn.at && now - Date.parse(turn.at) > FOLLOW_UP_MS) return false;
        if (DOWNLOAD_TOPIC.test(turn.content)) return true;
        if (turn.content.length >= 80) return false;
    }
    return false;
}
module.exports = { createDownloadsSkill, DOWNLOAD_TOPIC, requiresDownloads };
