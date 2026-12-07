/**
 * Add the Home Assistant bridge to the private generated MCP config (generated/mcp.json, mode 600),
 * keeping any other configured servers. Reads ~/.config/nodie/home-assistant.json ({url, token}).
 * Usage: node prepare-home-assistant.cjs [config-path] [docker-hostname]
 *        node prepare-home-assistant.cjs --remove   (drop the entry and its token)
 * A loopback URL is rewritten to host.docker.internal (compose.home-assistant.yml maps it to the
 * host gateway) unless a Docker-network hostname for the Home Assistant container is given.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadHomeAssistantConfig } = require('./home-assistant.cjs');
const { allowRemoteConnections, allowRemoteAi } = require('./kit/hosts.cjs');

function remove(output = path.join(__dirname, 'generated/mcp.json')) {
    let existing;
    try { existing = JSON.parse(fs.readFileSync(output, 'utf8')); } catch { return false; }
    if (!existing.mcpServers?.homeassistant) return false;
    delete existing.mcpServers.homeassistant;
    fs.writeFileSync(output, JSON.stringify(existing), { mode: 0o600 });
    fs.chmodSync(output, 0o600);
    return true;
}
const DEFAULT_CONFIG = path.join(os.homedir(), '.config/nodie/home-assistant.json');
/**
 * The MCP server entry for generated/mcp.json, or null when no private config exists.
 * getConfig: Nodie's configuration (.env); the owner's remote switches are read from it, not from process.env:
 * the connections switch for Home Assistant itself, the AI switch for the intent-check model (as in local voice).
 */
function homeAssistantMcpServer({ configPath = DEFAULT_CONFIG, host, getConfig = name => process.env[name] } = {}) {
    const config = loadHomeAssistantConfig(configPath);
    return config ? homeAssistantServerEntry(config, host, { allowRemote: allowRemoteConnections(getConfig), allowRemoteAi: allowRemoteAi(getConfig) }) : null;
}
/** The entry for a validated {url, token, exclude} (also used by Settings → Connections). */
function homeAssistantServerEntry(config, host, { allowRemote = false, allowRemoteAi: remoteModel = false } = {}) {
    const url = new URL(config.url);
    if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) url.hostname = host || 'host.docker.internal';
    else if (host) url.hostname = host;
    return { command: 'node', args: ['/app/nodie/home-assistant-mcp.cjs'], env: {
        HA_URL: url.toString().replace(/\/$/, ''), HA_TOKEN: config.token, HA_EXCLUDE: JSON.stringify(config.exclude), ...(config.music ? { HA_MUSIC: JSON.stringify(config.music) } : {}),
        ...(allowRemote ? { HA_ALLOW_REMOTE: '1' } : {}),
        // The intent check's model server is an AI endpoint: its own switch, as in local voice.
        ...(remoteModel ? { HA_INTENT_ALLOW_REMOTE: '1' } : {}),
        // Default: expanded by Unmute's MCP manager from the backend's own LLM settings. Empty means
        // every device change is refused (fail closed); override with NODIE_HA_INTENT_LLM_URL/MODEL.
        HA_INTENT_LLM_URL: process.env.NODIE_HA_INTENT_LLM_URL || '${KYUTAI_LLM_URL}', HA_INTENT_LLM_MODEL: process.env.NODIE_HA_INTENT_LLM_MODEL || '${KYUTAI_LLM_MODEL}',
        // Match the conversation's context size so Ollama does not reload the model for the check.
        HA_INTENT_NUM_CTX: '${OLLAMA_NUM_CTX:-8192}'
    } };
}
function prepare({ configPath = DEFAULT_CONFIG, host, output = path.join(__dirname, 'generated/mcp.json') } = {}) {
    const server = homeAssistantMcpServer({ configPath, host });
    if (!server) throw new Error(`Create ${configPath} (mode 600) with {"url": "...", "token": "..."} first`);
    let existing = { mcpServers: {} };
    try { existing = JSON.parse(fs.readFileSync(output, 'utf8')); } catch { /* first server */ }
    existing.mcpServers = { ...(existing.mcpServers || {}), homeassistant: server };
    fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
    fs.writeFileSync(output, JSON.stringify(existing), { mode: 0o600 });
    fs.chmodSync(output, 0o600);
    return output;
}
if (require.main === module && process.argv[2] === '--remove') {
    console.log(remove() ? 'Home Assistant removed from the private MCP configuration.' : 'No Home Assistant entry to remove.');
} else if (require.main === module) {
    try { prepare({ ...(process.argv[2] ? { configPath: path.resolve(process.argv[2]) } : {}), host: process.argv[3] }); console.log('Private Home Assistant configuration prepared.'); }
    catch (error) { console.error(error.code ? `Home Assistant configuration problem: ${error.code}` : error.message); process.exitCode = 1; }
}
module.exports = { prepare, remove, homeAssistantMcpServer, homeAssistantServerEntry };
