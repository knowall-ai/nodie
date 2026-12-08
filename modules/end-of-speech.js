/**
 * Lightweight local energy endpointing; no additional model or idle microphone.
 * Used by Nod.ie's own local voice session and, on 16 kHz PCM, by the Sofa voice service (trailingMs 1000, noSpeechMs 4000, gapMs 100).
 * gapMs: a voiced run of 250 ms may contain quiet gaps up to this long (clipped or bursty delivery).
 * minVoiced: the quietest level that can count as voiced (0.012 for a room mic; lower for a quiet line whose
 * speaker level is known, such as Sofa's echo-cancelled mic after the wake phrase). noiseFloor: a starting floor
 * measured before listening began (the ambient line), instead of a guess.
 */
/** Words a request is not finished on ("search Netflix for", "play the"): a pause after one is not the end. */
const DANGLING = new Set(['for', 'to', 'about', 'with', 'called', 'named', 'the', 'a', 'an', 'my', 'and', 'or', 'of', 'from', 'search', 'find']);
function endsDangling(text) {
    const words = String(text || '').toLowerCase().replace(/[^\p{L}\p{N}'\s]+/gu, ' ').trim().split(/\s+/).filter(Boolean);
    return words.length > 0 && DANGLING.has(words[words.length - 1]);
}
class EndOfSpeech {
    constructor(startedAt, { trailingMs = 900, noSpeechMs = 10000, gapMs = 0, minVoiced = 0.012, noiseFloor = 0.003 } = {}) {
        this.trailingMs = trailingMs; this.noSpeechMs = noSpeechMs; this.gapMs = gapMs; this.minVoiced = minVoiced;
        this.startedAt = startedAt;
        this.previousAt = startedAt;
        this.voiceMs = 0;
        this.heardSpeech = false;
        this.lastVoiceAt = startedAt;
        this.noiseFloor = noiseFloor;
    }
    observe(rms, now) {
        const elapsed = Math.max(0, Math.min(now - this.previousAt, 100));
        this.previousAt = now;
        const voiced = Number.isFinite(rms) && rms >= Math.max(this.minVoiced, this.noiseFloor * 3);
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
if (typeof module !== 'undefined') module.exports = { EndOfSpeech, endsDangling };
if (typeof window !== 'undefined') window.EndOfSpeech = EndOfSpeech;
