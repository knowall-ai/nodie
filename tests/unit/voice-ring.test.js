const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { RING, INTENSITY, voiceBins, createState, ease, reachFor, shape } = require('../../lib/voice-ring');

// A speech-like analyser frame (fftSize 2048 at 48 kHz): f0 harmonics under three formants with a
// spectral tilt, peaking at `peakDb`, mapped to the analyser's default -100..-30 dB byte range.
function speech(peakDb) {
    const data = new Uint8Array(1024), hz = 24000 / 1024;
    for (let i = 0; i < 1024; i++) {
        const f = i * hz;
        let env = -60;
        for (const [fc, g, bw] of [[600, 0, 140], [1250, -6, 180], [2600, -14, 260]]) env = Math.max(env, g - ((f - fc) / bw) ** 2 * 3);
        const tilt = f > 500 ? -9 * Math.log2(f / 500) : 0;
        const ripple = -7 * (1 - Math.cos(2 * Math.PI * f / 175));
        const db = Math.max(peakDb + Math.max(env, -40) + tilt + ripple - (f < 80 ? 30 : 0), -92);
        data[i] = Math.max(0, Math.min(255, Math.round((db + 100) / 70 * 255)));
    }
    return data;
}

// Steady state after `frames` frames of 16 ms: the largest reach share around the ring.
function settle(data, { frames = 90, state = createState(), intensity } = {}) {
    const out = new Float32Array(RING.points), scratch = new Float32Array(RING.points);
    let level = 0;
    for (let f = 0; f < frames; f++) level = shape(data, voiceBins(data.length), state, 16, out, scratch, intensity);
    return { out, level, max: Math.max(...out), state };
}

test('the voice band is 0-4 kHz of the analyser', () => {
    assert.equal(voiceBins(1024, 48000), 171);
    assert.equal(voiceBins(1024, 44100), 186);
    assert.equal(voiceBins(0), 0);
});

test('silence and mic hiss leave the ring still', () => {
    for (const data of [new Uint8Array(1024), new Uint8Array(1024).fill(RING.noise)]) {
        const { out, level } = settle(data);
        assert.equal(level, 0);
        assert.ok(out.every(v => v === 0));
        assert.ok(level <= RING.silence, 'below the fade-out threshold');
    }
});

test('quiet speech moves the ring clearly; louder speech moves it further, within the reach', () => {
    const quiet = settle(speech(-64)).max, normal = settle(speech(-50)).max, loud = settle(speech(-38)).max;
    assert.ok(quiet > 0.25, `quiet speech uses a visible share of the reach (${quiet.toFixed(2)})`);
    assert.ok(normal > 0.6, `normal speech uses most of the reach (${normal.toFixed(2)})`);
    assert.ok(quiet < normal && normal < loud, 'louder is bigger');
    assert.ok(loud <= 1);
    // Loud speech peaks near the limit without the whole ring pinned to it.
    const pinned = settle(speech(-38)).out.filter(v => v > 0.99).length;
    assert.ok(pinned < RING.points / 4, `${pinned} points at the limit`);
});

test('the ring is symmetric: the same shape on opposite sides', () => {
    const { out } = settle(speech(-50));
    for (let i = 0; i < RING.points / 2; i++) assert.ok(Math.abs(out[i] - out[i + RING.points / 2]) < 1e-6, `point ${i}`);
});

test('the automatic gain lifts a quiet voice, less so straight after loud speech', () => {
    const fresh = settle(speech(-64));
    assert.ok(fresh.state.gain > 1 && fresh.state.gain <= RING.maxGain * INTENSITY + 1e-9);
    // Straight after loud speech, quiet speech is smaller than once the remembered peak has fallen.
    const afterLoud = settle(speech(-38));
    const soon = settle(speech(-64), { frames: 5, state: afterLoud.state }).max;
    const later = settle(speech(-64), { frames: 400, state: afterLoud.state }).max;
    assert.ok(soon <= later + 1e-6, `${soon.toFixed(2)} then ${later.toFixed(2)}`);
});

test('intensity is the one knob: it scales the reach and the lift', () => {
    assert.equal(reachFor(Infinity), RING.reach * INTENSITY);
    assert.equal(reachFor(Infinity, { intensity: 1.3 }), RING.reach * 1.3);
    assert.ok(settle(speech(-64), { intensity: 0.6 }).max < settle(speech(-64), { intensity: 1 }).max);
});

test('the wave stays inside the room around the avatar and is calmer under reduced motion', () => {
    assert.equal(reachFor(22), 22, 'the small window keeps it inside its 300px');
    assert.equal(reachFor(-5), 0);
    assert.equal(reachFor(Infinity, { reduced: true }), RING.reach * RING.reduced.reach);
    assert.ok(RING.reduced.easeMs > RING.easeMs);
    assert.equal(RING.reduced.echo, false);
    assert.equal(RING.reduced.rotate, false);
});

test('easing is frame-rate independent and bounded', () => {
    assert.equal(ease(0, 55), 0);
    assert.ok(Math.abs((1 - ease(16, 55)) ** 2 - (1 - ease(32, 55))) < 1e-12);
    assert.equal(ease(1000, 55), ease(100, 55), 'a long stall does not jump');
});

test('bolder look: wider reach, stronger band, edge and glow than the old ring', () => {
    assert.ok(RING.reach >= 60);
    assert.ok(RING.bandAlpha >= 0.7);
    assert.ok(RING.edgeWidth >= 3 && RING.edgeWidth <= 4);
    assert.ok(RING.glow >= 18 && RING.glow <= 24);
});

test('the canvas is sized to hold the ring at intensity 1.3, centred on the avatar', () => {
    const css = fs.readFileSync('renderer.css', 'utf8');
    const rule = css.match(/#waveform \{([^}]*)\}/)[1];
    const width = Number(rule.match(/width:\s*(\d+)px/)[1]);
    assert.equal(width, Number(rule.match(/height:\s*(\d+)px/)[1]));
    assert.ok(width / 2 >= RING.radius + RING.reach * 1.3 + RING.glowPad, `${width}px canvas`);
    assert.match(rule, /transform:\s*translate\(-50%, -50%\)/);
});

test('the page loads the ring before the renderer, and the web server serves it', () => {
    for (const page of ['index.html', 'tests/test-web.html']) {
        const html = fs.readFileSync(page, 'utf8');
        assert.ok(html.indexOf('lib/voice-ring.js') > 0 && html.indexOf('lib/voice-ring.js') < html.indexOf('renderer.js"'), page);
    }
    assert.match(fs.readFileSync('lib/web-server.js', 'utf8'), /'lib\/voice-ring\.js'/);
});

test('drawing a frame allocates nothing: the renderer keeps its arrays and uses no Path2D', () => {
    const js = fs.readFileSync('renderer.js', 'utf8');
    const draw = js.slice(js.indexOf('const draw = () => {'), js.indexOf('draw();\n\n        return () => {'));
    assert.ok(draw.length > 100);
    // (The analyser buffer is only remade if the analyser's bin count changes.)
    assert.doesNotMatch(draw, /new (Float32Array|Path2D|Array)\(|\.slice\(/);
});
