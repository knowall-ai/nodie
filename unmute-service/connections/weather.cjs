/**
 * Met Office weather. Local voice fetches it itself (lib/weather.js: a clear weather question is
 * answered up front), so there is no `local` entry here.
 */
const os = require('node:os');
const path = require('node:path');
const { defineConnection, probe, defaultFetch, fail, pick, statusCode, CONFIG_DIR } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'weather', name: 'Met Office weather', description: 'The forecast for where you live.', doc: 'docs/WEATHER.adoc',
    fields: [
        { key: 'apiKey', kind: 'secret', label: 'Met Office API key', help: 'From the Met Office Weather DataHub (Site Specific plan).', required: true },
        { key: 'latitude', kind: 'text', label: 'Latitude', placeholder: '51.5', required: true },
        { key: 'longitude', kind: 'text', label: 'Longitude', placeholder: '-0.12', required: true },
        { key: 'placeName', kind: 'text', label: 'Place name (optional)', help: 'What Nodie calls it, e.g. "home".' }
    ],
    status: { probe: 'tool', localFile: ctx => ctx.weatherFile, validate: data => require('../weather.cjs').normalizeConfig(data) },
    bridge: {
        server: 'weather', entry: 'weather-mcp.cjs',
        tools: () => [require('../weather.cjs').weatherTool.name],
        // Optional; the key stays in the private generated file and the server's environment only.
        prepare() {
            const weather = require('../weather.cjs');
            const read = weather.readConfigFile(path.join(os.homedir(), '.config/nodie/weather.json'));
            if (read.state === 'ok') return { weather: weather.weatherServerEntry(read.config) };
            if (read.state !== 'missing') console.log(`Weather skill skipped: ~/.config/nodie/weather.json is ${read.state === 'insecure' ? 'readable by other users (chmod 600 it)' : 'invalid'}.`);
            return {};
        },
        serverEntry: config => require('../weather.cjs').weatherServerEntry(config)
    },
    settings: {
        // A well-known public service: no address to check.
        remote: true,
        allowHosts: [require('../weather.cjs').API_HOST],
        setupFile: path.join(CONFIG_DIR, 'weather.json'),
        extras: data => pick(data, ['timeZone', 'cacheMinutes', 'dailyCallLimit']),
        normalise(input, extras = {}) {
            const config = require('../weather.cjs').normalizeConfig({ ...extras, apiKey: input.apiKey, latitude: input.latitude, longitude: input.longitude, placeName: input.placeName || undefined });
            return config || fail('invalid');
        },
        // One forecast request (it counts towards the daily allowance).
        async test(config, { fetchImpl = defaultFetch() } = {}) {
            const { API_BASE } = require('../weather.cjs');
            const url = new URL('daily', API_BASE);
            url.search = new URLSearchParams({ latitude: String(config.latitude), longitude: String(config.longitude), excludeParameterMetadata: 'true' });
            const response = await probe(fetchImpl, url, { headers: { apikey: config.apiKey, accept: 'application/json' } });
            if (!response.ok) fail(statusCode(response));
        }
    }
});
