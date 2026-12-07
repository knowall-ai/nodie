/**
 * Unmute mode: the desktop exemption ("Can hear money" on Nodie's own desktop window) is bound to that
 * window's own conversation, not to global state. Each time the desktop window connects to the voice
 * service it asks main for a fresh random token (IPC) and sends it in its session.update
 * (nodie_desktop); the backend keeps it per websocket session and publishes it with that session's turn
 * (NODIE_HA_TURN.desktop); the Lightning bridge forwards it. Main grants the exemption only when it
 * equals the current token. A reconnect rotates it, so an older one stops working. Never logged.
 */
const crypto = require('node:crypto');
const TOKEN = /^[0-9a-f]{64}$/;
function createDesktopToken({ random = () => crypto.randomBytes(32).toString('hex') } = {}) {
    let current = null;
    return Object.freeze({
        /** A new token for this connection; the previous one stops matching. */
        issue() { current = random(); return current; },
        clear() { current = null; },
        matches(token) {
            if (!current || typeof token !== 'string' || !TOKEN.test(token)) return false;
            return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(current));
        }
    });
}
/**
 * main.js's endpoint context: desktop only for the desktop window's own conversation (its token, while
 * it is in a voice conversation); voices only from this question's own audio (lib/lightning.js).
 * desktopActive(): compact launch mode and a conversation open. read() → { observations, gaps }.
 */
function createTurnContext({ desktopActive, token, read, awaitVoices = require('./lightning').awaitTurnVoices }) {
    return async turn => ({ desktop: Boolean(desktopActive()) && token.matches(turn?.desktop), ...await awaitVoices(read, turn?.audio) });
}
module.exports = { createDesktopToken, createTurnContext, DESKTOP_TOKEN: TOKEN };
