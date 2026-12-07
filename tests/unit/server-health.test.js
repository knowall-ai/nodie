const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { serverHealth, requiresServerHealth } = require('../../lib/server-health');
const tempDir = () => fs.mkdtemp(path.join(os.tmpdir(), 'nodie-server-'));
const health = now => ({ checkedAt: new Date(now).toISOString(), scope: 'This server; read-only', state: 'checked', disks: [{ mount: '/', name: 'system', sizeGiB: 1800, freeGiB: 900, usedPercent: 50 }], raid: { state: 'checked', arrays: [{ name: 'md0', level: 'raid1', state: 'degraded', devices: '1 of 2' }] }, cpu: { tempC: 52 }, problems: ['RAID md0 is degraded (1 of 2 disks)'], allOk: false });

test('server health questions and follow-ups are recognised; unrelated speech is not', () => {
    for (const text of ['Is the server OK?', 'How is Black Panther doing?', 'How much disk space is left?', 'Is the RAID healthy?', 'When was the last backup?', 'How many CrowdSec bans today?', 'Any pending OS updates?', 'How hot is the GPU?', 'Is the server running hot?', "What's the CPU temperature?"]) assert.equal(requiresServerHealth(text), true, text);
    for (const text of ['Hello', 'Is Lightning running?', 'How many containers are running?', "What's the temperature outside?", 'Do you remember my birthday?', 'Install the update please', 'Can we swap seats?', 'I got banned from Twitter', 'Did you see the police raid on the news?', 'How much storage does my phone have?', 'Should I reboot my laptop?', 'Do you have a backup plan?', 'The server at the restaurant was doing great', 'Is Black Panther a fine movie?', 'I have issues with my operating system', 'the solar system has eight planets', 'Is the container ship full?', 'Is the box fine?', 'Do I need to reboot my laptop?', 'I need to reboot my phone', 'Does my laptop need a reboot?', 'My phone needs a reboot', 'Do we need to reboot the router?', 'The film needs a reboot', 'We need to reboot our relationship', 'My backups ran fine on my phone', 'The backup failed on my phone', 'backups work for my phone', 'The cpu in my laptop is slow', 'I ran out of disk space on my laptop', 'My hard drive is full', 'Is Nas alright after the concert?']) assert.equal(requiresServerHealth(text), false, text);
    assert.equal(requiresServerHealth('And how full is my laptop?', [{ role: 'user', content: 'Is the server OK?' }]), false);
    for (const text of ['Is the server fine?', "How's the server?", 'Is the RAID degraded?', 'Are the disks full?', 'Has the server been banned anywhere? Any bans on the server?', 'Is the NAS running out of storage?', 'Does the server need a reboot?', 'Did the server backup run?', "How's the server doing today?", 'How is the server doing right now?', 'Is everything OK with the server?', 'Is everything alright on the server?', 'Is everything fine with Black Panther?', 'How are the disks?', 'How is the RAID?', "How's the RAID doing?", 'Did the backup run last night?', "Did last night's backup work?", 'Are the backups working?', 'Do we need to reboot?', 'Is a reboot required?', 'How much storage is left on the server?', 'Is the server down?', 'Is the server running?', 'Is the server overheating?', 'How full are the drives?', 'Is a restart required?', 'Do we need to restart?', 'Is the backup done?', 'Was the backup successful?', "How's the server looking this morning?"]) assert.equal(requiresServerHealth(text), true, text);
    assert.equal(requiresServerHealth('And how full is it?', [{ role: 'user', content: 'Is the server healthy?' }]), true);
    assert.equal(requiresServerHealth('And how full is it?', [{ role: 'user', content: 'Hello' }]), false);
});
test('server health reads only a fresh, bounded, checked file', async () => {
    const dir = await tempDir(); const file = path.join(dir, 'server-status.json'); const now = Date.now();
    try {
        await fs.writeFile(file, JSON.stringify(health(now)));
        assert.deepEqual((await serverHealth({ file, now })).problems, ['RAID md0 is degraded (1 of 2 disks)']);
        assert.equal((await serverHealth({ file, now: now + 91000 })).state, 'unavailable');
        await fs.writeFile(file, JSON.stringify({ ...health(now), state: 'unavailable' }));
        assert.equal((await serverHealth({ file, now })).state, 'unavailable');
        await fs.writeFile(file, JSON.stringify({ ...health(now), pad: 'x'.repeat(16000) }));
        assert.equal((await serverHealth({ file, now })).state, 'unavailable');
        assert.equal((await serverHealth({ file: path.join(dir, 'missing.json'), now })).state, 'unavailable');
        const disks = Array.from({ length: 12 }, (_, i) => ({ mount: `/mnt/disk-${i}`, name: `disk-${i}`.padEnd(600, 'x'), sizeGiB: 100, freeGiB: 50, usedPercent: 50 }));
        await fs.writeFile(file, JSON.stringify({ ...health(now), disks }));
        const trimmed = await serverHealth({ file, now });
        assert.equal(trimmed.disks.length, 6); assert.equal(trimmed.trimmed, true); assert.equal(trimmed.problems.length, 1);
        await fs.writeFile(file, JSON.stringify({ ...health(now), surprise: 'y'.repeat(9000) }));
        assert.deepEqual(await serverHealth({ file, now }), { checkedAt: new Date(now).toISOString(), state: 'checked', problems: ['RAID md0 is degraded (1 of 2 disks)'], allOk: false, trimmed: true, detailsOmitted: true });
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
test('the Unmute injector uses exactly the same topic patterns', async () => {
    const py = await fs.readFile(path.join(__dirname, '../../unmute-service/server_context.py'), 'utf8');
    const js = await fs.readFile(path.join(__dirname, '../../lib/server-health.js'), 'utf8');
    const pyTopic = py.match(/^TOPIC=r"(.*)"$/m)[1], pyFollow = py.match(/^FOLLOW_UP=r'(.*)'$/m)[1];
    assert.equal(js.match(/^const TOPIC = \/(.*)\/i;$/m)[1], pyTopic);
    assert.match(py, /re\.I\|re\.ASCII/);
    assert.equal(js.match(/^const FOLLOW_UP = \/(.*)\/i;$/m)[1], pyFollow);
    assert.equal(js.match(/^const DEVICE = \/(.*)\/i;$/m)[1], py.match(/^DEVICE=r"(.*)"$/m)[1]);
});
