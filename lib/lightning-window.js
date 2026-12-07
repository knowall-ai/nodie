/**
 * Unmute mode: Lightning amounts are decided only for turns from Nodie's OWN window's connection to the
 * voice service (desktop or TV layout). Each time that window connects it asks main for a fresh random
 * token (IPC) and sends it in its session.update (nodie_window); the backend keeps it per websocket
 * session and publishes it with that session's turn (NODIE_HA_TURN.window); the Lightning bridge forwards it.
 *
 * Main checks it against the current token (constant time). Only a matching turn can use
 *  - the desktop exemption (compact launch mode, a conversation open), and
 *  - the voice rule: Nodie's live speaker recognition runs on her own window's audio, on that connection's
 *    audio clock, so another client's question (the web page, say) can never borrow it.
 * No token or a mismatch (another client, or a connection since replaced): nobody is recognised.
 * A reconnect rotates the token. Never logged.
 */
const crypto = require('node:crypto');
const TOKEN = /^[0-9a-f]{64}$/;
function createWindowToken({ random = () => crypto.randomBytes(32).toString('hex') } = {}) {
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
 * main.js's endpoint context. desktopActive(): compact launch mode and a conversation open.
 * read() → { observations, gaps } from lib/live-speakers.js (her own window's audio).
 */
function createTurnContext({ desktopActive, token, read, awaitVoices = require('./lightning').awaitTurnVoices }) {
    return async turn => {
        if (!token.matches(turn?.window)) return { desktop: false, recognised: false, voices: [], reason: 'other-connection' };
        return { desktop: Boolean(desktopActive()), ...await awaitVoices(read, turn.audio) };
    };
}
module.exports = { createWindowToken, createTurnContext, WINDOW_TOKEN: TOKEN };
