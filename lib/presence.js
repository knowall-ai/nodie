/**
 * Is Nod.ie on screen? Away: microphone and camera off. Here: back to whatever was on before.
 *
 * Two reasons, both owned by the main process (PresenceGate), so they survive a window reload:
 *  - the launcher: --presence=away|here, sent by a TV launcher (Sofa) through a second launch or
 *    the voice socket. Like --say, it never starts Nod.ie and never shows or focuses the window.
 *    Without a launcher (compact and --fullscreen) it stays 'here'; --background starts it 'away'.
 *  - her own window (followWindow): hidden, minimised, closed to the tray or destroyed is away.
 *    Showing or restoring it re-evaluates. A window that has not been seen yet counts as hidden.
 * She is here only when the launcher says here AND her window is visible. A launcher 'here' while
 * no window is visible is held until the window is shown (logged presence.held), so a stray
 * `presence here` on the socket can never reopen the microphone behind a hidden window.
 * The page asks for the value (`presence-get`) on load and is told on every change (`presence`).
 *
 * One gate. Anything that would open Nod.ie's microphone or camera for its own reasons
 * (curiosity, --say, enrolment, ...) asks first and does nothing on false. The Sofa voice service
 * (lib/voice-service.js) is not gated: Sofa supplies the audio from its own push-to-talk mic and
 * her devices stay closed.
 *   main process:  presenceGate.mayCapture('<source>')                 false while away; logs presence.blocked
 *                  presenceGate.guard('<source>', offScreen, handler)   audio/frame IPC: dropped while away
 *   page:          NodieRenderer.mayCapture('mic' | 'camera', '<source>')  false while away or unknown
 * Media permission requests and checks from the page are also refused while away (main.js).
 */
const VALUES = ['away', 'here'];
function validatePresence(value) {
    if (!VALUES.includes(value)) throw new Error('--presence must be away or here');
    return value;
}
function parsePresence(argv = [], additionalData) {
    if (additionalData && Object.hasOwn(additionalData, 'presence')) return validatePresence(additionalData.presence);
    const args = Array.isArray(argv) ? argv : [];
    const flags = args.map((arg, index) => ({ arg, index })).filter(({ arg }) => arg === '--presence' || (typeof arg === 'string' && arg.startsWith('--presence=')));
    if (!flags.length) return null;
    if (flags.length !== 1) throw new Error('--presence may only be supplied once');
    const { arg, index } = flags[0];
    return validatePresence(arg === '--presence' ? args[index + 1] : arg.slice('--presence='.length));
}
/**
 * Main-process presence: the launcher's reason and the window's reason; `value` is the result.
 * onChange(value, reason) runs whenever `value` changes (reason: 'launcher' | 'window').
 * The window starts hidden (fail closed) until followWindow() or setWindow(true) says otherwise.
 */
class PresenceGate {
    constructor({ onBlocked = () => {}, onDropped = () => {}, onChange = () => {}, visible = false } = {}) {
        this.launcher = 'here'; this.windowVisible = Boolean(visible);
        Object.assign(this, { onBlocked, onDropped, onChange });
        this.dropped = new Set();
    }
    get value() { return this.launcher === 'here' && this.windowVisible ? 'here' : 'away'; }
    get away() { return this.value === 'away'; }
    /** Held: the launcher says here, but no window is visible. */
    get held() { return this.launcher === 'here' && !this.windowVisible; }
    /** The launcher's reason. Returns true when the launcher's value changed. */
    set(value) {
        validatePresence(value);
        if (value === this.launcher) return false;
        this.update(() => { this.launcher = value; }, 'launcher');
        return true;
    }
    /** The window's reason (visible, not minimised). Returns true when `value` changed. */
    setWindow(visible) { return this.update(() => { this.windowVisible = Boolean(visible); }, 'window'); }
    update(change, reason) {
        const before = this.value; change();
        if (this.value === before) return false;
        if (this.value === 'here') this.dropped.clear();
        this.onChange(this.value, reason);
        return true;
    }
    /** May `source` open the microphone or camera now? False while away. */
    mayCapture(source = 'unknown') {
        if (!this.away) return true;
        this.onBlocked(String(source));
        return false;
    }
    /** Audio or a frame from the page for `source`: false (dropped) while away; reported once per source per away. */
    captureAllowed(source = 'unknown') {
        if (!this.away) return true;
        if (!this.dropped.has(source)) { this.dropped.add(source); this.onDropped(String(source)); }
        return false;
    }
    /** Wrap an IPC handler that receives audio or frames: while away it returns `offScreen` and never runs. */
    guard(source, offScreen, handler) { return (...args) => this.captureAllowed(source) ? handler(...args) : offScreen; }
}
/**
 * Derive the window's reason from a BrowserWindow: hide, minimise, close (to the tray) and destroy
 * are away; show, restore and focus re-evaluate. Occlusion (another window on top) is not reported
 * by Electron on Linux, and backgroundThrottling is off for her page, so it is not detectable here:
 * in --tv mode the launcher covers it with 'away'. Returns sync(), to re-evaluate after win.show().
 */
function followWindow(gate, win) {
    const sync = () => gate.setWindow(!win.isDestroyed() && win.isVisible() && !win.isMinimized());
    const hidden = () => gate.setWindow(false);
    // Closing her window hides it to the tray ('hide'), or destroys it when quitting ('closed').
    for (const event of ['hide', 'minimize', 'closed']) win.on(event, hidden);
    for (const event of ['show', 'restore', 'focus', 'ready-to-show']) win.on(event, sync);
    sync();
    return sync;
}
module.exports = { parsePresence, validatePresence, PresenceGate, followWindow };
