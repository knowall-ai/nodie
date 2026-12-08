// The camera source reports a stream that ends (device reset, unplug) through onEnded, and stops itself.
const test = require('node:test');
const assert = require('node:assert/strict');
const VisionCamera = require('../../modules/vision-camera');

function fakeDocument() {
    const canvas = () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(4) }) }) });
    return { createElement: name => name === 'video' ? { muted: false, playsInline: false, srcObject: null, play: async () => {}, pause() {}, addEventListener() {} } : canvas() };
}

test('a stream that ends reports onEnded once, and the camera stops', async () => {
    let track = null, ended = 0; const states = [];
    const mediaDevices = { getUserMedia: async () => {
        track = { listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, stop() {} };
        return { getVideoTracks: () => [track], getTracks: () => [track] };
    } };
    const camera = new VisionCamera({
        onFrame: async () => {}, mediaDevices, document: fakeDocument(), selector: { reset() {} },
        onState: () => states.push(camera.active), onEnded: () => ended++, startupTimeoutMs: 1000,
    });
    await camera.start();
    assert.equal(camera.active, true, 'started');
    track.listeners.ended();                // the device goes
    assert.equal(ended, 1, 'onEnded called');
    assert.equal(camera.active, false, 'stopped');
});

test('a camera the person stops is not reported as ended', async () => {
    let track = null, ended = 0;
    const mediaDevices = { getUserMedia: async () => {
        track = { listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, stop() {} };
        return { getVideoTracks: () => [track], getTracks: () => [track] };
    } };
    const camera = new VisionCamera({ onFrame: async () => {}, mediaDevices, document: fakeDocument(), selector: { reset() {} }, onEnded: () => ended++, startupTimeoutMs: 1000 });
    await camera.start();
    camera.stop();                          // a deliberate stop: the track's listener is now a no-op
    track.listeners.ended?.();
    assert.equal(ended, 0);
});
