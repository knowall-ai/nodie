/**
 * Unmute mode saves its on-screen transcript to conversations/local.json (modules/streaming-transcript.js
 * → main 'transcript-save'), and local voice later reads that file as history. A reply that followed a
 * lightning_summary answer with figures must not be kept there: it is saved as the same placeholder
 * local voice uses (lib/lightning.js HISTORY_PLACEHOLDER).
 *
 * Nodie itself served that answer (lib/lightning-endpoint.js calls answered()), so no backend event is
 * needed. The reply's user turn is saved after the answer (when she starts speaking), then the reply
 * itself, checkpointed under one id while it streams. So: after an answer, every assistant turn saved
 * is replaced (and remembered by id, for its later checkpoints and re-saves) until a user turn is saved
 * after one was replaced, or WINDOW_MS has passed with none.
 */
const { HISTORY_PLACEHOLDER } = require('./lightning');
const WINDOW_MS = 60000, MAX_IDS = 50;

function createTranscriptRedactor({ now = Date.now } = {}) {
    let pendingAt = null, replaced = false;
    const ids = [];
    return {
        /** A lightning_summary answer with figures was just given. */
        answered() { pendingAt = now(); replaced = false; },
        /** The transcript turn to save: unchanged, or the placeholder for a reply with figures. */
        redact(turn) {
            if (!turn || typeof turn !== 'object') return turn;
            if (pendingAt !== null && now() - pendingAt > WINDOW_MS && !replaced) pendingAt = null;
            if (turn.role === 'user') { if (replaced) { pendingAt = null; replaced = false; } return turn; }
            if (turn.role !== 'assistant') return turn;
            if (ids.includes(turn.id) || pendingAt !== null) {
                if (!ids.includes(turn.id)) { ids.push(turn.id); if (ids.length > MAX_IDS) ids.shift(); }
                replaced = true;
                const { words, ...rest } = turn;
                return { ...rest, content: HISTORY_PLACEHOLDER };
            }
            return turn;
        }
    };
}

module.exports = { createTranscriptRedactor, WINDOW_MS };
