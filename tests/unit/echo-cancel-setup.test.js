const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// scripts/setup-echo-cancel.sh against a temporary HOME: never the real PipeWire setup.
const SCRIPT = path.resolve('scripts/setup-echo-cancel.sh');
function home() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-echo-'));
    const dropins = path.join(dir, '.config/pipewire/pipewire.conf.d'), system = path.join(dir, 'system');
    fs.mkdirSync(system);
    const run = (...args) => spawnSync('bash', [SCRIPT, '--no-restart', ...args], { encoding: 'utf8', stdin: 'ignore', env: { PATH: process.env.PATH, HOME: dir, NODIE_ECHO_CANCEL_ASSUME_PIPEWIRE: '1', NODIE_ECHO_CANCEL_SYSTEM_DIRS: system } });
    return { dir, dropins, system, run, ours: path.join(dropins, '60-nodie-echo-cancel.conf') };
}

test('standalone: writes one user drop-in with the node the picker recommends, idempotently', () => {
    const h = home();
    try {
        const first = h.run();
        assert.equal(first.status, 0, first.stderr);
        const conf = fs.readFileSync(h.ours, 'utf8');
        assert.match(conf, /libpipewire-module-echo-cancel/);
        assert.match(conf, /library\.name = aec\/libspa-aec-webrtc/);
        assert.match(conf, /node\.name = "echo-cancel-source" node\.description = "Echo-cancelled microphone"/);
        assert.match(conf, /monitor\.mode = true/);
        for (const arg of ['noise_suppression', 'gain_control', 'extended_filter']) assert.match(conf, new RegExp(`webrtc\\.${arg} = true`));
        assert.match(first.stdout, /systemctl --user restart pipewire/, '--no-restart prints the command');
        const again = h.run();
        assert.equal(again.status, 0); assert.match(again.stdout, /unchanged/);
        assert.equal(fs.readFileSync(h.ours, 'utf8'), conf);
        assert.deepEqual(fs.readdirSync(h.dropins), ['60-nodie-echo-cancel.conf'], 'no temporary files left');
        h.run('--no-noise-suppression', '--no-gain-control');
        const off = fs.readFileSync(h.ours, 'utf8');
        assert.match(off, /webrtc\.noise_suppression = false/); assert.match(off, /webrtc\.gain_control = false/); assert.match(off, /webrtc\.extended_filter = true/);
    } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});

test('--remove deletes only our drop-in', () => {
    const h = home();
    try {
        h.run();
        fs.writeFileSync(path.join(h.dropins, '10-other.conf'), '# someone else\n');
        const removed = h.run('--remove');
        assert.equal(removed.status, 0);
        assert.deepEqual(fs.readdirSync(h.dropins), ['10-other.conf']);
        const nothing = h.run('--remove');
        assert.equal(nothing.status, 0); assert.match(nothing.stdout, /Nothing to remove/);
    } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});

test('with Sofa: its drop-in is detected, no second one is added, and the script exits 0', () => {
    for (const where of ['user', 'system']) {
        const h = home();
        try {
            const dir = where === 'user' ? h.dropins : h.system;
            fs.mkdirSync(dir, { recursive: true });
            const sofa = path.join(dir, '60-echo-cancel.conf');
            fs.writeFileSync(sofa, 'context.modules = [ { name = libpipewire-module-echo-cancel args = { source.props = { node.name = "echo-cancel-source" node.description = "Echo-cancelled microphone (Kinect)" } } } ]\n');
            const result = h.run();
            assert.equal(result.status, 0);
            assert.match(result.stdout, /already set up by .*60-echo-cancel\.conf, so nothing was changed/);
            assert.ok(!fs.existsSync(h.ours));
            // --remove never touches Sofa's file.
            h.run('--remove');
            assert.ok(fs.existsSync(sofa));
        } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
    }
});

// PipeWire echo cancellation is Linux-only; this case runs /bin/bash with an empty PATH, which Windows does not have.
test('refuses on a computer without PipeWire and changes nothing', { skip: process.platform === 'win32' ? 'the PipeWire setup script is Linux-only (/bin/bash, no PATH)' : false }, () => {
    const h = home();
    try {
        const result = spawnSync('/bin/bash', [SCRIPT, '--no-restart'], { encoding: 'utf8', env: { PATH: '/nonexistent', HOME: h.dir } });
        assert.equal(result.status, 0);
        assert.match(result.stdout, /does not appear to be running PipeWire/);
        assert.ok(!fs.existsSync(h.ours));
    } finally { fs.rmSync(h.dir, { recursive: true, force: true }); }
});

test('the script parses (bash -n)', () => {
    assert.equal(spawnSync('bash', ['-n', SCRIPT]).status, 0);
});
