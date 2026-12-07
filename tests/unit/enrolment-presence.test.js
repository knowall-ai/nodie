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

test('a double press of "Turn the camera on" leaves exactly one live camera, and close() stops it and its frame timer', async () => {
    const tracks = [], pending = [];
    const timers = new Set();
    const realSet = globalThis.setInterval, realClear = globalThis.clearInterval;
    globalThis.setInterval = () => { const id = { unref() {} }; timers.add(id); return id; };
    globalThis.clearInterval = id => { timers.delete(id); };
    globalThis.cancelAnimationFrame ||= () => {};
    Object.defineProperty(globalThis, 'document', { value: { createElement: () => ({}), removeEventListener() {}, body: { classList: { remove() {} } } }, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'navigator', { value: { mediaDevices: { getUserMedia: () => new Promise(resolve => pending.push(() => {
        const track = { live: true, stop() { this.live = false; } }; tracks.push(track); resolve({ getTracks: () => [track] });
    })) } }, configurable: true, writable: true });
    try {
        const g = Object.create(EnrolmentOverlay.prototype);
        Object.assign(g, {
            generation: 1, state: { step: 'face' }, api: { enrolCancel: async () => {} }, inerted: [], root: null,
            renderer: { mayCapture: () => true, showNotification() {} },
            stage: { replaceChildren() {} }, focusFirst() {}, problem() {},
            showFaceLive(stream) { this.video = { play: async () => {}, pause() {} }; this.startFace(stream); },
        });
        // Two presses before the camera answers (a double press, or a held OK on the remote).
        const first = g.privateStart(), second = g.privateStart();
        assert.equal(pending.length, 1, 'the second press does not open a second camera');
        pending.shift()(); await Promise.all([first, second]);
        assert.equal(tracks.filter(t => t.live).length, 1); assert.equal(timers.size, 1, 'one frame timer');
        // A later start (for example Try again) replaces the stream instead of leaking the old one.
        const again = g.privateStart(); pending.shift()(); await again;
        assert.equal(tracks.length, 2); assert.equal(tracks.filter(t => t.live).length, 1, 'the earlier stream was stopped');
        assert.equal(timers.size, 1, 'the earlier frame timer was cleared');
        g.close();
        assert.equal(tracks.filter(t => t.live).length, 0, 'close() stops every camera track');
        assert.equal(timers.size, 0, 'and its frame timer');
        assert.equal(g.privateCamera, null);
        // A start still in flight when the guide closed is stopped as it opens, and does not block the next guide.
        g.state = { step: 'face' };
        const late = g.privateStart(); g.close(); g.state = { step: 'face' };
        pending.shift()(); await late;
        assert.equal(tracks.filter(t => t.live).length, 0, 'a camera that opens after close is stopped at once');
        const next = g.privateStart(); assert.equal(pending.length, 1, 'the next guide may start the camera'); pending.shift()(); await next;
        assert.equal(tracks.filter(t => t.live).length, 1);
        g.close();
    } finally { globalThis.setInterval = realSet; globalThis.clearInterval = realClear; }
});
