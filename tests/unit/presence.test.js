const test = require('node:test');
const assert = require('node:assert/strict');
const { parsePresence } = require('../../lib/presence');
const { launch } = require('../../lib/announcements');
const { PresenceState } = require('../../modules/presence-state');

test('parses --presence=away|here and --presence <value>, once only', () => {
    assert.equal(parsePresence(['nodie', '--presence=away']), 'away');
    assert.equal(parsePresence(['nodie', '--presence', 'here']), 'here');
    assert.equal(parsePresence(['nodie', '--tv']), null);
    assert.equal(parsePresence([], { presence: 'away' }), 'away');
    assert.throws(() => parsePresence(['--presence=gone']), /away or here/);
    assert.throws(() => parsePresence(['--presence']), /away or here/);
    assert.throws(() => parsePresence(['--presence=away', '--presence=here']), /once/);
});

test('a --presence launch hands over to the running Nod.ie and never starts her', () => {
    const handed = [];
    launch({ requestSingleInstanceLock: data => { handed.push(data); return false; }, quit: () => handed.push('quit') },
        ['nodie', '--presence=away'], () => assert.fail('started Nod.ie'));
    assert.deepEqual(handed, [{ presence: 'away' }, 'quit']);
    let code, released = false;
    launch({ requestSingleInstanceLock: () => true, releaseSingleInstanceLock: () => { released = true; }, exit: c => { code = c; } },
        ['nodie', '--presence=here'], () => assert.fail('started Nod.ie (and her microphone) just to report presence'));
    assert.equal(code, 0); assert.equal(released, true);
    launch({ exit: c => { code = c; }, requestSingleInstanceLock: () => assert.fail('invalid value forwarded') }, ['--presence=nope'], () => assert.fail(), () => {});
    assert.equal(code, 2);
});

function device() {
    const s = { mic: true, camera: true, calls: [] };
    return { s, target: {
        micOn: () => s.mic, micOff: () => { s.mic = false; s.calls.push('micOff'); }, micRestore: () => { s.mic = true; s.calls.push('micRestore'); },
        cameraOn: () => s.camera, cameraOff: () => { s.camera = false; s.calls.push('cameraOff'); }, cameraRestore: () => { s.camera = true; s.calls.push('cameraRestore'); },
    } };
}

test('away turns mic and camera off; here restores exactly what was on', () => {
    const { s, target } = device(); const p = new PresenceState(target);
    assert.equal(p.setAway(), true); assert.deepEqual([s.mic, s.camera], [false, false]);
    assert.equal(p.setAway(), false, 'repeat away ignored (does not forget what was on)');
    assert.equal(p.setHere(), true); assert.deepEqual([s.mic, s.camera], [true, true]);
    assert.equal(p.setHere(), false);
    assert.deepEqual(s.calls, ['micOff', 'cameraOff', 'micRestore', 'cameraRestore']);
});

test('what was off stays off, and a user choice while away is respected', () => {
    const { s, target } = device(); s.camera = false; const p = new PresenceState(target);
    p.setAway(); p.setHere();
    assert.equal(s.camera, false, 'camera that was off is not switched on by here');
    p.setAway(); p.userChangedMic(); p.setHere();
    assert.equal(s.mic, false, 'mic left off: the user switched it while away');
    const d = device(); const q = new PresenceState(d.target);
    q.setAway(); d.s.mic = true; q.setHere();
    assert.equal(d.s.calls.filter(c => c === 'micRestore').length, 0, 'mic already on again: not restarted');
});
