const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs/promises');
const os = require('node:os');
const { readStatusFile } = require('./status-file');
const { DOCKER_STATUS_FILE } = require('./docker-status');
const { SERVER_STATUS_FILE, problemsOf } = require('./server-health');
const runFile = promisify(execFile);
// The host writes both files every 30 seconds; older than this means its job has stopped (same limits as get_docker_status and get_server_health).
const DOCKER_FRESH_MS = 90000, SERVER_FRESH_MS = 10 * 60 * 1000;
// Why a check could not be made; Settings turns these into words (modules/settings-copy.js health()).
const REASONS = {
    'status-job-missing': "The server's status job isn't running: there is no docker-status.json and this user cannot query Docker.",
    'status-job-stopped': "The server's status job has stopped: docker-status.json is out of date.",
    'status-file-unreadable': "The server's docker-status.json could not be read.",
    'host-unchecked': 'The server could not check its containers.'
};
const safeName = value => String(value || 'container').replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 80);
function changes(previous, current) {
    const alerts = [];
    for (const item of current) {
        const before = previous?.find(old => old.id === item.id);
        const add = (code, message) => alerts.push({ code, service: safeName(item.name), message });
        if (item.state === 'running' && item.health === 'unhealthy') add('unhealthy', 'Container health check is failing.');
        if (item.oom && item.state !== 'running') add('out-of-memory', 'Container was terminated for exceeding available memory.');
        if (before?.state === 'running' && ['exited', 'dead'].includes(item.state)) add('stopped', 'Previously running container has stopped; check whether this was intentional.');
        if (before && item.restarts > before.restarts) add(item.restarts - before.restarts >= 3 ? 'restart-loop' : 'restarted', 'Container restarted since the previous sample.');
        if (previous && !before && item.state === 'running') add('new-container', 'A new running container appeared; this may be an expected deployment.');
    }
    return alerts;
}
const names = list => Array.isArray(list) ? list.filter(name => typeof name === 'string' && name).slice(0, 200) : [];
/** The parts of a host-written docker-status.json that alerts compare between samples. */
function fileSnapshot(data) {
    const containers = Array.isArray(data?.containers) ? data.containers.filter(c => c && typeof c.name === 'string').slice(0, 500) : null;
    const unhealthy = [...new Set([...names(data?.unhealthyNames), ...(containers || []).filter(c => c.state === 'running' && c.health === 'unhealthy').map(c => c.name)])];
    return { unhealthy, down: names(data?.notRunningNames), running: containers && containers.filter(c => c.state === 'running').map(c => c.name), restarting: (containers || []).filter(c => c.state === 'restarting').map(c => c.name) };
}
/** Same alerts as changes(), from the file's names: per-container restart counts are not in the file, so only a container stuck restarting is reported. */
function fileChanges(previous, current) {
    const alerts = [];
    const add = (code, name, message) => alerts.push({ code, service: safeName(name), message });
    for (const name of current.unhealthy) add('unhealthy', name, 'Container health check is failing.');
    for (const name of current.restarting) add('restart-loop', name, 'Container is stuck restarting.');
    if (previous) for (const name of current.down) if (!previous.down.includes(name) && (!previous.running || previous.running.includes(name))) add('stopped', name, 'Previously running container has stopped; check whether this was intentional.');
    if (previous?.running && current.running) for (const name of current.running) if (!previous.running.includes(name) && !previous.down.includes(name)) add('new-container', name, 'A new running container appeared; this may be an expected deployment.');
    return alerts;
}
async function exists(file) {
    try { await fs.stat(file); return true; } catch (error) { return error?.code !== 'ENOENT'; }
}
class Unavailable extends Error { constructor(reason) { super(reason); this.reason = reason; } }
class Diagnostics {
    constructor({ logger, notify = () => {}, run = runFile, interval = 60000, dockerFile = DOCKER_STATUS_FILE, serverFile = SERVER_STATUS_FILE, clock = Date.now }) {
        Object.assign(this, { logger, notify, run, interval, dockerFile, serverFile, clock });
        this.current = { state: 'not-checked', checkedAt: null, alerts: [], scope: 'Container health and host resource signals; not intrusion detection.' };
        this.alerts = new Map(); this.pressure = 0;
    }
    status() { return structuredClone({ ...this.current, recentErrors: this.logger.summary() }); }
    start() { this.timer = setInterval(() => this.scan(), this.interval); this.timer.unref?.(); return this.scan(); }
    stop() { clearInterval(this.timer); }
    scan() { if (!this.scanning) this.scanning = this.sample().finally(() => { this.scanning = null; }); return this.scanning; }
    /** Containers from the host-written docker-status.json when it exists; Docker itself only on a machine without that file (development). */
    async inventory(now) {
        if (await exists(this.dockerFile)) {
            const data = await readStatusFile(this.dockerFile, { maxAgeMs: Infinity, now });
            if (!data) throw new Unavailable('status-file-unreadable');
            if (data.state !== 'checked') throw new Unavailable('host-unchecked');
            if (now - Date.parse(data.checkedAt) > DOCKER_FRESH_MS) throw new Unavailable('status-job-stopped');
            const current = fileSnapshot(data), events = fileChanges(this.previous?.source === 'file' ? this.previous.snapshot : undefined, current);
            this.previous = { source: 'file', snapshot: current };
            const total = Number.isInteger(data.total) && data.total >= 0 ? data.total : current.running?.length ?? null;
            return { source: 'status-file', sourceCheckedAt: data.checkedAt, containers: total, events };
        }
        let items;
        try {
            const opts = { timeout: 10000, maxBuffer: 1024 * 1024 };
            const ids = (await this.run('docker', ['ps', '-aq', '--no-trunc'], opts)).stdout.trim().split('\n').filter(id => /^[a-f0-9]{64}$/.test(id));
            if (ids.length > 500) throw new Error('Inventory exceeds monitoring limit');
            const format = '{"id":{{json .Id}},"name":{{json .Name}},"state":{{json .State.Status}},"health":{{with (index .State "Health")}}{{json .Status}}{{else}}null{{end}},"restarts":{{json .RestartCount}},"oom":{{json .State.OOMKilled}}}';
            items = ids.length ? (await this.run('docker', ['inspect', '--format', format, ...ids], opts)).stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
        } catch { throw new Unavailable('status-job-missing'); }
        const events = changes(this.previous?.source === 'docker' ? this.previous.items : undefined, items);
        this.previous = { source: 'docker', items };
        return { source: 'docker', containers: items.length, events };
    }
    /** Problems the host's server-status.json lists (disk nearly full, old backup, ...), worst first; none when it is missing or stale. */
    async serverProblems(now) {
        const data = await readStatusFile(this.serverFile, { maxAgeMs: SERVER_FRESH_MS, maxBytes: 40000, now });
        if (!data || data.state !== 'checked') return {};
        return { serverCheckedAt: data.checkedAt, serverProblems: problemsOf(data).slice(0, 10).map(({ severity, component, summary }) => ({ severity, component, summary })) };
    }
    async sample() {
        const now = this.clock();
        const server = await this.serverProblems(now).catch(() => ({}));
        const { serverProblems: _p, serverCheckedAt: _c, ...previous } = this.current;
        try {
            const { events, ...found } = await this.inventory(now);
            let available = os.freemem();
            if (process.platform === 'linux') { const mem = await fs.readFile('/proc/meminfo', 'utf8'); const match = /^MemAvailable:\s+(\d+) kB/m.exec(mem); if (match) available = Number(match[1]) * 1024; }
            const pressure = available < Math.max(1024 ** 3, os.totalmem() * 0.05) || os.loadavg()[0] > os.cpus().length * 1.5;
            this.pressure = pressure ? this.pressure + 1 : 0;
            if (this.pressure >= 3) events.push({ code: 'resource-pressure', service: 'host', message: 'Memory availability or system load has exceeded the threshold for three samples.' });
            let count = 0;
            for (const event of events) {
                const key = event.service + ':' + event.code;
                if (!this.alerts.has(key) || now - this.alerts.get(key).lastNotified > 60 * 60 * 1000) { count++; this.logger.write('warn', 'diagnostics.alert', { code: event.code }); event.lastNotified = now; }
                this.alerts.set(key, { ...event, lastNotified: event.lastNotified || this.alerts.get(key).lastNotified, at: new Date(now).toISOString() });
            }
            for (const [key, event] of this.alerts) if (now - Date.parse(event.at) > 60 * 60 * 1000) this.alerts.delete(key);
            if (count) this.notify(count);
            const { reason: _r, reasonText: _t, ...kept } = previous;
            this.current = { ...kept, ...found, ...server, state: 'checked', checkedAt: new Date(now).toISOString(), alerts: [...this.alerts.values()].slice(-20), availableMemoryMB: Math.round(available / 1024 ** 2), load1m: os.loadavg()[0] };
        } catch (error) {
            const reason = error instanceof Unavailable ? error.reason : 'inventory-failed';
            this.current = { ...previous, ...server, state: 'unavailable', reason, reasonText: REASONS[reason] || 'The container check failed.', checkedAt: new Date(now).toISOString() };
            this.logger.write('warn', 'diagnostics.unavailable', { code: reason });
        }
        return this.status();
    }
}
module.exports = { Diagnostics, changes, fileChanges, fileSnapshot };
