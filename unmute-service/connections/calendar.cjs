/**
 * Read-only family calendar from iCal (ICS) feeds. Set up from its private file
 * (CALENDAR_CONFIG_PATH, several calendars in one file); no Settings form yet, since Settings cannot
 * show a list of calendars (an `objects` field). See docs/CALENDAR.adoc.
 */
const { defineConnection } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'calendar', order: 45, name: 'Calendar', description: 'Read-only family calendar: what is on today and tomorrow.', doc: 'docs/CALENDAR.adoc',
    fields: [
        { key: 'timeZone', kind: 'text', label: 'Time zone', placeholder: 'Europe/London', help: 'Blank: NODIE_TIMEZONE, else Europe/London.' },
        { key: 'morningSummary', kind: 'time', label: 'Morning summary', help: 'HH:MM to hear today\'s events once each morning; leave out to turn it off.' },
        { key: 'calendars', kind: 'objects', label: 'Calendars', max: 8, required: true, fields: [
            { key: 'name', kind: 'text', label: 'Name', placeholder: 'Family' },
            { key: 'url', kind: 'url', query: true, label: 'Private iCal (ICS) address', help: 'Treat it like a password: anyone with it can read the calendar.', required: true },
            { key: 'shareDetails', kind: 'boolean', label: 'Read event details aloud', default: false },
            { key: 'allowRemote', kind: 'boolean', label: 'Allow this internet calendar (Google, Outlook, iCloud)', default: false }
        ] }
    ],
    status: { probe: 'tool', localFile: ctx => ctx.getConfig('CALENDAR_CONFIG_PATH'), validate: data => require('../calendar-core.cjs').validConfig(data) },
    bridge: {
        server: 'calendar', entry: 'calendar-mcp.cjs', compose: 'compose.calendar.yml',
        tools: () => require('../calendar-core.cjs').DEFINITIONS.map(tool => tool.name),
        prepare: getConfig => require('../prepare-calendar.cjs').calendarMcpServers(getConfig).calendar || null
    },
    local: {
        option: 'calendar',
        create: ctx => require('../../lib/calendar').createCalendarSkill({ config: ctx.config, logger: ctx.logger, allowRemote: ctx.allowRemote }),
        topic: (text, history) => require('../../lib/calendar').requiresCalendar(text, history)
    }
});
