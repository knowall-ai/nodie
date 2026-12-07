const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { connectReverie, closeReverieHelpers, helperCount } = require('../../lib/reverie-connection');

const fake = path.join(__dirname, '../fixtures/fake-reverie-server.mjs');
// Running, not just not yet reaped: an exited helper whose new parent has not reaped it is a zombie ('Z').
const alive = pid => {
    try { process.kill(pid, 0); } catch { return false; }
    // Where /proc exists (Linux), a zombie (exited, not yet reaped by its new parent) counts as gone.
    try { return !/^\d+ \(.*\) Z/.test(require('node:fs').readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
};
const until = async (test, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (test()) return true; await new Promise(r => setTimeout(r, 50)); } return test(); };

test('a clean quit leaves no Reverie helper running', async () => {
    const client = await connectReverie({}, { target: fake });
    const pid = client.transport.pid;
    assert.ok(pid && alive(pid), 'helper started');
    assert.equal(helperCount(), 1);
    await closeReverieHelpers();
    assert.ok(await until(() => !alive(pid)), 'helper stopped');
    assert.equal(helperCount(), 0);
});

test('the helper exits within a few seconds when Nodie dies abruptly (SIGKILL, no shutdown path)', async () => {
    const parent = spawn(process.execPath, [path.join(__dirname, '../fixtures/reverie-parent.cjs')], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    parent.stdout.on('data', chunk => { out += chunk; });
    assert.ok(await until(() => out.includes('\n'), 10000), 'parent reported its helper');
    const pid = Number(out.trim());
    assert.ok(pid > 0 && alive(pid), `helper running: ${out}`);
    parent.kill('SIGKILL');
    assert.ok(await until(() => !alive(pid), 5000), 'helper gone within 5 s of its parent');
});

test('the helper also exits when its parent is gone but its stdin stays open (parent-pid watch)', { skip: process.platform === 'win32' && 'needs a FIFO (mkfifo)' }, async t => {
    // The helper's stdin is a FIFO whose writing end this test holds, so its parent exiting closes nothing it reads:
    // only the parent-pid watch can notice. The parent exits at once, before the helper has even started: the pid it
    // was given (NODIE_PARENT_PID) still identifies it.
    const fs = require('node:fs'), os = require('node:os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-helper-')), fifo = path.join(dir, 'stdin');
    require('node:child_process').execFileSync('mkfifo', [fifo]);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const script = `const { spawn } = require('node:child_process'); const fd = require('node:fs').openSync(${JSON.stringify(fifo)}, 'r');
const child = spawn(process.execPath, [${JSON.stringify(require.resolve('../../lib/reverie-helper.cjs'))}, ${JSON.stringify(fake)}], { stdio: [fd, 'ignore', 'ignore'], env: { ...process.env, NODIE_HELPER_WATCH_MS: '100', NODIE_PARENT_PID: String(process.pid) } });
child.unref(); process.stdout.write(child.pid + '\\n', () => process.exit(0));`;
    const parent = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
    const writer = await fs.promises.open(fifo, 'w');
    let out = '';
    parent.stdout.on('data', chunk => { out += chunk; });
    const exited = new Promise(r => parent.once('exit', r));
    assert.ok(await until(() => out.includes('\n'), 10000));
    const pid = Number(out.trim());
    await exited;
    try {
        assert.ok(await until(() => !alive(pid), 5000), 'helper gone after its parent exited, with stdin still open');
    } finally { await writer.close(); try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
});
