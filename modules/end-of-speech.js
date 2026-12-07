/**
 * Lightweight local energy endpointing; no additional model or idle microphone.
 * Used by Nod.ie's own local voice session and, on 16 kHz PCM, by the Sofa voice service (trailingMs 1000, noSpeechMs 4000, gapMs 100).
 * gapMs: a voiced run of 250 ms may contain quiet gaps up to this long (clipped or bursty delivery).
 */
class EndOfSpeech {
    constructor(startedAt, { trailingMs = 900, noSpeechMs = 10000, gapMs = 0 } = {}) {
        this.trailingMs = trailingMs; this.noSpeechMs = noSpeechMs; this.gapMs = gapMs;
        this.startedAt = startedAt;
        this.previousAt = startedAt;
        this.voiceMs = 0;
        this.heardSpeech = false;
        this.lastVoiceAt = startedAt;
        this.noiseFloor = 0.003;
    }
    observe(rms, now) {
        const elapsed = Math.max(0, Math.min(now - this.previousAt, 100));
        this.previousAt = now;
        const voiced = Number.isFinite(rms) && rms >= Math.max(0.012, this.noiseFloor * 3);
        if (voiced) {
            this.voiceMs += elapsed;
            this.lastVoiceAt = now;
            if (this.voiceMs >= 250) this.heardSpeech = true;
        } else {
            if (!this.heardSpeech && now - this.lastVoiceAt > this.gapMs) this.voiceMs = 0;
            if (Number.isFinite(rms) && rms >= 0) this.noiseFloor += (Math.min(rms, 0.01) - this.noiseFloor) * 0.02;
        }
        if (this.heardSpeech && now - this.lastVoiceAt >= this.trailingMs) return 'finished';
        if (!this.heardSpeech && now - this.startedAt >= this.noSpeechMs) return 'no-speech';
        return null;
    }
}
if (typeof module !== 'undefined') module.exports = { EndOfSpeech };
if (typeof window !== 'undefined') window.EndOfSpeech = EndOfSpeech;
