/** Read-only Docker container summary from the host-written docker-status.json; Nod.ie never runs docker itself here. */
const path = require('node:path');
const { EVENTS_DIR, readStatusFile } = require('./status-file');
const DOCKER_STATUS_FILE = path.join(EVENTS_DIR, 'docker-status.json');
function requiresDockerStatus(text, history = []) {
    const topic = /\b(docker|containers?|unhealthy|health ?checks?)\b|\bwhat(?:'s| is) running\b|\bservices?\b.*\b(running|up|down|stopped|healthy|status|restart\w*|crash\w*)\b|\b(running|stopped|healthy|status|restart\w*|crash\w*)\b.*\bservices?\b/i;
    if (topic.test(text)) return true;
    const previousUser = history.filter(m => m.role === 'user').at(-1)?.content || '';
    return topic.test(previousUser) && /\b(how many|which|what about|any|names?|running|stopped|down|healthy|unhealthy|restart\w*|crash\w*|status)\b/i.test(text);
}
async function dockerStatus({ file = DOCKER_STATUS_FILE, now } = {}) {
    const data = await readStatusFile(file, { maxAgeMs: 90000, now });
    if (!data || data.state !== 'checked') return { state: 'unavailable', reason: 'No fresh Docker status is available.' };
    // Keep the per-container list only while it stays small enough for the 8k context.
    if (Array.isArray(data.containers) && JSON.stringify(data.containers).length > 6000) { delete data.containers; data.containersOmitted = true; }
    return data;
}
const dockerTool = { type: 'function', function: { name: 'get_docker_status', description: 'Look up the current Docker containers on this server: totals, running/stopped/restarting/unhealthy counts and names. Read-only; cannot start, stop or restart anything. Unavailable data must not be guessed.', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } } };
module.exports = { DOCKER_STATUS_FILE, dockerStatus, dockerTool, requiresDockerStatus };
