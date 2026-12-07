/**
 * Supply clock facts each turn; model training data cannot establish today's date.
 * The time is given to the minute, in 24-hour and spoken 12-hour form, with no seconds and no UTC
 * timestamp (a small model can read "17:13:05" as "five past five"), and she is told to say it exactly.
 */
function timeContext(now = new Date(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map(p => [p.type, p.value]));
    const hour = Number(parts.hour), minute = parts.minute;
    const clock = `${String(hour).padStart(2, '0')}:${minute}`;
    const spoken = `${hour % 12 || 12}:${minute} ${hour < 12 ? 'am' : 'pm'}`;
    const date = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(now);
    return `Current local date and time: ${date}, ${clock} (${spoken}). Timezone: ${timeZone}. When asked the time, say exactly this time to the minute, e.g. "It's ${spoken}."; never round it, never say "about", and never give a different time. Use this clock information for today, day-of-week and relative dates; do not infer the current date from training data or recalled memories.`;
}
module.exports = { timeContext };
