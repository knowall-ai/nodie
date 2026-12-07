/** Local-voice Met Office weather tool. Config lives in the private ~/.config/nodie/weather.json (mode 600). */
const os = require('node:os');
const path = require('node:path');
const { WeatherService, readConfigFile, weatherToolSchema, createWeatherHost, validArgs } = require('../unmute-service/weather.cjs');

const WEATHER_CONFIG_FILE = path.join(os.homedir(), '.config/nodie/weather.json');
const WEATHER_CACHE_FILE = path.join(os.homedir(), '.config/nodie/cache/weather.json');
const weatherTool = { type: 'function', function: { name: weatherToolSchema.name, description: weatherToolSchema.description, parameters: weatherToolSchema.inputSchema } };

// Offer the tool only on weather-related turns (or short follow-ups to one) to save the small model's context.
// This filter is deliberately broad: false positives only offer the tool. Fetching up front uses the stricter
// fetchesWeather below, because an injected forecast steers the reply towards the weather.
const TOPIC = /\b(weather|forecast|rain\w*|showers?|drizzle|umbrella|coat|jacket|sunny|sunshine|sun ?cream|sunscreen|uv|snow\w*|sleet|hail|frost\w*|icy|fog(?:gy)?|mist(?:y)?|cloud\w*|overcast|humid\w*|muggy|thunder\w*|storm\w*|wind(?:s|y|ier)?|gust(?:s|y)?|breezy|temperature|degrees|how (?:hot|cold|warm)|(?:is it|will it be|it'?s|be|getting|feel) (?:going to be )?(?:very |really |so |too )?(?:hot|cold|warm|chilly|freezing|nice|wet|dry|mild|grey|gray)|(?:hot|cold|warm|chilly|freezing|wet|dry|nice) (?:today|tonight|tomorrow|out(?:side)?|this weekend)|(?:like|nice|out) outside|nice out)\b/i;
const FOLLOW_UP = /\b(what about|how about|now|tomorrow|tonight|today|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday|later|this week|next few days|rest of the week|morning|afternoon|evening)\b/i;
function requiresWeather(text, history = []) {
    if (TOPIC.test(text)) return true;
    if (!FOLLOW_UP.test(text) || text.length >= 120) return false;
    // Walk back through short follow-ups ("What about tomorrow?" then "And Sunday?") to the weather question.
    const users = history.filter(m => m.role === 'user' && typeof m.content === 'string').slice(-3).reverse();
    for (const turn of users) {
        if (TOPIC.test(turn.content)) return true;
        if (!FOLLOW_UP.test(turn.content) || turn.content.length >= 120) return false;
    }
    return false;
}

// Stricter test for fetching the forecast up front. Everyday speech ("That would be nice", "I feel cold",
// "upload it to the cloud", "How hot is the GPU?") must not match; the tool is still offered on those turns.
const FETCH_TOPIC = /\b(weather|forecast|rain(?:s|ing|y|ed|fall)?|showers|drizzl\w*|umbrella|snow(?:s|ing|y|ed|fall)?|sleet|hail(?! caesar)|frost(?:y|s)?|fog(?:gy)?|thunder\w*|sun ?cream|sunscreen|windy|sunny|cloudy|overcast|icy|humid|muggy|(?:need|take|wear|bring|want) (?:a |an |my |your |the )?(?:coat|jacket|umbrella)(?! (?:off|potato))|how (?:hot|cold|warm|wet) (?:is it|will it be|is it going to be|will it get)(?! (?:in|inside|indoors|upstairs|downstairs)\b)|temperature (?:outside|today|tonight|tomorrow)|(?:hot|cold|warm|chilly|freezing|wet|dry|mild|nice) (?:outside|out|today|tonight|tomorrow|this (?:morning|afternoon|evening|weekend))|(?:like|nice|out) outside|nice out)\b/i;
// Only a bare period phrase counts ("And Sunday?", "What about tomorrow morning?"), not "What about dinner tonight?".
const FETCH_FOLLOW_UP = /^(?:and|or|what about|how about)\s+(?:for |on )?(?:the )?(?:day after tomorrow|weekend|tonight|today|now|later|tomorrow(?: (?:morning|afternoon|evening|night))?|this (?:morning|afternoon|evening|weekend|week)|next (?:week|few days)|(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?: (?:morning|afternoon|evening|night))?)(?: then)?\s*[?.!]*$/i;
function fetchesWeather(text, history = [], depth = 0) {
    if (FETCH_TOPIC.test(text)) return true;
    // "What about Sunday?" or "And tomorrow?" straight after a weather question (chains up to three deep).
    if (depth >= 3 || !FETCH_FOLLOW_UP.test(text.trim())) return false;
    const index = history.findLastIndex(m => m.role === 'user' && typeof m.content === 'string');
    return index >= 0 && fetchesWeather(history[index].content, history.slice(0, index), depth + 1);
}

// Deterministic period for the up-front fetch; the model can still ask for another period as a follow-up.
// "next week" maps to next_days, which covers only about five days; the tool stays offered for other periods.
const PERIOD_RULES = [
    ['next_days', /\b(day after tomorrow|next (?:few|five|5|couple of) days|(?:this|next|the) week|rest of the week|week ahead|coming days|few days|monday|tuesday|wednesday|thursday|friday)\b/i],
    ['weekend', /\b(weekend|saturday|sunday)\b/i],
    ['tomorrow', /\btomorrow\b/i],
    ['tonight', /\b(tonight|this evening|overnight)\b/i],
    // Checked before "now" so "today or should I go now?" keeps the named period.
    ['today', /\b(today|this (?:morning|afternoon)|later)\b/i],
    ['now', /\b(right now|now|at the moment|currently|is it (?:raining|snowing|drizzling|windy|sunny|foggy|icy|freezing|cold|hot|warm|chilly)(?! (?:later|this|today|tonight|tomorrow)))\b/i]
];
function weatherPeriod(text = '') {
    return PERIOD_RULES.find(([, rule]) => rule.test(text))?.[0] || 'today';
}

let host, savedConfig = () => null;
/** Settings → Connections: a saved Met Office connection (keyring) is used before the private file. */
function useSavedWeather(read) { savedConfig = typeof read === 'function' ? read : () => null; }
/**
 * Shared, cached service: repeated questions within the cache window cost no API calls. Served by
 * the same kit tool host as the Unmute bridge, so both voice modes return the same result.
 */
function localWeather(when, { file = WEATHER_CONFIG_FILE, cacheFile = WEATHER_CACHE_FILE } = {}) {
    host ??= createWeatherHost(new WeatherService({ loadConfig: async () => { const config = savedConfig(); return config ? { state: 'ok', config } : readConfigFile(file); }, cacheFile }));
    return host.call('get_weather_forecast', { when });
}
module.exports = { useSavedWeather, WEATHER_CONFIG_FILE, WEATHER_TOPIC: TOPIC, weatherTool, requiresWeather, fetchesWeather, weatherPeriod, localWeather, validWeatherArgs: validArgs };
