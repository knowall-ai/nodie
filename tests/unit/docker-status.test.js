const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { dockerStatus, requiresDockerStatus } = require('../../lib/docker-status');
const { localNodeStatus } = require('../../lib/node-snapshot');
const { NodeStatusPublisher } = require('../../lib/node-status-publisher');
const tempDir = () => fs.mkdtemp(path.join(os.tmpdir(), 'nodie-status-'));
const docker = now => ({ checkedAt: new Date(now).toISOString(), state: 'checked', total: 2, running: 1, stopped: 1, restarting: 0, unhealthy: 0, unhealthyNames: [], notRunningNames: ['ollama'], containers: [{ name: 'lnd', state: 'running', health: 'healthy', status: 'Up 4 hours (healthy)' }] });

test('Docker questions and follow-ups are recognised; unrelated speech is not', () => {
    for (const text of ['Is Docker OK?', 'How many containers are running?', "What's running on the server?", 'Are all the services up?', 'Any unhealthy ones?']) assert.equal(requiresDockerStatus(text), true, text);
    for (const text of ['Hello', 'Is Lightning running?', 'Tell me about customer services']) assert.equal(requiresDockerStatus(text), false, text);
    assert.equal(requiresDockerStatus('Which ones are stopped?', [{ role: 'user', content: 'Check the containers' }]), true);
    assert.equal(requiresDockerStatus('Which ones are stopped?', [{ role: 'user', content: 'Hello' }]), false);
});
test('Docker status reads only a fresh, bounded, checked file', async () => {
    const dir = await tempDir(); const file = path.join(dir, 'docker-status.json'); const now = Date.now();
    try {
        await fs.writeFile(file, JSON.stringify(docker(now)));
        assert.deepEqual((await dockerStatus({ file, now })).notRunningNames, ['ollama']);
        assert.equal((await dockerStatus({ file, now: now + 91000 })).state, 'unavailable');
        await fs.writeFile(file, JSON.stringify({ ...docker(now), state: 'unavailable' }));
        assert.equal((await dockerStatus({ file, now })).state, 'unavailable');
        await fs.writeFile(file, JSON.stringify({ ...docker(now), pad: 'x'.repeat(16000) }));
        assert.equal((await dockerStatus({ file, now })).state, 'unavailable');
        const containers = Array.from({ length: 100 }, (_, i) => ({ name: `service-${i}`, state: 'running', health: null, status: 'Up 4 hours' }));
        await fs.writeFile(file, JSON.stringify({ ...docker(now), containers }));
        const trimmed = await dockerStatus({ file, now });
        assert.equal(trimmed.containers, undefined); assert.equal(trimmed.containersOmitted, true); assert.equal(trimmed.total, 2);
        assert.equal((await dockerStatus({ file: path.join(dir, 'missing.json'), now })).state, 'unavailable');
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
test('local node status prefers the fresh host file and falls back to Docker queries', async () => {
    const dir = await tempDir(); const file = path.join(dir, 'node-status.json'); const now = Date.now();
    let runs = 0; const run = async () => { runs++; throw new Error('permission denied'); };
    try {
        await fs.writeFile(file, JSON.stringify({ checkedAt: new Date(now).toISOString(), bitcoin: { state: 'checked', version: '/Satoshi:31.1.0/' }, lightning: { state: 'checked', openChannels: 6, activeChannels: 5 } }));
        assert.equal((await localNodeStatus({ file, run, now })).lightning.activeChannels, 5); assert.equal(runs, 0);
        const stale = await localNodeStatus({ file, run, now: now + 61000 });
        assert.equal(stale.lightning.state, 'unavailable'); assert.ok(runs > 0);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
test('publisher never overwrites the host file with an all-unavailable snapshot', async () => {
    const dir = await tempDir(); const file = path.join(dir, 'node-status.json');
    try {
        await fs.writeFile(file, 'host data');
        await new NodeStatusPublisher(file, { snapshot: async () => ({ checkedAt: 'now', bitcoin: { state: 'unavailable' }, lightning: { state: 'unavailable' } }) }).refresh();
        assert.equal(await fs.readFile(file, 'utf8'), 'host data');
        await new NodeStatusPublisher(file, { snapshot: async () => ({ checkedAt: 'now', bitcoin: { state: 'checked', version: '31' }, lightning: { state: 'unavailable' } }) }).refresh();
        assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).bitcoin.version, '31');
        assert.deepEqual((await fs.readdir(dir)).sort(), ['node-status.json']);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
