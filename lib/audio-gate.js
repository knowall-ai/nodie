/**
 * Audio gate helpers on the Nod.ie side.
 * - Unmute mode: the backend (unmute-service/audio_gate.py) decides which speech becomes a turn and
 *   emits a text-free `nodie.turn` event; turnLogFields() validates it for the local jsonl log.
 * - Local mode (Whisper + Ollama): localTurnGate() applies the same addressing rule while Sofa
 *   reports media playing, and repeatsPrevious() catches a reply identical to the previous one.
 * Keep the name pattern and thresholds in step with audio_gate.py.
 */
const NAME = /\b(?:nod[.\-_ ]?ie|nodey|nodee|nody|noddy|noddie|nodi|no[ -]dee|nordie|nordy)\b/i;
const FOLLOW_UP_MEDIA_MS = 5000, FOLLOW_UP_MEDIA_AFTER_QUESTION_MS = 10000;
// Local mode decides after recording and transcription, so allow for that before the window closes.
const LOCAL_CAPTURE_SLACK_MS = 8000, SPOKEN_MS_PER_WORD = 400;
const REPEAT_MIN_WORDS = 4;
const REPEAT_FALLBACK = 'Sorry, was that for me?';
// The model replies with this sentinel when speech was clearly not meant for her (SYSTEM-PROMPT.md).
const SILENT = /^\W*silen(?:t|ce)\W*$/i, SILENT_MARKER = /^\s*[<[(*{]+\s*silen(?:t|ce)\s*[>\])*}]/i;
const OUTCOMES = ['replied', 'gated', 'merged', 'silent'];
const REASONS = ['addressed', 'follow-up', 'push-to-talk', 'interruption', 'merged', 'open', 'media-unaddressed', 'monologue'];

const addressed = text => typeof text === 'string' && NAME.test(text);
const words = text => (typeof text === 'string' ? text.toLowerCase().match(/[a-z0-9']+/g) : null) || [];

/** Local mode: while media plays, only addressed speech or a quick reply to Nodie becomes a turn. */
function localTurnGate({ text, mediaPlaying, lastReply = null, now = Date.now() }) {
    if (addressed(text)) return { accept: true, reason: 'addressed' };
    if (!mediaPlaying) return { accept: true, reason: 'open' };
    const window = lastReply?.asked ? FOLLOW_UP_MEDIA_AFTER_QUESTION_MS : FOLLOW_UP_MEDIA_MS;
    if (lastReply && now - lastReply.at <= window + LOCAL_CAPTURE_SLACK_MS) return { accept: true, reason: 'follow-up' };
    return { accept: false, reason: 'media-unaddressed' };
}

/** When her local reply will roughly have finished playing, and whether it asked something. */
const replyEnd = (reply, now = Date.now()) => ({ at: now + words(reply).length * SPOKEN_MS_PER_WORD, asked: /\?\s*$/.test(reply || '') });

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

module.exports = { NAME, REPEAT_FALLBACK, addressed, isSilentReply, localTurnGate, replyEnd, repeatsPrevious, turnLogFields };
