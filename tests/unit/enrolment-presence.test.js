const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EnrolmentOverlay } = require('../../modules/enrolment-overlay');

// A stand-in for the guide with only what the capture paths touch.
function guide({ away = false, step = 'face' } = {}) {
    const g = Object.create(EnrolmentOverlay.prototype);
    const state = { away, closed: 0, opened: 0 };
    Object.assign(g, {
        generation: 1, state: { step }, api: { enrolBegin: async () => ({}) },
        renderer: { mayCapture: (kind, source) => { assert.equal(source, 'enrolment'); return !state.away; } },
        close() { state.closed++; this.state = null; },
        stage: { replaceChildren() {} }, showFaceLive() {}, focusFirst() {}, problem() {},
    });
    const track = { stopped: false, stop() { this.stopped = true; } };
    Object.defineProperty(globalThis, 'navigator', { value: { mediaDevices: { getUserMedia: async () => { state.opened++; return { getTracks: () => [track] }; } } }, configurable: true, writable: true });
    return { g, state, track };
}

test('the guide never opens the camera or microphone while Nodie is off screen', async () => {
    for (const [method, step] of [['privateStart', 'face'], ['startVoice', 'voice']]) {
        const { g, state } = guide({ away: true, step });
        await g[method]();
        assert.equal(state.opened, 0, `${method} opened a device while away`);
        assert.equal(state.closed, 1, `${method} should end the guide`);
    }
});

test('a device that opens just as Nodie leaves the screen is stopped at once', async () => {
    for (const [method, step] of [['privateStart', 'face'], ['startVoice', 'voice']]) {
        const { g, state, track } = guide({ step });
        navigator.mediaDevices.getUserMedia = async () => { state.opened++; state.away = true; return { getTracks: () => [track] }; };
        await g[method]();
        assert.equal(state.opened, 1);
        assert.equal(track.stopped, true, `${method} kept a stream opened while going away`);
        assert.equal(g.privateCamera ?? g.micStream ?? null, null);
    }
});

test('the guide will not open while away', async () => {
    const { g, state } = guide({ away: true });
    g.state = null;
    assert.equal(g.available, true);
    assert.equal(await g.open('both'), false);
    assert.equal(g.state, null);
    assert.equal(state.opened, 0);
});

test('going off screen ends an open guide before presence turns devices off', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../renderer.js'), 'utf8');
    const apply = source.slice(source.indexOf('const apply = value =>'), source.indexOf("window.nodie.onPresence("));
    assert.match(apply, /value === 'away'[\s\S]*this\.enrolment\?\.active\) this\.enrolment\.close\(\)[\s\S]*setAway\(\)/);
    assert.match(apply, /try \{ if \(this\.enrolment\?\.active\) this\.enrolment\.close\(\); \} catch/);
});
