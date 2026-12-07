/** Conformance fixture: Met Office weather (an internet API on one allowed host, over HTTPS). */
const fs = require('node:fs');
const path = require('node:path');

const HOST = 'data.hub.api.metoffice.gov.uk';
const hour = 3600000;
function series(hostile, HOSTILE) {
    const start = Math.floor(Date.now() / hour) * hour - hour;
    const hourly = Array.from({ length: 48 }, (_, i) => ({ time: new Date(start + i * hour).toISOString().replace('.000', ''), screenTemperature: 10 + (i % 5), feelsLikeTemperature: 8, windSpeed10m: 3, windGustSpeed10m: 6, windDirectionFrom10m: 200, significantWeatherCode: 7, probOfPrecipitation: 20, uvIndex: 1 }));
    return { features: [{ properties: { location: { name: hostile ? HOSTILE : 'Exampletown' }, modelRunDate: new Date(start).toISOString(), timeSeries: hourly } }] };
}

module.exports = {
    id: 'weather',
    bridge: 'unmute-service/weather-mcp.cjs',
    network: 'internet',
    internetHost: HOST,
    tls: true,
    scrub: ['WEATHER_'],
    maxChars: 1500,
    env: ({ secret }) => ({ WEATHER_API_KEY: secret, WEATHER_LATITUDE: '51.5', WEATHER_LONGITUDE: '-0.1', WEATHER_TIMEZONE: 'Europe/London' }),
    respond: (req, { hostile, HOSTILE }) => req.path.includes('/hourly') ? series(hostile, HOSTILE) : [404, {}],
    reads: [['get_weather_forecast', { when: 'now' }]],
    ok: result => result?.status === 'ok' && typeof result.summary === 'string',
    local: ({ secret, dir }) => {
        const file = path.join(dir, 'weather.json');
        fs.writeFileSync(file, JSON.stringify({ apiKey: secret, latitude: 51.5, longitude: -0.1, timeZone: 'Europe/London' }), { mode: 0o600 });
        const { localWeather } = require('../../../lib/weather');
        return (name, args) => localWeather(args.when, { file, cacheFile: path.join(dir, 'cache.json') });
    }
};
