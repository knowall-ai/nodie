/**
 * Camera on whenever Nod.ie is on screen, the way her microphone is (Settings → Privacy →
 * "Camera on when Nodie is on screen", CAMERA_ON_SCREEN, on by default; Off is the old behaviour:
 * the camera stays off until the camera button turns it on).
 *
 * On screen: presence 'here' (lib/presence.js) and not Sofa's screen-in-screen corner. The
 * microphone stays on in the corner; the camera, stricter, goes off there and comes back when she
 * is full screen again. Off screen, PresenceState (modules/presence-state.js) turns every device
 * off as before, and nothing here may reopen it (the camera's own presence gate still applies).
 *
 * A camera this turns on works as one the person turns on (modules/avatar-controls.js): pictures go
 * to the conversation model, so she can see the room. A scene snapshot pauses her tools for the
 * session (unmute-service/prepare-backend.py `_scene_tools_blocked`); her activity log and curiosity
 * stay off for it. If its stream ends while she is still on screen, it is reopened a few times.
 *
 * The person's choice wins for the visit: switching the camera off by hand (or while she is away)
 * keeps it off until she next comes on screen. A camera that cannot be opened is not retried
 * until then either.
 *
 * target: { enabled(), here(), corner(), cameraOn(), cameraAuto(), startAuto(), stop() }
 *   cameraOn(): open or opening; cameraAuto(): the open camera was started here, by her, not by the person.
 */
class CameraDefault {
    /** Reopens after its stream ends in one visit, so a device reset does not leave her without a camera. */
    static MAX_REOPENS = 3;
    constructor(target) { this.target = target; this.visiting = false; this.userOff = false; this.offWhileAway = false; this.failed = false; this.reopens = 0; this.generation = 0; }
    /** Should the camera be on now, by default? */
    get wanted() {
        const t = this.target;
        return Boolean(this.visiting && !this.userOff && !this.failed && t.enabled() && t.here() && !t.corner());
    }
    /** Turn the default camera on or off to match. Returns 'on', 'off' or null (nothing to do). */
    evaluate() {
        const t = this.target;
        if (this.wanted) {
            if (t.cameraOn()) return null;
            t.startAuto(); return 'on';
        }
        // Only a camera this started is turned off: one the person switched on stays theirs.
        if (t.cameraOn() && t.cameraAuto()) { t.stop(); return 'off'; }
        return null;
    }
    /** She is on screen (presence here). A new visit starts afresh, keeping a choice made while away. */
    arrive() {
        if (!this.visiting) { this.visiting = true; this.userOff = this.offWhileAway; this.offWhileAway = false; this.failed = false; this.reopens = 0; }
        return this.evaluate();
    }
    /** She is off screen: the visit is over. PresenceState has already turned the camera off. */
    leave() { this.visiting = false; this.offWhileAway = false; this.generation++; }
    /** The person switched the camera on or off (button, remote or shortcut). */
    userSwitched(on) {
        this.generation++; // a reopen already waiting is cancelled: the person has taken over the camera
        if (!this.visiting) { this.offWhileAway = !on; return; }
        this.userOff = !on;
    }
    /** Its stream ended (the device went or was reset) while she is on screen: reopen it after a short wait. */
    streamLost() {
        if (!this.wanted || this.reopens >= CameraDefault.MAX_REOPENS) return;
        this.reopens++;
        const generation = this.generation;
        this.target.retryLater(() => { if (generation === this.generation) this.evaluate(); });
    }
    /** The default camera could not be opened (no camera, in use, refused): not retried this visit. */
    startFailed() { this.failed = true; }
}
if (typeof window !== 'undefined') window.CameraDefault = CameraDefault;
if (typeof module !== 'undefined') module.exports = { CameraDefault };
