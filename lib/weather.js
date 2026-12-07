/** Local-voice Met Office weather tool. Config lives in the private ~/.config/nodie/weather.json (mode 600). */
const os = require('node:os');
const path = require('node:path');
const { WeatherService, readConfigFile, weatherToolSchema, validArgs } = require('../unmute-service/weather.cjs');

const WEATHER_CONFIG_FILE = path.join(os.homedir(), '.config/nodie/weather.json');
const WEATHER_CACHE_FILE = path.join(os.homedir(), '.config/nodie/cache/weather.json');
const weatherTool = { type: 'function', function: { name: weatherToolSchema.name, description: weatherToolSchema.description, parameters: weatherToolSchema.inputSchema } };

// Offer the tool only on weather-related turns (or a short follow-up to one) to save the small model's context.
const TOPIC = /\b(weather|forecast|rain\w*|showers?|drizzle|umbrella|coat|jacket|sunny|sunshine|sun ?cream|sunscreen|uv|snow\w*|sleet|hail|frost\w*|icy|fog(?:gy)?|mist(?:y)?|thunder\w*|storm\w*|wind(?:s|y|ier)?|gust(?:s|y)?|breezy|temperature|degrees|how (?:hot|cold|warm)|(?:hot|cold|warm|chilly|freezing|wet|dry) (?:today|tonight|tomorrow|out(?:side)?|this weekend))\b/i;
const FOLLOW_UP = /\b(what about|how about|tomorrow|tonight|today|weekend|saturday|sunday|later|this week|next few days|rest of the week)\b/i;
function requiresWeather(text, history = []) {
    if (TOPIC.test(text)) return true;
    const previousUser = history.filter(m => m.role === 'user').at(-1)?.content || '';
    return typeof previousUser === 'string' && TOPIC.test(previousUser) && FOLLOW_UP.test(text) && text.length < 120;
}

let service;
/** Shared, cached service: repeated questions within the cache window cost no API calls. */
function localWeather(when, { file = WEATHER_CONFIG_FILE, cacheFile = WEATHER_CACHE_FILE } = {}) {
    service ??= new WeatherService({ loadConfig: async () => readConfigFile(file), cacheFile });
    return service.forecast(when);
}
module.exports = { WEATHER_CONFIG_FILE, weatherTool, requiresWeather, localWeather, validWeatherArgs: validArgs };
