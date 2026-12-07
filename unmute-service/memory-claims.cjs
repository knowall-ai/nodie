/**
 * Honest memory claims. Nod.ie may say she has remembered, saved or noted something only when a
 * memory write actually succeeded on this turn. The model sometimes promises ("I'll remember that
 * one of your favourite films is The Matrix") before, or instead of, a write; nothing then exists
 * to find later. This drops such sentences in code and says plainly what happened instead.
 *
 * Used by local voice (lib/local-voice.js), which has no memory-write tool, so every such claim is
 * replaced. Unmute mode applies the same rule to the streamed reply in its generated llm_utils.py
 * (unmute-service/prepare-backend.py, MEMORY_CLAIM_PATTERNS there mirrors CLAIMS here).
 */
// A first-person promise or report of a memory write. Recall ("I remember you said…"), questions
// ("Shall I remember that?") and negations ("I haven't saved that") are not claims.
const CLAIMS = [
    /\bI(?:'|’)?ll\s+(?:always\s+)?(?:remember|memori[sz]e|keep\s+(?:that|this|it)\s+in\s+mind|make\s+a\s+note|note\s+(?:that|this|it)|save|store|write\s+(?:that|this|it)\s+down|add\s+(?:that|this|it)\s+to\s+(?:my\s+)?memor)/i,
    /\bI\s+will\s+(?:always\s+)?(?:remember|memori[sz]e|keep\s+(?:that|this|it)\s+in\s+mind|make\s+a\s+note|note\s+(?:that|this|it)|save|store)/i,
    /\bI(?:'|’)?m\s+going\s+to\s+(?:remember|save|store|note|make\s+a\s+note)/i,
    /\bI(?:'|’)?ve\s+(?:now\s+)?(?:remembered|saved|stored|noted|memori[sz]ed|made\s+a\s+note|written\s+(?:that|this|it)\s+down|added\s+(?:that|this|it)\s+to\s+(?:my\s+)?memor)/i,
    /\bI\s+have\s+(?:now\s+)?(?:remembered|saved|stored|noted|memori[sz]ed|made\s+a\s+note|added\s+(?:that|this|it)\s+to\s+(?:my\s+)?memor)/i,
    /(?<!n(?:'|’)t\s)(?<!not\s)(?<!never\s)\b(?:saved|stored|noted)\s+(?:that|this|it)\b/i,
    /^\s*(?:got\s+it[,.!]?\s+)?(?:noted|saved)\s*[.!]/i,
    /\b(?:it(?:'|’)?s|that(?:'|’)?s)\s+(?:now\s+)?(?:saved|stored|noted|in\s+my\s+memory)\b/i
];
const claimsMemoryWrite = sentence => typeof sentence === 'string' && CLAIMS.some(pattern => pattern.test(sentence));
const sentences = text => String(text).split(/(?<=[.!?])\s+/).filter(part => part.trim());

const NOT_SAVED_LINE = "I haven't saved that to my memory.";
const CANNOT_SAVE_LINE = "I can't save new memories in this mode, so I won't be able to keep that for later.";

/**
 * The reply with unconfirmed memory-write claims removed. saved: a write succeeded this turn (then
 * the reply is unchanged). canSave: this mode has a memory-write tool at all; decides the plain line
 * that replaces the claims. Returns { reply, changed }.
 */
function honestReply(reply, { saved = false, canSave = false } = {}) {
    if (saved || typeof reply !== 'string') return { reply, changed: false };
    const parts = sentences(reply);
    const kept = parts.filter(part => !claimsMemoryWrite(part));
    if (kept.length === parts.length) return { reply, changed: false };
    const line = canSave ? NOT_SAVED_LINE : CANNOT_SAVE_LINE;
    return { reply: [...kept, line].join(' ').trim(), changed: true };
}

module.exports = { CLAIMS, claimsMemoryWrite, honestReply, NOT_SAVED_LINE, CANNOT_SAVE_LINE };
