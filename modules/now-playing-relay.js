/**
 * Unmute mode: relay Sofa's validated now-playing report to the backend when the user starts
 * speaking, so the injector has it before the reply, and refresh it on any session event once it
 * is REFRESH_MS old, so the backend audio gate knows whether media is playing (the backend ignores
 * reports older than 90 s). The container cannot see the user's runtime dir; this uses the
 * existing WebSocket session channel and keeps viewing data off disk.
 * refresh() relays now, regardless of the throttle: on connecting and on coming back on screen, so her
 * unprompted greeting knows what the TV shows (unmute-service/opener_context.py), and before a curiosity turn.
 * Each relay also carries the local clock as a fixed-form line, e.g. "Sunday 13:15 (afternoon)".
 */
const SPEECH_THROTTLE_MS = 2000, REFRESH_MS = 5000;
const PART_OF_DAY = hour => hour < 5 ? 'night' : hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : hour < 22 ? 'evening' : 'night';
/** The local clock for the backend: weekday, 24-hour time and part of day; nothing else. */
function localTime(at = new Date()) {
    const weekday = new Intl.DateTimeFormat('en-GB', { weekday: 'long' }).format(at);
    const pad = n => String(n).padStart(2, '0');
    return `${weekday} ${pad(at.getHours())}:${pad(at.getMinutes())} (${PART_OF_DAY(at.getHours())})`;
}
class NowPlayingRelay {
    constructor(renderer, { now = () => Date.now() } = {}) { this.renderer = renderer; this.now = now; this.last = -Infinity; }
    event(data) {
        if (!data?.type || this.renderer.localVoice || !window.nodie?.nowPlaying) return;
        const age = this.now() - this.last;
        if (age < (data.type === 'input_audio_buffer.speech_started' ? SPEECH_THROTTLE_MS : REFRESH_MS)) return;
        this.last = this.now();
        return this.relay();
    }
    refresh() {
        if (this.renderer.localVoice || !window.nodie?.nowPlaying) return;
        this.last = this.now();
        return this.relay();
    }
    async relay() {
        let report = null;
        try { report = await window.nodie.nowPlaying(); } catch { report = null; }
        // An explicit unavailable marker replaces any earlier report in the backend.
        const json = JSON.stringify(report || { state: 'unavailable' });
        if (json.length > 6000) return;
        this.renderer.state.wsHandler?.send({ type: 'session.update', session: { allow_recording: false, now_playing: json, nodie_local_time: localTime(new Date(this.now())) } });
    }
}
if (typeof window !== 'undefined') window.NowPlayingRelay = NowPlayingRelay;
if (typeof module !== 'undefined') { module.exports = NowPlayingRelay; module.exports.localTime = localTime; }
