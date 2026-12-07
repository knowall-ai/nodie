/**
 * Honest actions: a reply must not say an action is happening or done ("Sure, opening YouTube on the TV.",
 * "I've turned the lights off.", "Done.") unless a tool in the same turn actually did it.
 *
 * claimsAction(text) finds such a claim in a reply. The voice paths use it only on turns that ran no tool:
 *   - local mode (lib/local-voice.js): the user's own words are tried once on the fast Sofa runner
 *     (SofaScreen.voiceCommand); if that does not handle them, the claim is replaced with an honest line;
 *   - Unmute mode (unmute-service/action_claims.py, the Python twin): a claim with no tool call is replaced
 *     with an honest line before it is spoken. The window's app runner (modules/spoken-controls.js) already
 *     tries every transcript as a screen command, and its result replaces the backend's reply when it handles it.
 * Both are checked against one corpus, tests/fixtures/action-claims.json; keep the patterns identical.
 *
 * Narrow on purpose: only a first-person action ("I'm opening", "I've opened", "I'll open", a sentence that
 * opens with the action, "Done.") or a reported new state ("YouTube is now open") counts. Questions ("Shall I
 * open it?"), refusals ("I can't open that"), reports about what is playing ("Bluey is playing on the TV") and
 * ordinary chat are left alone.
 */
// An acknowledgement before the claim: "Sure, ", "Okay! ", "Of course, ".
const LEAD = "^\\W*(?:(?:sure thing|sure|okay|ok|alright|all right|right|yes|yeah|of course|certainly|no problem|got it|absolutely|will do|on it|great|perfect)\\b\\W*)*";
const SETTING = "(?:the |your |my |a )?(?:[\\w']+ )?(?:volume|background|theme|channel|settings?|brightness|timer|alarm|temperature|heating)";
const PARTICLE = "(?:[\\w']+ ){0,3}?(?:on|off|up|down)";
// "opening YouTube", "Sure, playing it now", "I'm turning the lights off".
const DOING = "^(?:(?:i'm|i am)\\s+(?:now\\s+|just\\s+)?|now\\s+)?(?:opening|launching|playing|muting|unmuting|pausing|resuming|showing|bringing up|pulling up|closing|skipping|lowering|raising|(?:turning|switching|putting) " + PARTICLE + "|switching to|(?:changing|setting) " + SETTING + ")\\b";
// "I've opened YouTube", "I just turned it up", "I paused it".
const DONE = "^(?:i've|i have|i just|i)\\s+(?:now\\s+|just\\s+|already\\s+)?(?:opened|launched|muted|unmuted|paused|resumed|closed|skipped|lowered|raised|pulled up|brought up|(?:turned|switched|put) " + PARTICLE + "|switched to|(?:changed|set) " + SETTING + ")\\b";
// "I'll open YouTube", "Let me turn it up", "I'm going to put it on".
const WILL = "^(?:i'll|i will|let me|i'm going to|i am going to)\\s+(?:now\\s+|just\\s+|go ahead and\\s+)?(?:open|launch|mute|unmute|pause|resume|close|skip|pull up|bring up|(?:turn|switch|put) " + PARTICLE + "|switch to|(?:change|set) " + SETTING + ")\\b";
// "Done.", "All done!", "That's done.", "You're all set."
const FINISHED = "^(?:(?:all\\s+)?done|(?:it's|that's|it is|that is)\\s+(?:all\\s+)?done|(?:you're\\s+|you are\\s+)?all set|there you go)\\W*$";
// "YouTube is now open", "now playing on the TV", "The volume is now 20".
const STATE = "\\b(?:is|are)\\s+now\\s+(?:open|on|off|playing|paused|muted|unmuted|showing|up|on screen)\\b|\\bnow\\s+(?:playing|showing|open)\\s+on\\s+(?:the\\s+)?(?:tv|telly|screen)\\b|\\bvolume\\s+(?:is\\s+)?now\\b";
// A sentence that says it did not or cannot happen is honest, whatever else it says.
const NEGATED = "\\b(?:can't|cannot|can not|couldn't|could not|unable|not able|didn't|did not|don't|do not|won't|wasn't|isn't|haven't|not)\\b";
const PATTERNS = { LEAD, DOING, DONE, WILL, FINISHED, STATE, NEGATED };
const CLAIMS = [DOING, DONE, WILL, FINISHED].map(source => new RegExp(source, 'i'));
const STATE_RE = new RegExp(STATE, 'i'), LEAD_RE = new RegExp(LEAD, 'i'), NEGATED_RE = new RegExp(NEGATED, 'i');

// Spoken when a claim was not true. The first when a tool could have done it, the second when none could.
const NOT_DONE = "Sorry, I didn't manage to do that, so nothing has changed.";
const CANT_YET = "I can't do that from here yet.";

const straight = text => String(text ?? '').replace(/[‘’ʼ]/g, "'").replace(/\s+/g, ' ').trim();

/** One sentence claims an action (questions and negated sentences never do). */
function sentenceClaims(sentence) {
    const s = straight(sentence);
    if (!s || /\?\s*["')]*$/.test(s) || NEGATED_RE.test(s)) return false;
    if (STATE_RE.test(s)) return true;
    const rest = s.replace(LEAD_RE, '');
    return CLAIMS.some(re => re.test(rest));
}

/** A reply that says an action is happening or done (any sentence). */
const claimsAction = text => straight(text).split(/(?<=[.!?])\s+/).some(sentenceClaims);

module.exports = { claimsAction, sentenceClaims, NOT_DONE, CANT_YET, PATTERNS };
