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
module.exports = { createJellyfinSkill, DEFAULT_CONFIG_PATH };
