/** Private MCP server entry for the calendar skill, merged into generated/mcp.json by prepare-memory.cjs. */
const { loadConfig } = require('./calendar-core.cjs');

/**
 * Returns {} when CALENDAR_CONFIG_PATH is unset, so the skill is strictly opt-in.
 * A loopback feed is rewritten to the Docker host gateway (compose.calendar.yml adds
 * host.docker.internal:host-gateway); override with CALENDAR_DOCKER_HOST, e.g. a container name.
 * The feed addresses are secrets: they go only into the private generated file (mode 600).
 */
function calendarMcpServers(getConfig) {
    const file = getConfig('CALENDAR_CONFIG_PATH');
    if (!file) return {};
    let config;
    try { config = loadConfig(file, { defaultZone: getConfig('NODIE_TIMEZONE') }); }
    catch (error) { throw new Error(`Calendar settings at CALENDAR_CONFIG_PATH could not be used (${error.code || 'unreadable'}; need a chmod-600 JSON file with calendars: [{name, url}]); fix or unset it. mcp.json was not changed.`); }
    const calendars = config.calendars.map(calendar => {
        if (!calendar.url) return calendar;
        const url = new URL(calendar.url);
        if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) url.hostname = getConfig('CALENDAR_DOCKER_HOST', 'host.docker.internal');
        return { ...calendar, url: url.toString() };
    });
    const env = { CALENDAR_CONFIG: JSON.stringify({ timeZone: config.timeZone, calendars }) };
    // Only the global opt-in is passed through; per-calendar allowRemote travels inside CALENDAR_CONFIG.
    if (['1', 'true', 'yes'].includes(String(getConfig('NODIE_ALLOW_REMOTE_AI') || '').toLowerCase())) env.NODIE_ALLOW_REMOTE_AI = '1';
    return { calendar: { command: 'node', args: ['/app/nodie/calendar-mcp.cjs'], env } };
}
module.exports = { calendarMcpServers };
