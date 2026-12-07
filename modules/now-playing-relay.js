/**
 * Unmute mode: relay Sofa's validated now-playing report to the backend when the user starts
 * speaking, so the injector has it before the reply, and refresh it on any session event once it
 * is REFRESH_MS old, so the backend audio gate knows whether media is playing (the backend ignores
 * reports older than 90 s). The container cannot see the user's runtime dir; this uses the
 * existing WebSocket session channel and keeps viewing data off disk.
 */
const SPEECH_THROTTLE_MS = 2000, REFRESH_MS = 20000;
class NowPlayingRelay {
    constructor(renderer, { now = () => Date.now() } = {}) { this.renderer = renderer; this.now = now; this.last = -Infinity; }
    event(data) {
        if (!data?.type || this.renderer.localVoice || !window.nodie?.nowPlaying) return;
        const age = this.now() - this.last;
        if (age < (data.type === 'input_audio_buffer.speech_started' ? SPEECH_THROTTLE_MS : REFRESH_MS)) return;
        this.last = this.now();
        return this.relay();
    }
    async relay() {
        let report = null;
        try { report = await window.nodie.nowPlaying(); } catch { report = null; }
        // An explicit unavailable marker replaces any earlier report in the backend.
        const json = JSON.stringify(report || { state: 'unavailable' });
        if (json.length > 6000) return;
        this.renderer.state.wsHandler?.send({ type: 'session.update', session: { allow_recording: false, now_playing: json } });
    }
}
if (typeof window !== 'undefined') window.NowPlayingRelay = NowPlayingRelay;
if (typeof module !== 'undefined') module.exports = NowPlayingRelay;
