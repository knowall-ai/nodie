/** Read-only Met Office forecast MCP bridge for the Unmute backend. Never exposes the API key, raw responses or logs. */
const os = require('node:os');
const path = require('node:path');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { WeatherService, normalizeConfig, weatherToolSchema, validArgs } = require('./weather.cjs');

function createWeatherServer(service) {
    const server = new Server({ name: 'nodie-weather', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [weatherToolSchema] }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
        if (request.params.name !== weatherToolSchema.name || !validArgs(request.params.arguments)) return { isError: true, content: [{ type: 'text', text: 'Invalid weather request' }] };
        const result = await service.forecast(request.params.arguments.when);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    });
    return server;
}
/** Configuration arrives only through the private generated MCP config's environment. */
function configFromEnv(env = process.env) {
    const config = normalizeConfig({ apiKey: env.WEATHER_API_KEY, latitude: env.WEATHER_LATITUDE, longitude: env.WEATHER_LONGITUDE, placeName: env.WEATHER_PLACE, timeZone: env.WEATHER_TIMEZONE, cacheMinutes: env.WEATHER_CACHE_MINUTES || undefined, dailyCallLimit: env.WEATHER_DAILY_LIMIT || undefined });
    return config ? { state: 'ok', config } : { state: 'missing' };
}
async function run() {
    const loaded = configFromEnv();
    for (const key of Object.keys(process.env)) if (key.startsWith('WEATHER_')) delete process.env[key];
    const service = new WeatherService({ loadConfig: async () => loaded, cacheFile: path.join(os.tmpdir(), 'nodie-weather', 'cache.json') });
    const server = createWeatherServer(service);
    process.on('SIGTERM', () => process.exit(0)); process.on('SIGINT', () => process.exit(0)); process.stdin.on('end', () => process.exit(0));
    await server.connect(new StdioServerTransport());
}
if (require.main === module) run().catch(() => { process.stderr.write('Weather bridge failed\n'); process.exitCode = 1; });
module.exports = { createWeatherServer, configFromEnv };
