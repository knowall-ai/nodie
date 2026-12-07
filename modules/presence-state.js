/**
 * Microphone and camera while Nod.ie is off screen (--presence, from the TV launcher).
 * setAway(): remember what is on, then turn both off. setHere(): turn back on only what was on.
 * Repeats are ignored.
 *
 * While away nothing reopens the microphone or camera except setHere():
 *  - mayCapture(kind, source): the single gate. False while away; callers do nothing on false.
 *  - remember(kind): an automatic start that was due (for example local voice finishing its
 *    start-up after `away` arrived) is turned on by setHere() instead of now.
 *  - userToggle(kind): a user who switches the mic or camera while away changes what setHere()
 *    turns on, not the device itself. Returns the new choice, or null when not away.
 * target: { micOn(), micOff(), micRestore(), cameraOn(), cameraOff(), cameraRestore(), blocked?(kind, source) }
 */
class PresenceState {
    constructor(target) { this.target = target; this.saved = null; }
    get away() { return this.saved !== null; }
    setAway() {
        if (this.saved) return false;
        const t = this.target;
        this.saved = { mic: Boolean(t.micOn()), camera: Boolean(t.cameraOn()) };
        // A start in flight reads as on (micOn/cameraOn include 'starting'); a start not yet begun
        // is refused by mayCapture() or deferred with remember().
        if (this.saved.mic) t.micOff();
        if (this.saved.camera) t.cameraOff();
        return true;
    }
    setHere() {
        const saved = this.saved;
        if (!saved) return false;
        this.saved = null;
        if (saved.mic && !this.target.micOn()) this.target.micRestore();
        if (saved.camera && !this.target.cameraOn()) this.target.cameraRestore();
        return true;
    }
    mayCapture(kind, source = 'unknown') {
        if (!this.saved) return true;
        this.target.blocked?.(kind, source);
        return false;
    }
    remember(kind) { if (this.saved && kind in this.saved) this.saved[kind] = true; }
    userToggle(kind) {
        if (!this.saved || !(kind in this.saved)) return null;
        this.saved[kind] = !this.saved[kind];
        return this.saved[kind];
    }
}
if (typeof window !== 'undefined') window.PresenceState = PresenceState;
if (typeof module !== 'undefined') module.exports = { PresenceState };
