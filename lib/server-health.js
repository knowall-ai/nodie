/** Read-only server health summary from the host-written server-status.json; Nod.ie never runs host commands here. */
const path = require('node:path');
const { EVENTS_DIR, readStatusFile } = require('./status-file');
const SERVER_STATUS_FILE = path.join(EVENTS_DIR, 'server-status.json');
// Shared with unmute-service/server_context.py: keep the two patterns identical.
// Bare words like swap, raid, storage or backup only count next to a server word (server, Black Panther, NAS, disks, drives, RAID), so everyday speech doesn't trigger it; containers are the Docker skill's.
const TOPIC = /\bhow(?:'s| is| are)(?: the)? (?:server|black ?panther|nas|disks?|hard ?drives?|raid)(?: (?:doing|going|looking|holding up))?(?: (?:today|now|right now|at the moment|lately))?[?.! ]*$|\bis (?:the )?(?:server|black ?panther|nas) (?:ok(?:ay)?|fine|alright|healthy|up|running hot)\b|\bis everything (?:ok(?:ay)?|alright|all right|fine|good|healthy) (?:with|on) (?:the )?(?:server|black ?panther|nas)\b|\b(?:crowd ?sec|disk ?space|cpu|gpu|graphics card|uptime|load average|(?:os|system|package|security|apt|pending|server) updates?|(?:last|latest|nightly|night's|off-?host|server) backups?|backups? (?:run|ran|work\w*|fail\w*|succeed\w*|finish\w*|complete\w*)|need(?:s|ed)? (?:a |to )?reboot|reboot (?:is )?(?:required|needed))\b|\b(?:server|black ?panther|nas|disks?|hard ?drives?|raid)\b.*\b(?:health\w*|ok(?:ay)?|alright|status|problems?|issues?|wrong|load|hot|temperatures?|swap|bans?|banned|storage|reboot\w*|backups?|ram|memory|space|full|degraded)\b|\b(?:health\w*|status|problems?|issues?|wrong|swap|bans?|banned|storage|reboot\w*|backups?|ram|memory|space|full|degraded)\b.*\b(?:server|black ?panther|nas|disks?|hard ?drives?|raid)\b/i;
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
    // Still too big (an unexpected field): keep only the verdict.
    if (JSON.stringify(data).length > 8000) return { checkedAt: data.checkedAt, state: 'checked', problems: Array.isArray(data.problems) ? data.problems.slice(0, 10).map(p => String(p).slice(0, 200)) : [], allOk: data.allOk === true, trimmed: true, detailsOmitted: true };
    return data;
}
const serverTool = { type: 'function', function: { name: 'get_server_health', description: 'Look up this server\'s health: a problems list, disk use, RAID, memory, load, uptime, CPU/GPU temperature, failed services, last off-host backup, CrowdSec ban counts and pending OS updates. Read-only; cannot change, restart or update anything. Unavailable data must not be guessed.', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } } };
module.exports = { SERVER_STATUS_FILE, serverHealth, serverTool, requiresServerHealth };
