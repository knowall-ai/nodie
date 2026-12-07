const { assertPrivateFile, privateTempDir } = require('../helpers/private-file.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Logger } = require('../../lib/logger');
const { changes, Diagnostics } = require('../../lib/diagnostics');
test('logs omit arbitrary messages, secrets and audio and rotate within the bound', t => {
    const dir = privateTempDir(path.join(os.tmpdir(), 'nodie-logs-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const logger = new Logger(dir, 100);
    logger.write('error', 'voice.failed', { stage: 'speech', password: 'secret-test', message: 'private transcript', code: 'token=secret-test' });
    logger.write('warn', 'memory.unavailable'); logger.write('warn', 'memory.unavailable');
    const content = fs.readdirSync(dir).map(name => fs.readFileSync(path.join(dir, name), 'utf8')).join('');
    assert.doesNotMatch(content, /secret-test|private transcript/);
    assert.ok(fs.existsSync(path.join(dir, 'nodie.jsonl.1')));
    assertPrivateFile(path.join(dir, 'nodie.jsonl'));
});
test('diagnostics distinguish old stopped containers from new failures and changes', () => {
    const base = { id: '1', name: '/ollama', state: 'running', health: 'healthy', restarts: 0, oom: false };
    assert.deepEqual(changes(undefined, [{ ...base, state: 'exited' }]), []);
    const events = changes([base], [{ ...base, state: 'exited', oom: true, restarts: 3 }, { ...base, id: '2', name: '/new-service' }]);
    assert.deepEqual(events.map(e => e.code), ['out-of-memory', 'stopped', 'restart-loop', 'new-container']);
    assert.equal(changes([base], [{ ...base, health: 'unhealthy' }])[0].code, 'unhealthy');
});

const NOW = Date.parse('2026-12-07T12:00:30.000Z');
const quiet = { write() {}, summary: () => [] };
const dockerFile = (at, extra = {}) => ({ checkedAt: new Date(at).toISOString(), state: 'checked', total: 3, running: 2, stopped: 1, restarting: 0, unhealthy: 0, unhealthyNames: [], notRunningNames: ['ollama'], ...extra });
function setup(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-diag-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let clock = NOW, runs = 0;
    const files = { dockerFile: path.join(dir, 'docker-status.json'), serverFile: path.join(dir, 'server-status.json') };
    const make = (run = async () => { runs++; throw new Error('permission denied while trying to connect to the Docker daemon socket'); }) => new Diagnostics({ logger: quiet, run: async (...args) => { runs++; return run(...args); }, ...files, clock: () => clock });
    return { ...files, make, write: (file, data) => fs.writeFileSync(file, JSON.stringify(data)), tick: ms => { clock += ms; }, runs: () => runs };
}
test('a fresh host docker-status.json is used without running docker', async t => {
    const s = setup(t);
    s.write(s.dockerFile, dockerFile(NOW - 20000));
    const diagnostics = s.make();
    const status = await diagnostics.sample();
    assert.equal(status.state, 'checked'); assert.equal(status.source, 'status-file'); assert.equal(status.containers, 3);
    assert.equal(status.reason, undefined); assert.ok(Number.isFinite(status.availableMemoryMB));
    assert.deepEqual(status.alerts.filter(a => a.code !== 'resource-pressure'), []);
    assert.equal(s.runs(), 0);
});
test('alerts come from unhealthyNames, stuck restarts and containers that stopped since the last sample', async t => {
    const s = setup(t);
    s.write(s.dockerFile, dockerFile(NOW, { containers: [{ name: 'lnd', state: 'running', health: 'healthy' }, { name: 'frigate', state: 'running', health: null }, { name: 'ollama', state: 'exited', health: null }] }));
    const diagnostics = s.make();
    assert.deepEqual((await diagnostics.sample()).alerts.filter(a => a.code !== 'resource-pressure'), []);
    s.tick(30000);
    s.write(s.dockerFile, dockerFile(NOW + 30000, { unhealthy: 1, unhealthyNames: ['lnd'], notRunningNames: ['ollama', 'frigate'], containers: [{ name: 'lnd', state: 'running', health: 'unhealthy' }, { name: 'frigate', state: 'exited', health: null }, { name: 'ollama', state: 'exited', health: null }, { name: 'jellyfin', state: 'restarting', health: null }] }));
    const status = await diagnostics.sample();
    assert.deepEqual(status.alerts.filter(a => a.code !== 'resource-pressure').map(a => `${a.service}:${a.code}`).sort(), ['frigate:stopped', 'jellyfin:restart-loop', 'lnd:unhealthy']);
    assert.equal(s.runs(), 0);
    // Without a container list, names alone still give unhealthy and newly stopped alerts.
    const bare = s.make();
    s.write(s.dockerFile, dockerFile(NOW + 30000, { unhealthyNames: ['lnd'] }));
    assert.deepEqual((await bare.sample()).alerts.filter(a => a.code !== 'resource-pressure').map(a => a.code), ['unhealthy']);
    s.tick(30000); s.write(s.dockerFile, dockerFile(NOW + 60000, { notRunningNames: ['ollama', 'immich'] }));
    assert.ok((await bare.sample()).alerts.some(a => a.service === 'immich' && a.code === 'stopped'));
});
test('a stale or unusable status file is unavailable with a reason, and docker is not tried', async t => {
    const s = setup(t);
    s.write(s.dockerFile, dockerFile(NOW - 91000));
    const stale = await s.make().sample();
    assert.equal(stale.state, 'unavailable'); assert.equal(stale.reason, 'status-job-stopped'); assert.match(stale.reasonText, /status job has stopped/);
    s.write(s.dockerFile, { ...dockerFile(NOW), state: 'unavailable' });
    assert.equal((await s.make().sample()).reason, 'host-unchecked');
    fs.writeFileSync(s.dockerFile, 'not json');
    assert.equal((await s.make().sample()).reason, 'status-file-unreadable');
    assert.equal(s.runs(), 0);
});
test('no status file and no docker access is unavailable: the status job is not running', async t => {
    const s = setup(t);
    const status = await s.make().sample();
    assert.equal(status.state, 'unavailable'); assert.equal(status.reason, 'status-job-missing'); assert.match(status.reasonText, /status job isn't running/);
    assert.ok(s.runs() > 0);
});
test('no status file but docker works (development): docker is queried as before', async t => {
    const s = setup(t);
    const id = 'a'.repeat(64);
    const run = async (_cmd, args) => args[0] === 'ps' ? { stdout: id + '\n' } : { stdout: JSON.stringify({ id, name: '/ollama', state: 'running', health: 'unhealthy', restarts: 0, oom: false }) + '\n' };
    const status = await s.make(run).sample();
    assert.equal(status.state, 'checked'); assert.equal(status.source, 'docker'); assert.equal(status.containers, 1);
    assert.ok(status.alerts.some(a => a.code === 'unhealthy' && a.service === 'ollama'));
});
test('server-status.json problems are carried into the status, worst first; stale ones are not', async t => {
    const s = setup(t);
    s.write(s.dockerFile, dockerFile(NOW));
    const server = JSON.parse(fs.readFileSync(path.join(__dirname, '../fixtures/server-health/server-status.json'), 'utf8'));
    s.write(s.serverFile, server);
    const status = await s.make().sample();
    assert.deepEqual(status.serverProblems.map(p => p.severity), ['critical', 'warning', 'warning']);
    assert.equal(status.serverProblems[0].component, 'jellyfin'); assert.match(status.serverProblems[1].summary, /93% full/);
    s.write(s.serverFile, { ...server, checkedAt: new Date(NOW - 11 * 60000).toISOString() });
    assert.equal((await s.make().sample()).serverProblems, undefined);
    // Server problems still show when the container check is unavailable.
    s.write(s.serverFile, server); fs.rmSync(s.dockerFile);
    const unavailable = await s.make().sample();
    assert.equal(unavailable.state, 'unavailable'); assert.equal(unavailable.serverProblems.length, 3);
});
