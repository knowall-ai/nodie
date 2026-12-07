/**
 * Output-only playback: never starts capture, reconnects voice, or resumes listening.
 * Off screen (renderer presence away) the poll does nothing at all: main holds announcements
 * until she is back (lib/announcements.js), and one already playing stops and goes back to main (interrupt()).
 */
class AnnouncementPlayer {
    constructor(renderer) { this.renderer = renderer; this.active = false; this.disposed = false; }
    busy() {
        const r = this.renderer, local = r.localVoice, playback = r.state.audioPlayback, lips = r.streamingLips;
        return r.state.isLoading || r.announcementUserSpeaking || r.isAssistantSpeaking ||
            (local && local.state !== 'idle') || Boolean(lips?.sources.size || lips?.jobs.length || lips?.ready.length) ||
            Boolean(playback?.announcementBusy?.());
    }
    away() { return Boolean(this.renderer.presence?.away); }
    start() { this.timer = setInterval(() => { void this.tick(); }, 100); }
    async tick() {
        if (this.pulling || this.active || this.disposed || this.away()) return;
        this.pulling = true;
        try {
            if (!this.item && !await window.nodie.announcementPending()) return;
            if (this.disposed) return;
            if (this.item && (Date.now() >= this.item.deadline || window.CONFIG?.ANNOUNCEMENTS_ENABLED === false)) { this.played(this.item); this.item = null; return; }
            if (this.busy() || Date.now() - (this.lastStarted ?? -Infinity) < 5000) { await window.nodie.takeAnnouncement(true); return; }
            // Reserve only a real announcement, so empty polls cannot stop auto-listening.
            this.active = true;
            const item = this.item || await window.nodie.takeAnnouncement(false);
            if (!item || this.disposed) return;
            if (item.unavailable) { this.renderer.showNotification('Announcement unavailable: speech backend could not be reached.', 'error'); return; }
            if (Date.now() >= item.deadline || window.CONFIG?.ANNOUNCEMENTS_ENABLED === false) { this.played(item); this.item = null; return; }
            if (this.away()) { this.giveBack(item, 'away'); return; }
            if (this.busy()) { this.item = item; return; }
            this.item = null; this.playing = item;
            this.url = URL.createObjectURL(new Blob([item.audio], { type: 'audio/wav' }));
            this.lastStarted = Date.now();
            const player = this.player = new Audio(this.url);
            player.muted = Boolean(this.renderer.state.speakerMuted);
            await new Promise((resolve, reject) => {
                this.complete = resolve;
                player.onended = resolve;
                player.onerror = () => reject(Error('Playback failed'));
                this.playbackTimer = setTimeout(() => reject(Error('Playback timed out')), 30000);
                Promise.resolve(player.play()).catch(reject);
            });
        } catch { if (!this.disposed) this.renderer.showNotification('Announcement unavailable: speech playback failed.', 'error'); }
        finally { if (this.playing) this.played(this.playing); this.playing = null; this.release(); this.active = false; this.pulling = false; }
    }
    release() {
        clearTimeout(this.playbackTimer);
        if (this.player) { this.player.onended = null; this.player.onerror = null; this.player.pause(); this.player.removeAttribute('src'); this.player.load(); this.player = null; }
        if (this.url) URL.revokeObjectURL(this.url);
        this.url = null; this.complete?.(); this.complete = null;
    }
    /** Tell main it is done with (played, failed or dropped), so it cannot be given back later. */
    played(item) {
        if (item?.id !== undefined) Promise.resolve(window.nodie.announcementPlayed?.(item.id)).catch(() => {});
    }
    /** Hand one back to main (held again there) instead of keeping it on the ten-second deadline. */
    giveBack(item, reason) {
        if (item?.id !== undefined) Promise.resolve(window.nodie.giveBackAnnouncement?.(item.id, reason)).catch(() => {});
    }
    /**
     * Gone off screen: stop speaking now rather than talk over whatever is showing. One cut off
     * goes back to main ('interrupted', once); one waiting here unplayed goes back too ('away').
     */
    interrupt() {
        if (this.item) { const item = this.item; this.item = null; this.giveBack(item, 'away'); }
        if (this.player) { const item = this.playing; this.playing = null; this.giveBack(item, 'interrupted'); this.release(); }
    }
    dispose() { this.disposed = true; clearInterval(this.timer); this.item = null; this.release(); }
}
window.AnnouncementPlayer = AnnouncementPlayer;
