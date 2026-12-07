/**
 * Audio gate helpers on the Nod.ie side.
 * - Unmute mode: the backend (unmute-service/audio_gate.py) decides which speech becomes a turn and
 *   emits a text-free `nodie.turn` event; turnLogFields() validates it for the local jsonl log.
 * - Local mode (Whisper + Ollama): localTurnGate() applies the same addressing rule while Sofa
 *   reports media playing, and repeatsPrevious() catches a reply identical to the previous one.
 * Keep the name pattern and thresholds in step with audio_gate.py.
 */
const NAME = /\b(?:nod[.\-_ ]?ie|nodey|nodee|nody|noddy|noddie|nodi|no[ -]dee|nordie|nordy|notey|noty|notie|nodia|knowdy)\b/i;
// Variants that are also ordinary words count only at the start (then a pause or the end) or as an
// end-of-sentence vocative (", naughty?"), so "nobody" or "you're so naughty" do not.
const WEAK_NAME = '(?:node[ -]?e|no[ -]d|naughty|nerdy)';
const WEAK_START = new RegExp(`^\\W*(?:(?:hey|hi|ok|okay|oi)\\W+)?${WEAK_NAME}(?:\\s*[,!?.:;]|\\s*$)`, 'i');
const WEAK_END = new RegExp(`,\\s*${WEAK_NAME}\\W*$`, 'i');
const FOLLOW_UP_MEDIA_MS = 5000, FOLLOW_UP_MEDIA_AFTER_QUESTION_MS = 10000;
// A real follow-up is short (FOLLOW_UP_MEDIA_MAX_SEC in audio_gate.py, at about 400 ms a word).
const FOLLOW_UP_MEDIA_MAX_WORDS = 30;
// Local mode decides after recording and transcription, so allow for that before the window closes.
const LOCAL_CAPTURE_SLACK_MS = 8000, SPOKEN_MS_PER_WORD = 400;
const REPEAT_MIN_WORDS = 4;
const REPEAT_FALLBACK = 'Sorry, was that for me?';
const ADDRESSED_FALLBACK = "Sorry, I didn't catch that.";
const ADDRESSED_NUDGE = '\nThe latest speech was said to you by name, so it is for you: answer it in your own words. Do not reply <silent>.';
const ASKS_REPEAT = /\b(?:again|repeat|pardon|come again|what did you say|say that)\b/i;
const CLARIFICATIONS = ['was that for me', 'sorry was that for me'];
// Answering one of these opens the follow-up window while media plays.
const OPENS_FOLLOW_UP = ['addressed', 'push-to-talk', 'interruption'];
// The model replies with this sentinel when speech was clearly not meant for her (SYSTEM-PROMPT.md).
const SILENT = /^\W*silen(?:t|ce)\W*$/i, SILENT_MARKER = /^\s*[<[(*{]+\s*\/?\s*silen(?:t|ce)\s*\/?\s*[>\])*}]/i;
const SILENT_ANYWHERE = /\s*[<[(*{]+\s*\/?\s*silen(?:t|ce)\s*\/?\s*[>\])*}]+/gi;
const OUTCOMES = ['replied', 'gated', 'merged', 'silent'];
const REASONS = ['addressed', 'follow-up', 'push-to-talk', 'interruption', 'merged', 'open', 'media-unaddressed', 'monologue'];

const addressed = text => typeof text === 'string' && (NAME.test(text) || WEAK_START.test(text) || WEAK_END.test(text));
const words = text => (typeof text === 'string' ? text.toLowerCase().match(/[a-z0-9']+/g) : null) || [];
const asksRepeat = text => typeof text === 'string' && ASKS_REPEAT.test(text);
const isClarification = text => CLARIFICATIONS.includes(words(text).join(' '));

/**
 * Local mode: push-to-talk and addressed speech always become a turn; while media plays, otherwise
 * only a short, quick reply to her answer to someone who addressed her (never to a follow-up or to
 * her "Was that for me?").
 */
function localTurnGate({ text, mediaPlaying, lastReply = null, now = Date.now(), pushToTalk = false }) {
    if (pushToTalk) return { accept: true, reason: 'push-to-talk' };
    if (addressed(text)) return { accept: true, reason: 'addressed' };
    if (!mediaPlaying) return { accept: true, reason: 'open' };
    const window = lastReply?.asked ? FOLLOW_UP_MEDIA_AFTER_QUESTION_MS : FOLLOW_UP_MEDIA_MS;
    if (lastReply?.opens && now - lastReply.at <= window + LOCAL_CAPTURE_SLACK_MS && words(text).length <= FOLLOW_UP_MEDIA_MAX_WORDS) return { accept: true, reason: 'follow-up' };
    return { accept: false, reason: 'media-unaddressed' };
}

/** When her local reply will roughly have finished playing, whether it asked something, and whether
 *  it opens the follow-up window (it answered someone who addressed her; not a clarification). */
function replyEnd(reply, now = Date.now(), reason = 'addressed') {
    const clarifying = isClarification(reply);
    return { at: now + words(reply).length * SPOKEN_MS_PER_WORD, asked: !clarifying && /\?\s*$/.test(reply || ''), opens: !clarifying && OPENS_FOLLOW_UP.includes(reason) };
}

/** A sentinel in the middle of a reply ("Okay. <silent>") is never spoken. */
const stripSentinel = reply => typeof reply === 'string' ? reply.replace(SILENT_ANYWHERE, '').trim() : reply;

/** The reply is the "not for me" sentinel (<silent>, [silent], or the bare word as the whole reply). */
const isSilentReply = reply => typeof reply === 'string' && (SILENT.test(reply) || SILENT_MARKER.test(reply));

/** Same words as the previous reply, ignoring case and punctuation. */
function repeatsPrevious(reply, previous) {
    const a = words(reply), b = words(previous);
    return b.length >= REPEAT_MIN_WORDS && a.length === b.length && a.every((w, i) => w === b[i]);
}

/** Text-free fields for the diagnostic log, or null if the event is malformed. */
function turnLogFields(event) {
    if (!event || typeof event !== 'object' || !OUTCOMES.includes(event.outcome) || !REASONS.includes(event.reason)) return null;
    const count = (v, max) => (Number.isInteger(v) && v >= 0 && v <= max ? v : undefined);
    const fields = { status: event.outcome, code: event.reason, interrupted: event.interrupted === true, tool: event.tool === true };
    const latency = count(event.latency_ms, 600000), words = count(event.words, 100000), duration = count(event.duration_ms, 3600000);
    if (latency !== undefined) fields.latencyMs = latency;
    if (words !== undefined) fields.count = words;
    if (duration !== undefined) fields.durationMs = duration;
    return fields;
}

module.exports = { NAME, REPEAT_FALLBACK, ADDRESSED_FALLBACK, ADDRESSED_NUDGE, addressed, asksRepeat, isClarification, isSilentReply, localTurnGate, replyEnd, repeatsPrevious, stripSentinel, turnLogFields };
