/**
 * --presence=away|here, sent by a TV launcher (Sofa) through a second launch: is Nod.ie on
 * screen? Away: microphone and camera off. Here: back to whatever was on before. Like --say,
 * it never starts Nod.ie and never shows or focuses the window.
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
module.exports = { parsePresence, validatePresence };
