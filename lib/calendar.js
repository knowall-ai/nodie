/** Read-only calendar tools for local voice mode (Ollama function format) and the optional morning summary. Opt-in via CALENDAR_CONFIG_PATH. */
const { createCalendar, createCalendarHost, loadConfig, morningLine } = require('../unmute-service/calendar-core.cjs');
const kit = require('../unmute-service/kit/index.cjs');

/**
 * Returns null unless CALENDAR_CONFIG_PATH is configured, so existing tool lists stay unchanged.
 * The same kit tool host as the Unmute bridge (calendar-mcp.cjs), so the two voice modes cannot drift.
 * urlFor(calendarId): optional keyring lookup for a feed address left out of the file.
 * allowRemote(): the owner's remote switch (the connection context's allowRemote; defaults to the
 * NODIE_ALLOW_REMOTE_CONNECTIONS / NODIE_ALLOW_REMOTE_AI setting).
 * fetchImpl and lookup are unit-test seams (forwarded by kit.transportFor; ignored in production).
 */
function createCalendarSkill({ config, fetchImpl, lookup, logger, urlFor, now, allowRemote } = {}) {
    const file = config?.('CALENDAR_CONFIG_PATH');
    if (!file) return null;
    // Re-read the small private file each call so changes apply without a restart.
    const settings = () => loadConfig(file, { urlFor, defaultZone: config('NODIE_TIMEZONE') });
    const client = createCalendar({ config: settings, fetchImpl, lookup, allowRemote: allowRemote || (() => kit.allowRemoteConnections(config)), ...(now ? { now } : {}) });
    const host = createCalendarHost(client);
    // Debug trail of codes and counts only: no titles, names or addresses.
    const log = kit.createLogger({ write: (level, event, fields) => logger?.write(level, event, fields), scope: 'calendar' });
    return {
        tools: host.localTools,
        handles: host.handles,
        async call(name, args, options = {}) {
            const result = await host.call(name, args, { signal: options.signal });
            log('tool', { tool: name, status: result.status, count: Array.isArray(result.events) ? result.events.length : 0, ...(result.problems?.length ? { code: result.problems[0].code, total: result.problems.length } : {}) });
            return result;
        },
        today: client.today,
        probe: client.probe,
        settings,
        log
    };
}

// Offer the calendar tools only on calendar turns (or a short follow-up to one) to keep the small model's context small.
// Generous: false positives only offer the tools; false negatives mean the calendar cannot be checked.
const TOPIC = /\b(calendar|diary|schedule|agenda|appointments?|appt|dentist|doctors?|gp|vet|hairdresser|haircut|check-?up|clinic|hospital|meetings?|parents'? evening|party|birthday|anniversary|wedding|match|practice|training|lessons?|club|rehearsal|recital|booked|booking|reservation|plans|planned|busy|free (?:on|this|tomorrow|today|tonight|at)|what(?:'s| is) on (?:today|tomorrow|tonight|this|next|on|at|for|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|(?:anything|something) on (?:today|tomorrow|tonight|this|next|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|what (?:are|have) we (?:got|doing|on)|(?:are|have) we got anything|what(?:'s| is) happening|when(?:'s| is| are) (?:the |our |my |\w+'s )?(?!it\b|the weather\b)\w+|what time is (?:the |our |my |\w+'s )?(?!it\b)\w+|school (?:run|trip|play|holidays?|pick-?up|drop-?off))\b/i;
const FOLLOW_UP = /\b(what about|how about|and (?:on )?(?:tomorrow|today|tonight|the weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next week)|where is it|where's that|what time|anything else|which day|how long)\b/i;
const FOLLOW_UP_MS = 2 * 60 * 1000;
function requiresCalendar(text, history = [], now = Date.now()) {
    if (TOPIC.test(text)) return true;
    if (!FOLLOW_UP.test(text) || text.length >= 100) return false;
    const users = history.filter(m => m.role === 'user' && typeof m.content === 'string').slice(-3).reverse();
    for (const turn of users) {
        if (turn.at && now - Date.parse(turn.at) > FOLLOW_UP_MS) return false;
        if (TOPIC.test(turn.content)) return true;
        if (turn.content.length >= 100) return false;
    }
    return false;
}

/**
 * Optional morning summary (off unless calendar.json sets "morningSummary": "HH:MM").
 * Once per local day, at or after that time (up to two hours late, e.g. after a restart), it
 * offers one short line of today's titles and times through the announcements queue, which
 * already waits for Nod.ie to be on screen and respects the Announcements setting.
 */
const RETRY_MS = 5 * 60000;
class MorningSummary {
    constructor({ skill, offer, logger, now = Date.now, intervalMs = 60000 }) {
        Object.assign(this, { skill, offer, logger, now, intervalMs });
        this.lastDay = null; this.running = false; this.retryAt = 0;
    }
    start() { if (!this.timer && this.skill) { this.timer = setInterval(() => void this.tick(), this.intervalMs); this.timer.unref?.(); } return this; }
    stop() { clearInterval(this.timer); this.timer = null; }
    async tick() {
        if (this.running) return false;
        let settings;
        try { settings = this.skill.settings(); } catch { return false; }
        if (!settings.morningSummary) return false;
        const t = this.now();
        const local = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: settings.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(t)).map(p => [p.type, p.value]));
        const day = `${local.year}-${local.month}-${local.day}`;
        const [h, m] = settings.morningSummary.split(':').map(Number);
        const late = (Number(local.hour) * 60 + Number(local.minute)) - (h * 60 + m);
        if (this.lastDay === day || late < 0 || late > 120 || t < this.retryAt) return false;
        this.running = true;
        // Done for the day only once the line is accepted; a brief feed outage, a rate limit or a
        // busy queue is retried every five minutes within the two-hour window.
        const retry = code => { this.retryAt = t + RETRY_MS; this.skill.log?.('morning', { code }); return false; };
        try {
            const today = await this.skill.today();
            if (!today.ok) return retry('unavailable');
            if (today.incomplete && !today.events.length) return retry('incomplete');
            if (!this.offer(morningLine(today))) return retry('not-offered');
            this.lastDay = day;
            this.skill.log?.('morning', { code: 'offered', count: today.events.length });
            return true;
        } catch { return retry('failed'); }
        finally { this.running = false; }
    }
}

module.exports = { createCalendarSkill, requiresCalendar, MorningSummary };
