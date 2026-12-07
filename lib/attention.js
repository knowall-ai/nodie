/**
 * Is speech for Nod.ie without her name? While she is on screen and in a conversation, yes.
 *
 * Her name, push-to-talk (Sofa's mic button) and the wake word always address her. This adds a third
 * way, on by default (Settings → Privacy, "Listen without her name while she's on screen"):
 *  - 'on-screen': presence is here (launcher here, her window visible and not minimised) and her window
 *    is full screen. Every turn from her own microphone is addressed.
 *  - 'window': here and visible, but not full screen, on the desktop (compact mode). Only a turn that
 *    starts within FOLLOW_UP_MS of her finishing a reply (given while 'on-screen' or 'window') is
 *    addressed, so a back-and-forth needs her name only once.
 *  - 'off': the setting is off, she is away or hidden, or she is in Sofa's corner / picture-in-picture
 *    (--tv or --fullscreen mode, not full screen). Her name is needed, as before.
 * Something playing (Sofa's now-playing report) always means 'not addressed': TV dialogue is not for her.
 *
 * Addressed by attention only replaces her name. It never bypasses the command parsers' guards
 * (quotes, negation, conditionals, reported speech), the intent model for screen and write actions,
 * or the recognised-speaker check, and it does not count as "said her name" for skills that
 * withhold private answers (payments' "named" mode).
 */
const FOLLOW_UP_MS = 20000;
const STATES = Object.freeze(['on-screen', 'window', 'off']);
/** Settings value: on unless explicitly turned off. */
const listenOnScreen = value => value !== false && value !== 'false';
/**
 * The attention state from the window and presence.
 * mode: the launch mode ('compact' | 'fullscreen' | 'tv'); not full screen in 'tv' or 'fullscreen'
 * mode is Sofa's screen-in-screen corner, which is never 'on-screen' or 'window'.
 */
function attentionState({ enabled = true, here = false, visible = false, fullscreen = false, mode = 'compact' } = {}) {
    if (!listenOnScreen(enabled) || !here || !visible) return 'off';
    if (fullscreen) return 'on-screen';
    return mode === 'compact' ? 'window' : 'off';
}
class Attention {
    /** state(): one of STATES, read fresh on every question. now(): ms clock (tests). */
    constructor({ state = () => 'off', now = Date.now, followUpMs = FOLLOW_UP_MS } = {}) {
        Object.assign(this, { readState: state, now, followUpMs });
        this.repliedAt = null;
    }
    state() {
        try { const value = this.readState(); return STATES.includes(value) ? value : 'off'; } catch { return 'off'; }
    }
    /** She finished (or will finish, at `at`) a reply. Opens the follow-up window only while she is visible. */
    replied(at = this.now()) {
        this.repliedAt = this.state() === 'off' ? null : at;
    }
    /** Forget the follow-up window (the conversation was cleared). */
    reset() { this.repliedAt = null; }
    /**
     * Why the current turn is addressed without her name: 'on-screen', 'follow-up' or null.
     * mediaPlaying: Sofa reports something playing; then never.
     */
    addressed({ mediaPlaying = false, at = this.now() } = {}) {
        if (mediaPlaying) return null;
        const state = this.state();
        if (state === 'on-screen') return 'on-screen';
        if (state === 'window' && this.repliedAt !== null && at - this.repliedAt <= this.followUpMs) return 'follow-up';
        return null;
    }
}
module.exports = { Attention, attentionState, listenOnScreen, FOLLOW_UP_MS, STATES };
