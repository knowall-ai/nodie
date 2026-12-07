/**
 * Conformance fixture: the read-only calendar (an ICS feed). The feed address is the secret: it
 * carries the private token in its path, as Google's and Outlook's secret iCal links do.
 * Daily all-day events starting in 2020 are on "today" whenever the suite runs.
 */
const fs = require('node:fs');
const path = require('node:path');

const feedUrl = (base, secret) => `${base}/calendar/${secret}/basic.ics`;
const ics = events => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Conformance//EN', ...events, 'END:VCALENDAR'].join('\r\n') + '\r\n';
const daily = (i, title, place) => ['BEGIN:VEVENT', `UID:conformance-${i}`, 'DTSTAMP:20200101T000000Z', 'DTSTART;VALUE=DATE:20200101', 'DTEND;VALUE=DATE:20200102', 'RRULE:FREQ=DAILY', `SUMMARY:${title}`, `LOCATION:${place}`, `DESCRIPTION:${title}`, 'END:VEVENT'].join('\r\n');

module.exports = {
    id: 'calendar',
    bridge: 'unmute-service/calendar-mcp.cjs',
    network: 'lan',
    scrub: ['CALENDAR_'],
    maxChars: 2400,
    env: ({ base, secret }) => ({ CALENDAR_CONFIG: JSON.stringify({ calendars: [{ name: 'Family', url: feedUrl(base, secret), shareDetails: true }] }) }),
    // ICS text (a string body); in hostile mode every title, place and description is the hostile string.
    respond: (req, { hostile, HOSTILE }) => ics(Array.from({ length: hostile ? 8 : 1 }, (_, i) => daily(i, hostile ? HOSTILE : 'Bin day', hostile ? HOSTILE : 'Kerbside'))),
    reads: [['calendar_events', { when: 'today' }]],
    ok: result => result?.status === 'ok' && result.events?.length > 0,
    /** The in-process path local voice uses (lib/calendar.js with a private calendar.json). */
    local: ({ base, secret, dir }) => {
        const file = path.join(dir, 'calendar.json');
        fs.writeFileSync(file, JSON.stringify({ calendars: [{ name: 'Family', url: feedUrl(base, secret), shareDetails: true }] }), { mode: 0o600 });
        const skill = require('../../../lib/calendar').createCalendarSkill({ config: key => ({ CALENDAR_CONFIG_PATH: file })[key] });
        return (name, args) => skill.call(name, args);
    }
};
