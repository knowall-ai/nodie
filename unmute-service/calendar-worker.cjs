/**
 * Calendar worker: parses and expands one ICS feed, run by the kit's runWorker in a fresh thread
 * with a hard kill at the deadline and a capped heap (some feed content makes ical.js loop
 * forever or grow without bound). Input and output are feed text and plain results only; never
 * the feed address.
 *   { op: 'expand', text, calendar: { name, shareDetails }, from, to, timeZone, deadlineAt }
 *     → { events, incomplete, skipped }
 *   { op: 'count', text } → { count, skipped }
 * A parser problem resolves { error: code } (a known CalendarError code), so the caller can tell
 * a bad feed from a killed worker.
 */
const { parseFeed, expand } = require('./calendar-expand.cjs');

module.exports = function calendarWorker(input) {
    try {
        const feed = parseFeed(input.text);
        if (input.op === 'count') return { count: feed.count, skipped: feed.skipped };
        return expand(feed, input.calendar, input.from, input.to, input.timeZone, { deadlineAt: input.deadlineAt });
    } catch (error) {
        return { error: typeof error?.code === 'string' && /^[a-z-]{1,40}$/.test(error.code) ? error.code : 'invalid-response' };
    }
};
