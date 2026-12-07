/**
 * --presence=away|here, sent by a TV launcher (Sofa) through a second launch: is Nod.ie on
 * screen? Away: microphone and camera off. Here: back to whatever was on before. Like --say,
 * it never starts Nod.ie and never shows or focuses the window.
 *
 * The main process owns the state (PresenceGate), so it survives a window reload: the page asks
 * for it (`presence-get`) on load, before it starts the microphone.
 *
 * One gate. Anything that would open Nod.ie's microphone or camera for its own reasons
 * (curiosity, --say, enrolment, ...) asks first and does nothing on false. Only --presence=here
 * (or showing her window) opens them again. The Sofa voice service (lib/voice-service.js) is not
 * gated: Sofa supplies the audio from its own push-to-talk mic and her devices stay closed.
 * --background starts her away (launch-flags initialPresence).
 *   main process:  presenceGate.mayCapture('<source>')                 false while away; logs presence.blocked
 *   page:          NodieRenderer.mayCapture('mic' | 'camera', '<source>')
 * Media permission requests from the page are also refused while away (main.js), as a backstop.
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
/** Main-process presence. Starts 'here': only an explicit --presence=away closes the gate. */
class PresenceGate {
    constructor({ onBlocked = () => {} } = {}) { this.value = 'here'; this.onBlocked = onBlocked; }
    get away() { return this.value === 'away'; }
    /** Returns true when the value changed. */
    set(value) { validatePresence(value); const changed = value !== this.value; this.value = value; return changed; }
    /** May `source` open the microphone or camera now? False while away. */
    mayCapture(source = 'unknown') {
        if (!this.away) return true;
        this.onBlocked(String(source));
        return false;
    }
}
module.exports = { parsePresence, validatePresence, PresenceGate };
