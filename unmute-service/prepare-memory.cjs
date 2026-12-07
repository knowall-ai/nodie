/** Generate private runtime MCP configuration from Nod.ie's existing Reverie credentials. */
const fs = require('node:fs');
const path = require('node:path');
const configPath = process.argv[2];
if (!configPath || !path.isAbsolute(configPath)) throw new Error('Pass the absolute path to Nod.ie config.js');
const { getConfig } = require(configPath);
const source = JSON.parse(fs.readFileSync(getConfig('REVERIE_CONFIG_PATH'), 'utf8')).mcpServers?.[getConfig('REVERIE_CONFIG_SERVER')];
if (!source?.env) throw new Error('Existing Reverie connection is not configured');
const env = Object.fromEntries(['NEO4J_URI', 'NEO4J_USERNAME', 'NEO4J_PASSWORD', 'NEO4J_DATABASE'].filter(k => typeof source.env[k] === 'string').map(k => [k, source.env[k]]));
// Settings → Memory connection moves the password out of this file into Nodie's keyring, which a
// plain Node script can't read. Pass it for this run instead: NEO4J_PASSWORD=... node prepare-memory.cjs ...
if (!env.NEO4J_PASSWORD) {
    if (!process.env.NEO4J_PASSWORD) throw new Error("The memory password is no longer in the setup file (Nodie keeps it in the keyring). Run again with NEO4J_PASSWORD set for this command.");
    env.NEO4J_PASSWORD = process.env.NEO4J_PASSWORD;
}
const uri = new URL(env.NEO4J_URI);
if (['localhost', '127.0.0.1', '[::1]'].includes(uri.hostname)) {
    if (!process.argv[3]) throw new Error('Pass the Docker-network hostname for the existing Neo4j instance');
    uri.hostname = process.argv[3]; env.NEO4J_URI = uri.toString();
}
const output = path.join(__dirname, 'generated/mcp.json');
fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
// save_memory is authorised by a fail-closed check of the real utterance using the conversation's own
// LLM (expanded by Unmute's MCP manager). Empty means every save is refused; override with
// NODIE_MEMORY_INTENT_LLM_URL/MODEL.
Object.assign(env, { MEMORY_INTENT_LLM_URL: process.env.NODIE_MEMORY_INTENT_LLM_URL || '${KYUTAI_LLM_URL}', MEMORY_INTENT_LLM_MODEL: process.env.NODIE_MEMORY_INTENT_LLM_MODEL || '${KYUTAI_LLM_MODEL}', MEMORY_INTENT_NUM_CTX: '${OLLAMA_NUM_CTX:-8192}' });
const mcpServers = { reverie: { command: 'node', args: ['/app/nodie/reverie-bridge.cjs'], env }, ...require('./prepare-jellyfin.cjs').jellyfinMcpServers(getConfig), ...require('./prepare-downloads.cjs').downloadsMcpServers(getConfig) };
// Met Office weather skill: optional; the key stays in this private generated file and the server's environment only.
const weather = require('./weather.cjs').readConfigFile(require('node:path').join(require('node:os').homedir(), '.config/nodie/weather.json'));
if (weather.state === 'ok') mcpServers.weather = { command: 'node', args: ['/app/nodie/weather-mcp.cjs'], env: { WEATHER_API_KEY: weather.config.apiKey, WEATHER_LATITUDE: String(weather.config.latitude), WEATHER_LONGITUDE: String(weather.config.longitude), WEATHER_TIMEZONE: weather.config.timeZone, WEATHER_DAILY_LIMIT: String(weather.config.dailyCallLimit), WEATHER_CACHE_MINUTES: String(weather.config.cacheMs / 60000), ...(weather.config.placeName ? { WEATHER_PLACE: weather.config.placeName } : {}) } };
else if (weather.state !== 'missing') console.log(`Weather skill skipped: ~/.config/nodie/weather.json is ${weather.state === 'insecure' ? 'readable by other users (chmod 600 it)' : 'invalid'}.`);
// Home Assistant skill: optional; omitted (with its token) whenever the private config is absent.
const homeAssistant = require('./prepare-home-assistant.cjs').homeAssistantMcpServer();
if (homeAssistant) mcpServers.homeassistant = homeAssistant;
// Frigate door history: optional; omitted (with any token) whenever ~/.config/nodie/frigate.json is absent.
const frigate = require('./prepare-frigate.cjs').frigateMcpServer();
if (frigate) mcpServers.frigate = frigate;
fs.writeFileSync(output, JSON.stringify({ mcpServers }), { mode: 0o600 });
fs.chmodSync(output, 0o600);
console.log('Private Reverie configuration prepared.');
