/** Read-only Met Office forecast MCP bridge for the Unmute backend, built on the integration kit. Never exposes the API key, raw responses or logs. */
const os = require('node:os');
const path = require('node:path');
const kit = require('./kit/index.cjs');
const { WeatherService, normalizeConfig, createWeatherHost } = require('./weather.cjs');

const VARS = { apiKey: 'WEATHER_API_KEY', latitude: 'WEATHER_LATITUDE', longitude: 'WEATHER_LONGITUDE', placeName: 'WEATHER_PLACE', timeZone: 'WEATHER_TIMEZONE', cacheMinutes: 'WEATHER_CACHE_MINUTES', dailyCallLimit: 'WEATHER_DAILY_LIMIT' };

function createWeatherServer(service) {
    return kit.createMcpServer(createWeatherHost(service), { name: 'nodie-weather' });
}
/**
 * Configuration arrives only through the private generated MCP config's environment. Every
 * WEATHER_ variable is read first and then removed (when reading the real process environment).
 */
function configFromEnv(env = process.env, { scrub = env === process.env } = {}) {
    const loaded = kit.loadConfig({ env, vars: VARS, prefix: 'WEATHER_', scrub, schema: normalizeConfig });
    return loaded.state === 'ok' ? loaded : { state: 'missing' };
}
async function run() {
    const loaded = configFromEnv();
    const service = new WeatherService({ loadConfig: async () => loaded, cacheFile: path.join(os.tmpdir(), 'nodie-weather', 'cache.json') });
    await kit.serveStdio(createWeatherServer(service), { label: 'Weather bridge' });
}
if (require.main === module) run();
module.exports = { createWeatherServer, configFromEnv };
