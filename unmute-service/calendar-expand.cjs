/**
 * ICS parsing and recurrence expansion for the calendar skill. This module runs inside a kit
 * worker (calendar-worker.cjs via kit runWorker): some feed content makes ical.js loop forever
 * (for example RRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30), so the worker is killed at a hard
 * deadline, with a capped heap. expand() also has its own wall-clock deadline and step budgets and reports
 * `incomplete` instead of silently returning fewer events.
 *
 * The time helpers (Intl only, no ical.js) are shared with the main thread for formatting.
 */
const crypto = require('node:crypto');
// Loaded on first parse, so settings validation and formatting never load the parser.
let icalModule;
const ICAL = new Proxy({}, { get: (_, key) => (icalModule ??= require('ical.js'))[key] });

const DAY_MS = 86400000;
const MAX_VEVENTS = 10000;
const MAX_STEPS_PER_EVENT = 50000; // recurrence iterations for one series
const MAX_STEPS_TOTAL = 500000;
const EXPAND_DEADLINE_MS = 2000;

class CalendarError extends Error { constructor(code) { super(code); this.code = code; } }

// ---------- text ----------

// The kit's cleaner (NFKC; controls, markup and backticks to spaces; format, default-ignorable,
// private-use and surrogate code points removed; capped), after ICS's literal \n escapes.
// The kit sits next to this file in the repo and at /app/nodie/kit in the container.
const { cleanText } = require('./kit/untrusted.cjs');
function clean(value, max) {
    if (value == null || typeof value === 'object') return undefined;
    return cleanText(String(value).replace(/\\[nN]/g, ' '), { max }) || undefined;
}

// ---------- time zones ----------

const zoneCache = new Map();
function validZone(name) {
    if (typeof name !== 'string' || !name || name.length > 64) return false;
    if (!zoneCache.has(name)) {
        let ok = true;
        try { new Intl.DateTimeFormat('en-GB', { timeZone: name }); } catch { ok = false; }
        zoneCache.set(name, ok);
    }
    return zoneCache.get(name);
}
const formatters = new Map();
function partsFormatter(timeZone) {
    if (!formatters.has(timeZone)) formatters.set(timeZone, new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23', weekday: 'long' }));
    return formatters.get(timeZone);
}
/** Local wall-clock parts of an instant. */
function localParts(ms, timeZone) {
    const p = Object.fromEntries(partsFormatter(timeZone).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return { year: +p.year, month: +p.month, day: +p.day, hour: +p.hour, minute: +p.minute, second: +p.second, weekday: p.weekday };
}
function offsetMs(ms, timeZone) {
    const p = localParts(ms, timeZone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}
/**
 * Wall-clock time in an IANA zone to an instant. A time that does not exist (the hour skipped when
 * the clocks go forward) moves forward by the gap (02:30 → 03:30); a time that happens twice (the
 * clocks go back) is the first of the two. The offsets either side of the day decide, so the
 * answer does not depend on which side of the change a first guess lands.
 */
function wallToEpoch({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone) {
    const wall = Date.UTC(year, month - 1, day, hour, minute, second);
    const before = offsetMs(wall - DAY_MS, timeZone), after = offsetMs(wall + DAY_MS, timeZone);
    if (before === after) return wall - before;
    const early = wall - before, late = wall - after; // the instant under each offset
    const earlyOk = offsetMs(early, timeZone) === before, lateOk = offsetMs(late, timeZone) === after;
    if (earlyOk && lateOk) return Math.min(early, late); // twice: the first
    if (earlyOk) return early;
    if (lateOk) return late;
    return early; // skipped: read with the offset before the change, i.e. moved forward by the gap
}
const dateKey = ({ year, month, day }) => `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
const addDays = (key, n) => new Date(Date.parse(key + 'T12:00:00Z') + n * DAY_MS).toISOString().slice(0, 10);
const keyParts = key => { const [year, month, day] = key.split('-').map(Number); return { year, month, day }; };
/** Local midnight at the start of a YYYY-MM-DD day. */
const midnight = (key, timeZone) => wallToEpoch(keyParts(key), timeZone);
const localKey = (ms, timeZone) => dateKey(localParts(ms, timeZone));

/** A feed's TZID as an IANA name: plain, or the tail of a prefixed one (/mozilla.org/.../Europe/London). */
function ianaFor(tzid) {
    if (!tzid) return null;
    if (validZone(tzid)) return tzid;
    const tail = String(tzid).match(/([A-Za-z]+\/[A-Za-z0-9_+\-]+(?:\/[A-Za-z0-9_+\-]+)?)$/)?.[1];
    return tail && validZone(tail) ? tail : null;
}

// ---------- parsing ----------

const textOf = (component, name) => { try { const v = component.getFirstPropertyValue(name); return typeof v === 'string' ? v : undefined; } catch { return undefined; } };
const tzidOf = (component, name) => { try { return component.getFirstProperty(name)?.getParameter('tzid') || null; } catch { return null; } };

/**
 * ical.js parses strictly: one malformed value fails the whole document. Then each VEVENT is
 * parsed on its own and a bad one is skipped and counted, as long as the calendar around them
 * (including its time zones) parses.
 */
function parseTolerant(text) {
    try { return { root: new ICAL.Component(ICAL.parse(text)), skipped: 0 }; } catch { /* per event below */ }
    if (!/^END:VCALENDAR\s*$/im.test(text)) throw new CalendarError('invalid-response');
    const shell = [], blocks = [];
    let current = null, skipped = 0;
    for (const line of text.split(/\r?\n/)) {
        if (/^BEGIN:VEVENT\s*$/i.test(line)) { if (current) skipped++; current = [line]; continue; }
        if (current) {
            current.push(line);
            if (/^END:VEVENT\s*$/i.test(line)) { blocks.push(current.join('\r\n')); current = null; }
            else if (current.length > 2000) { skipped++; current = null; }
        } else shell.push(line);
    }
    if (current) skipped++;
    if (blocks.length > MAX_VEVENTS) throw new CalendarError('oversized');
    let root;
    try { root = new ICAL.Component(ICAL.parse(shell.join('\r\n'))); } catch { throw new CalendarError('invalid-response'); }
    let parsed = 0;
    for (const block of blocks) {
        try {
            const vevent = new ICAL.Component(ICAL.parse('BEGIN:VCALENDAR\r\n' + block + '\r\nEND:VCALENDAR')).getFirstSubcomponent('vevent');
            if (vevent) { root.addSubcomponent(vevent); parsed++; } else skipped++;
        } catch { skipped++; }
    }
    if (!parsed && skipped) throw new CalendarError('invalid-response');
    return { root, skipped };
}

/** Parse ICS text once into an indexed feed: series, their moved occurrences by UID, time zones. */
/**
 * ical.js looks up every TZID while decoding a time, and a TZID with no VTIMEZONE in the feed (common
 * outside the big providers) is never cached: each lookup rescans every component, which is
 * quadratic in the feed's size. Seed its per-feed zone cache once with every TZID the feed uses:
 * the parsed zone when the feed has it, otherwise null, which is exactly what a miss returns (the
 * resolver then uses the IANA name or the configured zone). _timezoneCache is ical.js 2.2's own
 * per-calendar map; if a later version drops it, this does nothing and only speed is lost.
 */
const MAX_SEEDED_ZONES = 1000;
function seedZones(root, zones) {
    const cache = root._timezoneCache;
    if (!(cache instanceof Map)) return;
    const walk = jcal => {
        for (const prop of jcal[1] || []) {
            const id = prop?.[1]?.tzid;
            if (typeof id === 'string' && !cache.has(id) && cache.size < MAX_SEEDED_ZONES) cache.set(id, zones.get(id) || null);
        }
        for (const sub of jcal[2] || []) if (Array.isArray(sub) && sub[0] !== 'vtimezone') walk(sub);
    };
    try { walk(root.jCal); } catch { /* speed only */ }
}

function parseFeed(text) {
    if (typeof text !== 'string' || !/^\s*BEGIN:VCALENDAR/i.test(text)) throw new CalendarError('invalid-response');
    const { root, skipped } = parseTolerant(text);
    if (root.name !== 'vcalendar') throw new CalendarError('invalid-response');
    const zones = new Map();
    for (const vtz of root.getAllSubcomponents('vtimezone')) {
        try { const tz = new ICAL.Timezone(vtz); if (tz.tzid) zones.set(tz.tzid, tz); } catch { /* a broken zone falls back to the configured one */ }
    }
    seedZones(root, zones);
    const vevents = root.getAllSubcomponents('vevent');
    if (vevents.length > MAX_VEVENTS) throw new CalendarError('oversized');
    const masters = [], exceptions = [], exceptionsByUid = new Map();
    for (const vevent of vevents) {
        if (vevent.hasProperty('recurrence-id')) {
            exceptions.push(vevent);
            const uid = textOf(vevent, 'uid');
            if (uid) { if (!exceptionsByUid.has(uid)) exceptionsByUid.set(uid, []); exceptionsByUid.get(uid).push(vevent); }
        } else masters.push(vevent); // every series, even two that share a UID
    }
    const tzName = clean(textOf(root, 'x-wr-timezone'), 64);
    return { masters, exceptions, exceptionsByUid, zones, feedZone: ianaFor(tzName), skipped, count: vevents.length, perSeries: new WeakMap() };
}

function makeResolver(feed, defaultZone) {
    const fallback = feed.feedZone || defaultZone;
    /** ICAL.Time + its TZID parameter → epoch ms. */
    return (time, tzid) => {
        if (time.zone === ICAL.Timezone.utcTimezone) return time.toUnixTime() * 1000;
        const fields = { year: time.year, month: time.month, day: time.day, hour: time.hour, minute: time.minute, second: time.second };
        const iana = ianaFor(tzid);
        if (iana) return wallToEpoch(fields, iana);
        const embedded = tzid && feed.zones.get(tzid);
        if (embedded) {
            try { return new ICAL.Time({ ...fields, isDate: false }, embedded).toUnixTime() * 1000; } catch { /* fall through */ }
        }
        return wallToEpoch(fields, fallback);
    };
}

/** Rough length of one occurrence from DURATION or DTEND − DTSTART (wall clock), for margins. */
function roughDurationMs(vevent) {
    try {
        const duration = vevent.getFirstPropertyValue('duration');
        if (duration) return Math.max(0, duration.toSeconds() * 1000);
        const start = vevent.getFirstPropertyValue('dtstart'), end = vevent.getFirstPropertyValue('dtend');
        if (start && end) return Math.max(0, Date.UTC(end.year, end.month - 1, end.day, end.hour, end.minute, end.second) - Date.UTC(start.year, start.month - 1, start.day, start.hour, start.minute, start.second));
    } catch { /* none */ }
    return 0;
}

/**
 * A copy of a long-running DAILY or WEEKLY series (no COUNT, single RRULE) whose DTSTART (and DTEND)
 * moves forward by whole recurrence periods to well before the window. Every later occurrence keeps
 * the same wall-clock time, so EXDATEs and moved occurrences still match; years of a daily series
 * then cost a few steps instead of thousands. ical.js always yields DTSTART itself first even when
 * the rule would not, so the margin also covers the event's length: that first occurrence ends
 * before the window. Anything else is returned unchanged.
 */
function fastForward(vevent, fromMs, durationMs) {
    try {
        const rules = vevent.getAllProperties('rrule');
        if (rules.length !== 1) return vevent;
        const rule = rules[0].getFirstValue();
        if (rule.count || !['DAILY', 'WEEKLY'].includes(rule.freq)) return vevent;
        const period = (rule.interval || 1) * (rule.freq === 'WEEKLY' ? 7 : 1);
        const start = vevent.getFirstPropertyValue('dtstart');
        if (!start) return vevent;
        const startWall = Date.UTC(start.year, start.month - 1, start.day);
        const periods = Math.floor((fromMs - 3 * DAY_MS - durationMs - startWall) / (period * DAY_MS)) - 1;
        if (periods < 2) return vevent;
        // toJSON() hands back the live jCal arrays: deep-copy so the cached feed is never changed.
        const copy = new ICAL.Component(JSON.parse(JSON.stringify(vevent.toJSON())));
        for (const name of ['dtstart', 'dtend']) {
            const prop = copy.getFirstProperty(name);
            if (!prop) continue;
            const value = prop.getFirstValue().clone();
            value.adjust(periods * period, 0, 0, 0);
            prop.setValue(value);
        }
        return copy;
    } catch { return vevent; }
}

/** A plain yearly rule on 29 February: RFC 5545 skips non-leap years (ical.js would use 1 March). */
function leapDayOnly(vevent) {
    try {
        const rule = vevent.getFirstPropertyValue('rrule'), start = vevent.getFirstPropertyValue('dtstart');
        return rule?.freq === 'YEARLY' && start?.month === 2 && start?.day === 29 && !Object.keys(rule.parts || {}).length;
    } catch { return false; }
}

// ---------- expansion ----------

/**
 * Occurrences overlapping [fromMs, toMs) in one feed, with cleaned fields.
 * Returns { events, incomplete, skipped }: incomplete when a budget or the deadline cut it short.
 */
function expand(feed, calendar, fromMs, toMs, timeZone, { deadlineAt = Date.now() + EXPAND_DEADLINE_MS } = {}) {
    const resolve = makeResolver(feed, timeZone);
    const late = () => Date.now() > deadlineAt;
    const events = [];
    let budget = MAX_STEPS_TOTAL, incomplete = false, skipped = feed.skipped;
    const push = (component, start, end, allDay) => {
        if (!(end > fromMs && start < toMs)) return;
        if (String(textOf(component, 'status') || '').toUpperCase() === 'CANCELLED') return;
        const klass = String(textOf(component, 'class') || '').toUpperCase();
        const hidden = klass === 'PRIVATE' || klass === 'CONFIDENTIAL';
        // key: the feed's UID and this occurrence, used only to merge one event shared into two calendars.
        const uid = textOf(component, 'uid');
        const event = { key: uid ? `${uid}|${start}` : crypto.randomUUID(), start, end, allDay, calendar: calendar.name, title: hidden ? 'Private appointment' : clean(textOf(component, 'summary'), 80) || 'Untitled event' };
        if (!hidden) {
            const location = clean(textOf(component, 'location'), 80);
            if (location) event.location = location;
            if (calendar.shareDetails) { const details = clean(textOf(component, 'description'), 200); if (details) event.details = details; }
        }
        events.push(event);
    };
    const span = (component, startTime, endTime) => {
        if (startTime.isDate) {
            const startKey = dateKey(startTime);
            let endKey = endTime?.isDate ? dateKey(endTime) : addDays(startKey, 1);
            if (endKey <= startKey) endKey = addDays(startKey, 1);
            return [midnight(startKey, timeZone), midnight(endKey, timeZone), true];
        }
        const start = resolve(startTime, tzidOf(component, 'dtstart'));
        let end = endTime ? resolve(endTime, tzidOf(component, 'dtend') || tzidOf(component, 'dtstart')) : start;
        if (!(end >= start)) end = start;
        return [start, end, false];
    };
    const original = (time, vevent) => time.isDate ? Date.UTC(time.year, time.month - 1, time.day) : resolve(time, tzidOf(vevent, 'dtstart'));
    /** Per series, once per feed and zone: EXDATE instants and the instants its moved occurrences replace. */
    const instantsFor = (vevent, related) => {
        const cached = feed.perSeries.get(vevent);
        if (cached && cached.timeZone === timeZone) return cached;
        const excluded = new Set(), moved = new Set();
        for (const prop of vevent.getAllProperties('exdate')) {
            for (const value of prop.getValues()) {
                try { if (value && !value.isDate) excluded.add(resolve(value, prop.getParameter('tzid'))); } catch { /* ignore */ }
            }
        }
        for (const ex of related) {
            try { const rid = ex.getFirstProperty('recurrence-id'); const value = rid.getFirstValue(); moved.add(value.isDate ? Date.UTC(value.year, value.month - 1, value.day) : resolve(value, rid.getParameter('tzid'))); } catch { /* ignore */ }
        }
        const entry = { timeZone, excluded, moved };
        feed.perSeries.set(vevent, entry);
        return entry;
    };

    const expandSeries = vevent => {
        const uid = textOf(vevent, 'uid');
        const related = (uid && feed.exceptionsByUid.get(uid)) || [];
        const durationMs = roughDurationMs(vevent);
        let event;
        // exceptions given up front: ical.js then skips its scan of every sibling VEVENT (quadratic).
        try { event = new ICAL.Event(fastForward(vevent, fromMs, durationMs), { strictExceptions: true, exceptions: related }); } catch { skipped++; return; }
        if (!event.startDate) { skipped++; return; }
        if (!event.isRecurring()) {
            try { push(vevent, ...span(vevent, event.startDate, event.endDate)); } catch { skipped++; }
            return;
        }
        const { excluded, moved } = instantsFor(vevent, related);
        const exceptionKeys = new Set(Object.keys(event.exceptions || {}));
        const leapOnly = leapDayOnly(vevent);
        // RDATE without RRULE: ical.js yields only the RDATEs, but DTSTART is an occurrence too (RFC 5545).
        if (!vevent.hasProperty('rrule')) {
            try {
                const first = event.startDate;
                if (!exceptionKeys.has(first.toString()) && !moved.has(original(first, vevent))) {
                    const [start, end, allDay] = span(vevent, first, event.endDate);
                    if (allDay || !excluded.has(start)) push(vevent, start, end, allDay);
                }
            } catch { skipped++; }
        }
        let iterator;
        try { iterator = event.iterator(); } catch { skipped++; return; }
        let finished = false;
        for (let steps = 0; steps < MAX_STEPS_PER_EVENT && budget > 0; steps++, budget--) {
            if ((steps & 63) === 0 && late()) break;
            let next;
            try { next = iterator.next(); } catch { skipped++; finished = true; break; }
            if (!next) { finished = true; break; }
            // RDATE;VALUE=PERIOD: its own start and end (a Period, not a time).
            if (next instanceof ICAL.Period) {
                try {
                    const [start, end, allDay] = span(vevent, next.start, next.getEnd());
                    if (!moved.has(start) && (allDay || !excluded.has(start))) push(vevent, start, end, allDay);
                } catch { skipped++; }
                continue;
            }
            // A moved or cancelled occurrence is evaluated below at its actual time, wherever it moved to.
            if (exceptionKeys.has(next.toString())) continue;
            if (leapOnly && !(next.month === 2 && next.day === 29)) continue;
            // Cheap skip for occurrences well before the window (wall-clock ± 2 days covers any zone).
            if (Date.UTC(next.year, next.month - 1, next.day, next.hour, next.minute, next.second) + durationMs + 2 * DAY_MS < fromMs) continue;
            let at;
            try { at = original(next, vevent); } catch { continue; }
            if (moved.has(at)) continue; // its RECURRENCE-ID was written in another form (e.g. UTC)
            let details;
            try { details = event.getOccurrenceDetails(next); } catch { continue; }
            const component = details.item.component;
            let start, end, allDay;
            try { [start, end, allDay] = span(component, details.startDate, details.endDate); } catch { continue; }
            // The series is in order of its original times; a day's margin covers moved occurrences.
            if (at > toMs + 2 * DAY_MS && start >= toMs) { finished = true; break; }
            if (component === event.component && !allDay && excluded.has(start)) continue;
            push(component, start, end, allDay);
        }
        if (!finished) incomplete = true;
    };
    for (const vevent of feed.masters) {
        if (budget <= 0 || late()) { incomplete = true; break; }
        // ical.js decodes values lazily, so a malformed one can throw anywhere here: skip that series.
        try { expandSeries(vevent); } catch { skipped++; }
    }
    // Moved occurrences (and any whose series is missing) at their actual times; the series loop
    // above skips their original slots, so a move from weeks away still lands on the right day.
    for (const ex of feed.exceptions) {
        if (late()) { incomplete = true; break; }
        try { const e = new ICAL.Event(ex, { exceptions: [] }); if (e.startDate) push(ex, ...span(ex, e.startDate, e.endDate)); } catch { skipped++; }
    }
    return { events, incomplete, skipped };
}

module.exports = { CalendarError, DAY_MS, MAX_VEVENTS, clean, validZone, localParts, wallToEpoch, dateKey, addDays, midnight, localKey, ianaFor, parseFeed, expand };
