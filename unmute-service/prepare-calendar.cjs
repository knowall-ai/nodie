/** Private MCP server entry for the calendar skill, from its connection manifest (connections/calendar.cjs). */
const { loadConfig } = require('./calendar-core.cjs');
const { allowRemoteConnections, staticRefusal } = require('./kit/hosts.cjs');

/**
 * Returns {} when CALENDAR_CONFIG_PATH is unset, so the skill is strictly opt-in.
 * A loopback feed is rewritten to the Docker host gateway (compose.calendar.yml adds
 * host.docker.internal:host-gateway); override with CALENDAR_DOCKER_HOST, e.g. a container name.
 * A public IP address is refused here unless that calendar has allowRemote: true or the owner
 * allowed remote connections (NODIE_ALLOW_REMOTE_CONNECTIONS=1); a name is checked by the bridge
 * on every request. The feed addresses are secrets: they go only into the private generated file.
 */
function calendarMcpServers(getConfig) {
    const file = getConfig('CALENDAR_CONFIG_PATH');
    if (!file) return {};
    let config;
    try { config = loadConfig(file, { defaultZone: getConfig('NODIE_TIMEZONE') }); }
    catch (error) { throw new Error(`Calendar settings at CALENDAR_CONFIG_PATH could not be used (${error.code || 'unreadable'}; need a chmod-600 JSON file with calendars: [{name, url}]); fix or unset it. mcp.json was not changed.`); }
    const allowRemote = allowRemoteConnections(getConfig);
    const calendars = config.calendars.map(calendar => {
        if (!allowRemote && !calendar.allowRemote && staticRefusal(calendar.url)) throw new Error(`The address of calendar "${calendar.id}" is not on the local network (set allowRemote: true on it, or NODIE_ALLOW_REMOTE_CONNECTIONS=1). mcp.json was not changed.`);
        const url = new URL(calendar.url);
        if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) url.hostname = getConfig('CALENDAR_DOCKER_HOST', 'host.docker.internal');
        return { ...calendar, url: url.toString() };
    });
    const env = { CALENDAR_CONFIG: JSON.stringify({ timeZone: config.timeZone, calendars }), ...(allowRemote ? { NODIE_ALLOW_REMOTE_AI: '1' } : {}) };
    return { calendar: { command: 'node', args: ['/app/nodie/calendar-mcp.cjs'], env } };
}
module.exports = { calendarMcpServers };
