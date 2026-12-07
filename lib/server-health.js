/** Read-only server health summary from the host-written server-status.json; Nod.ie never runs host commands here. */
const path = require('node:path');
const { EVENTS_DIR, readStatusFile } = require('./status-file');
const SERVER_STATUS_FILE = path.join(EVENTS_DIR, 'server-status.json');
// Shared with unmute-service/server_context.py: keep the two patterns identical.
// Bare words like swap, raid, storage or backup only count next to a server word (server, Black Panther, the NAS, disks, the drives, RAID); bare reboot/backup questions must end the sentence, so everyday speech doesn't trigger it; containers are the Docker skill's.
const TOPIC = /\bhow(?:'s| is| are) (?:the (?:server|nas|disks?|hard ?drives?|drives|raid)|server|black ?panther|raid)(?: (?:doing|going|looking|holding up))?(?: (?:today|now|right now|at the moment|lately|this morning|this evening|tonight))?[?.! ]*$|\bis (?:the (?:server|nas)|server|black ?panther) (?:ok(?:ay)?|fine|alright|healthy|up|down|running|overheating|running hot)\b|\bis everything (?:ok(?:ay)?|alright|all right|fine|good|healthy) (?:with|on) (?:the (?:server|nas)|the server|server|black ?panther)\b|\b(?:crowd ?sec|disk ?space|cpu|gpu|graphics card|uptime|load average|(?:os|system|package|security|apt|pending|server) updates?|(?:last|latest|nightly|off-?host|server) backups?)\b|\b(?:do|does) (?:we|it|you|the server|black ?panther) need (?:a |to )?(?:reboot|restart)(?: (?:the )?(?:server|black ?panther))?(?: (?:today|tonight|now|soon))?[?.! ]*$|\b(?:is|are) (?:a )?(?:reboot|restart)s? (?:required|needed|pending)(?: (?:today|tonight|now|soon))?[?.! ]*$|\b(?:did|has|have|is|are|was|were) (?:the |last night's |tonight's |the nightly |the server )?backups? (?:run|ran|work(?:ed|ing)?|fail(?:ed)?|succeed(?:ed)?|finish(?:ed)?|complete(?:d)?|done|successful|ok(?:ay)?)(?: (?:last night|tonight|today))?[?.! ]*$|\b(?:server|black ?panther|the nas|disks?|hard ?drives?|the drives?|raid)\b.*\b(?:health\w*|ok(?:ay)?|alright|status|problems?|issues?|wrong|load|hot|temperatures?|swap|bans?|banned|storage|reboot\w*|restart\w*|backups?|ram|memory|space|full|degraded)\b|\b(?:health\w*|status|problems?|issues?|wrong|swap|bans?|banned|storage|reboot\w*|restart\w*|backups?|ram|memory|space|full|degraded)\b.*\b(?:server|black ?panther|the nas|disks?|hard ?drives?|the drives?|raid)\b/i;
// Talk about someone's own device ("reboot my laptop", "disk space on my phone") is never about the server.
const DEVICE = /\b(?:my|your|his|her|their) (?:own )?(?:laptop|phone|computer|pc|mac|macbook|tablet|ipad|iphone|android|car|tv|router|watch|console|xbox|playstation|hard ?drive|drive|disk|ssd)s?\b/i;
const FOLLOW_UP = /\b(how many|which|what about|any|how much|how full|how hot|free|space|disks?|raid|gpu|cpu|memory|backups?|bans?|updates?|load|status|temperatures?)\b/i;
const aboutServer = text => TOPIC.test(text) && !DEVICE.test(text);
function requiresServerHealth(text, history = []) {
    if (DEVICE.test(text)) return false;
    if (aboutServer(text)) return true;
    const previousUser = history.filter(m => m.role === 'user').at(-1)?.content || '';
    return aboutServer(previousUser) && FOLLOW_UP.test(text);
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
