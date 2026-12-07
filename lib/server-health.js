/** Read-only server health summary from the host-written server-status.json; Nod.ie never runs host commands here. */
const path = require('node:path');
const { EVENTS_DIR, readStatusFile } = require('./status-file');
const SERVER_STATUS_FILE = path.join(EVENTS_DIR, 'server-status.json');
// Shared with unmute-service/server_context.py: keep the two patterns identical.
const TOPIC = /\b(server|black ?panther)\b.*\b(health\w*|ok(ay)?|alright|fine|status|doing|problems?|issues?|wrong|load|hot|temperatures?|uptime)\b|\b(health\w*|ok(ay)?|alright|fine|status|problems?|issues?|wrong)\b.*\b(server|black ?panther)\b|\b(disk ?space|disks?|storage|raid|hard drives?|drives? full|ram|memory usage|swap|cpu|gpu|graphics card|(cpu|gpu|server) temperatures?|uptime|load average|backups?|crowd ?sec|bans?|banned|reboot|(os|system|package|security|apt|server|pending) updates?)\b/i;
const FOLLOW_UP = /\b(how many|which|what about|any|how much|how full|how hot|free|space|disks?|raid|gpu|cpu|memory|backups?|bans?|updates?|load|status|temperatures?)\b/i;
function requiresServerHealth(text, history = []) {
    if (TOPIC.test(text)) return true;
    const previousUser = history.filter(m => m.role === 'user').at(-1)?.content || '';
    return TOPIC.test(previousUser) && FOLLOW_UP.test(text);
}
async function serverHealth({ file = SERVER_STATUS_FILE, now } = {}) {
    const data = await readStatusFile(file, { maxAgeMs: 90000, now });
    if (!data || data.state !== 'checked') return { state: 'unavailable', reason: 'No fresh server health status is available.' };
    // Stay small for the 8k context: keep the problems and headline numbers, trim long lists first.
    if (JSON.stringify(data).length > 6000) {
        if (Array.isArray(data.disks)) data.disks = data.disks.slice(0, 6);
        if (Array.isArray(data.failedUnits?.names)) data.failedUnits.names = data.failedUnits.names.slice(0, 5);
        data.trimmed = true;
    }
    return data;
}
const serverTool = { type: 'function', function: { name: 'get_server_health', description: 'Look up this server\'s health: a problems list, disk use, RAID, memory, load, uptime, CPU/GPU temperature, failed services, last off-host backup, CrowdSec ban counts and pending OS updates. Read-only; cannot change, restart or update anything. Unavailable data must not be guessed.', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } } };
module.exports = { SERVER_STATUS_FILE, serverHealth, serverTool, requiresServerHealth };
