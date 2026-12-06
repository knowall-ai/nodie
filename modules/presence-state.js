/**
 * Microphone and camera while Nod.ie is off screen (--presence, from the TV launcher).
 * away(): remember what is on, then turn it off. here(): turn back on only what away() turned
 * off. Repeats are ignored. A user who switches the mic or camera while away has decided:
 * here() then leaves that one alone.
 * target: { micOn(), micOff(), micRestore(), cameraOn(), cameraOff(), cameraRestore() }
 */
class PresenceState {
    constructor(target) { this.target = target; this.saved = null; }
    get away() { return this.saved !== null; }
    setAway() {
        if (this.saved) return false;
        const t = this.target;
        this.saved = { mic: Boolean(t.micOn()), camera: Boolean(t.cameraOn()) };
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
    userChangedMic() { if (this.saved) this.saved.mic = false; }
    userChangedCamera() { if (this.saved) this.saved.camera = false; }
}
if (typeof window !== 'undefined') window.PresenceState = PresenceState;
if (typeof module !== 'undefined') module.exports = { PresenceState };
