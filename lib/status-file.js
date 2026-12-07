/** Read a bounded, fresh status JSON file written by a trusted local publisher (read-only; never executes anything). */
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const EVENTS_DIR = path.join(os.homedir(), '.config/nodie/events');
async function readStatusFile(file, { maxAgeMs, maxBytes = 16000, now = Date.now() } = {}) {
    try {
        if ((await fs.stat(file)).size > maxBytes) return null;
        const data = JSON.parse(await fs.readFile(file, 'utf8'));
        const age = now - Date.parse(data?.checkedAt);
        return Number.isFinite(age) && age >= -5000 && age <= maxAgeMs ? data : null;
    } catch { return null; }
}
module.exports = { EVENTS_DIR, readStatusFile };
