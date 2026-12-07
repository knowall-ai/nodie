/**
 * Nodie's voice ring: the orange wave around her avatar that moves when she hears or speaks
 * (drawn by renderer.js startWaveform). The shaping maths lives here so it can be tested and tuned.
 *
 * Tuning: INTENSITY is the one knob. 1 is the default, about 0.6 is calm and 1.3 is wild. It scales
 * how far the wave reaches beyond the rim and how much quiet speech is lifted. The wave never reaches
 * past the room around the avatar (the window edge in the small window, the controls row on the TV).
 *
 * How a frame is shaped:
 *   - Each analyser bin (0-255, already dB-scaled) has the mic's noise floor taken off and goes
 *     through a perceptual curve (x^0.6), so quiet speech moves the ring visibly instead of barely.
 *   - A slow automatic gain follows the recent loudest level (decaying over a few seconds, with a
 *     floor so silence and hiss are never blown up), so normal speech uses most of the reach without
 *     loud speech pinning it at the limit.
 *   - Only the voice band (up to 4 kHz) is used: spread over the whole spectrum, most of the ring sat
 *     on frequencies speech barely reaches, which is why it used to look so flat.
 *   - The radius per point walks the spectrum up and down four times around the loop, so the ring
 *     stays symmetric (bass lobes at 0 and 180 degrees), then is smoothed around the loop.
 * Everything works in place on arrays made once, so drawing allocates nothing per frame.
 */
(function (root) {
    const INTENSITY = 1;

    const RING = Object.freeze({
        intensity: INTENSITY,
        points: 120,
        radius: 125,       // the avatar rim, in CSS px at avatar scale 1 (the avatar is 250px across)
        reach: 60,         // furthest the wave goes beyond the rim at intensity 1 (it was 24)
        glowPad: 26,       // canvas kept clear beyond the wave for its glow (renderer.css sizes the
                           // canvas 460px: 2 x (125 + 78 + 26), room for intensity up to 1.3)
        voiceHz: 4000,     // the ring spans the spectrum up to here, where speech has its energy
        noise: 40,         // bin value treated as silence (about -84 dB): mic hiss does not move the wave
        curve: 0.6,        // perceptual exponent on each bin, above the noise
        floor: 0.3,        // share of the wave that follows the spectrum's shape even when quiet
        peakFloor: 0.3,    // the automatic gain never treats a level below this as "loud"
        peakDecay: 0.12,   // how fast the remembered peak level falls, per second
        headroom: 0.8,     // the automatic gain aims a level at the remembered peak at this share
        maxGain: 2.2,      // most the automatic gain lifts quiet speech
        silence: 0.03,     // a voice level below this fades the wave out
        easeMs: 55,        // time constant of the wave following the sound (lively, not jittery)
        echoMs: 260,       // the echo ring follows more slowly, so it lingers outside a falling wave
        bandAlpha: 0.7,    // fill between rim and wave
        edgeWidth: 3.5,    // the wave's edge
        glow: 20,          // the edge's glow blur, in CSS px at avatar scale 1
        echoAlpha: 0.4,    // the faint outer echo ring
        echoWidth: 2,
        // prefers-reduced-motion: a calmer ring that does not rotate and has no echo.
        reduced: Object.freeze({ reach: 0.5, easeMs: 140, echo: false, rotate: false }),
    });

    /** Perceptual lookup: byte bin value to 0..1 after the curve (made once, not per frame). */
    function curveTable(exponent = RING.curve, noise = RING.noise) {
        const table = new Float32Array(256);
        for (let i = 0; i < 256; i++) table[i] = Math.pow(Math.max(0, (i - noise) / (255 - noise)), exponent);
        return table;
    }

    function createState() {
        return { peak: RING.peakFloor, table: curveTable(), level: 0, gain: 1 };
    }

    /** How many analyser bins cover the voice (0 Hz to RING.voiceHz). */
    function voiceBins(binCount, sampleRate = 48000) {
        if (!binCount) return 0;
        return Math.max(8, Math.min(binCount, Math.round(binCount * RING.voiceHz / (sampleRate / 2))));
    }

    /** Frame-rate-independent easing factor for a time constant. */
    function ease(dtMs, timeConstantMs) {
        return 1 - Math.exp(-Math.min(Math.max(dtMs, 0), 100) / timeConstantMs);
    }

    /** How far the wave may reach beyond the rim, in CSS px at avatar scale 1. */
    function reachFor(roomPx, { intensity = RING.intensity, reduced = false } = {}) {
        const wanted = RING.reach * intensity * (reduced ? RING.reduced.reach : 1);
        return Math.max(0, Math.min(wanted, Number.isFinite(roomPx) ? roomPx : wanted));
    }

    /**
     * Fill `out` (Float32Array of RING.points) with each point's reach as a 0..1 share, from the
     * analyser bytes in `data` (only the first `bins`, from voiceBins).
     * `scratch` is a second array of the same length. Returns the voice level (0..1) for the fade.
     */
    function shape(data, bins, state, dtMs, out, scratch, intensity = RING.intensity) {
        const n = out.length, table = state.table;
        if (!bins) { out.fill(0); state.level = 0; return 0; }
        const quarter = n / 4;
        // Each point of a quarter takes the loudest bin in its slice of the voice band (a harmonic,
        // not whatever bin a point happens to land on between them).
        let sum = 0;
        for (let s = 0; s < quarter; s++) {
            const from = Math.floor(s * bins / quarter), to = Math.max(from + 1, Math.floor((s + 1) * bins / quarter));
            let v = 0;
            for (let b = from; b < to; b++) if (table[data[b]] > v) v = table[data[b]];
            scratch[s] = v; sum += v;
        }
        const level = sum / quarter;
        // Remember the recent loudest level, letting it fall slowly; never below the floor.
        state.peak = Math.max(level, state.peak - RING.peakDecay * Math.min(Math.max(dtMs, 0), 100) / 1000, RING.peakFloor);
        const gain = Math.min(RING.maxGain, RING.headroom / state.peak) * intensity;
        const envelope = Math.min(1, level * gain);
        state.level = envelope; state.gain = gain;
        // The spectrum's shape, lifted by how loud the voice is now against the recent peak.
        const lift = (RING.floor + (1 - RING.floor) * envelope) * Math.pow(gain, 0.7);
        for (let s = 0; s < quarter; s++) scratch[s] = Math.min(1, scratch[s] * lift);
        // Up and down the voice band four times around the loop.
        for (let i = 0; i < n; i++) {
            const seg = Math.floor(i / quarter) % 4, pos = i % quarter;
            out[i] = scratch[seg % 2 === 0 ? pos : quarter - 1 - pos];
        }
        // Smooth around the loop: two passes of a 5-point average.
        for (let pass = 0; pass < 2; pass++) {
            scratch.set(out);
            for (let i = 0; i < n; i++) {
                let total = 0;
                for (let k = -2; k <= 2; k++) total += scratch[(i + k + n) % n];
                out[i] = total / 5;
            }
        }
        return envelope;
    }

    const api = { RING, INTENSITY, curveTable, voiceBins, createState, ease, reachFor, shape };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (root) root.NodieVoiceRing = api;
})(typeof window !== 'undefined' ? window : globalThis);
