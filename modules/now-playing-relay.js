/**
 * Unmute mode: relay Sofa's validated now-playing report to the backend when the user starts
 * speaking, so the injector has it before the reply. The container cannot see the user's
 * runtime dir; this uses the existing WebSocket session channel and keeps viewing data off disk.
 */
class NowPlayingRelay {
    constructor(renderer, { now = () => Date.now() } = {}) { this.renderer = renderer; this.now = now; this.last = -Infinity; }
    event(data) {
        if (data?.type !== 'input_audio_buffer.speech_started' || this.renderer.localVoice || !window.nodie?.nowPlaying) return;
        if (this.now() - this.last < 2000) return;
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
