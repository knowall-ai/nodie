"""Audio gate for Unmute mode: which speech becomes a turn, what may interrupt Nodie, the
<silent> sentinel for speech the model judges not meant for her, and a guard against repeating
the previous reply word for word.

Wired into the generated UnmuteHandler by prepare-audio-gate.py. The decisions live here so they
can be tested without the backend. Nothing here logs or stores transcript text: the gate keeps only
the words of the current utterance in memory, and its metrics are counts, flags and reasons.

The model alone is not relied on for silence: on the deployed 9b model the prompt's <silent> was
chosen for only 1 of 36 overheard TV/family cases (0 false silences on 150 real requests), so the
deterministic rules below (media playing, monologue, idle-unaddressed) do most of the dropping.
"""
import re
import time

# Thresholds. Seconds are wall-clock seconds measured on the backend.
# Media playing on Sofa: un-named speech counts as a reply to Nodie only when it starts this soon
# after she finished answering someone who used her name (or push-to-talk, or interrupted her),
# longer when that answer asked a question. Replies to follow-ups do not reopen the window.
FOLLOW_UP_MEDIA_SEC = 5.0
FOLLOW_UP_MEDIA_AFTER_QUESTION_SEC = 10.0
# A real follow-up is short: at most this long and, unless it is a question, this many words.
FOLLOW_UP_MEDIA_MAX_SEC = 12.0
FOLLOW_UP_MEDIA_MAX_WORDS = 12
# A push-to-talk request opens the gate for the next turn that starts within this window.
PUSH_TO_TALK_SEC = 10.0
# Nothing playing: drop an un-named, unbroken monologue (dense speech this long), e.g. a radio,
# a phone call or a TV that Sofa cannot see. Conversation has pauses, so turns end sooner.
MONOLOGUE_MIN_SEC = 25.0
MONOLOGUE_MIN_WORDS = 50
# Nothing playing, no name, no push-to-talk and no follow-up window: only what is clearly not for her
# is dropped without calling the model (`unaddressed-idle`): an un-named statement of more than
# IDLE_SHORT_WORDS words that does not look aimed at her (looks_aimed: at most IDLE_MAX_WORDS words and
# second person, a question, a request, a short command, a greeting, a repeat request or an
# introduction). Shorter speech goes to the model, which answers, asks "Was that for me?" once, or
# replies <silent>. The quiet-room follow-up window is IDLE_FOLLOW_UP_SEC after her reply to a turn that
# used her name, push-to-talk, an interruption or looked aimed at her; replies to other turns do not
# renew it. A short yes/no within CLARIFY_ANSWER_SEC of "Was that for me?" is always heard.
IDLE_SHORT_WORDS = 6
IDLE_MAX_WORDS = 20
IDLE_FOLLOW_UP_SEC = 15.0
CLARIFY_ANSWER_SEC = 10.0
# Off screen she asks "Was that for me?" only about speech that clearly looks like a question or request
# to her, and not again within CLARIFY_COOLDOWN_SEC unless she was addressed since (CLARIFY_COOLDOWN_MS in
# lib/audio-gate.js). On screen (attention 'on-screen') she never asks: the turn is addressed.
CLARIFY_COOLDOWN_SEC = 180.0
# Attention (lib/attention.js, sent by her window as session.update nodie_attention): 'on-screen' (full
# screen, here): every turn with nothing playing is addressed without her name. 'window' (visible on the
# desktop, not full screen): only a turn starting within ON_SCREEN_FOLLOW_UP_SEC of her finishing a reply
# given while visible. 'off' (away, hidden, Sofa's corner, or the setting off): her name is needed.
ATTENTION = ('on-screen', 'window', 'off')
ON_SCREEN_FOLLOW_UP_SEC = 20.0
# Speech over Nodie's reply interrupts her only with this many meaningful words heard within
# INTERRUPT_WINDOW_SEC, or her name, or a stop word. While media plays, or while a tool runs,
# only her name does.
INTERRUPT_MIN_WORDS = 2
INTERRUPT_WINDOW_SEC = 3.0
# Voice-activity-only interruptions (no words yet) are off: the word rule above decides.
VAD_INTERRUPTS = False
# Speech starting this soon after a turn was accepted joins that turn instead of interrupting
# the reply it started (e.g. "What's the weather like?" ... "Tomorrow?"). Once per turn; while
# media plays an un-named fragment longer than MERGE_MEDIA_MAX_WORDS is discarded (not answered,
# saved or attributed) and the original answered.
MERGE_WINDOW_SEC = 2.0
MERGE_MEDIA_MAX_WORDS = 6
# Repeat guard: when the previous reply had at least REPEAT_MIN_WORDS words, a new reply whose first
# REPEAT_PREFIX_WORDS words (or, for a shorter previous reply, all of it) match it after normalising
# case and punctuation is cut before it is spoken, regenerated once, then replaced by REPEAT_FALLBACK
# (or silence, if she already asked "Was that for me?" since she was last addressed). Skipped when
# the person asked her to repeat herself.
REPEAT_MIN_WORDS = 4
REPEAT_PREFIX_WORDS = 8
REPEAT_FALLBACK = 'Sorry, was that for me?'
ADDRESSED_FALLBACK = "Sorry, I didn't catch that."
# The model replies with this sentinel when speech was clearly not meant for her (SYSTEM-PROMPT.md).
# Spelling variants are accepted (_MARKERS); a bare word counts only as the whole reply. A turn
# that used her name or push-to-talk is never silenced: it is regenerated with ADDRESSED_NUDGE.
SILENT_TOKEN = '<silent>'
_SENTINEL_WORDS = ('silent', 'silence', 'silenced', 'staysilent', 'stayssilent', 'remainsilent',
                   'remainssilent', 'staysquiet', 'noresponse', 'noreply')
_WRAPS = (('<', '>'), ('</', '>'), ('<', '/>'), ('<<', '>>'), ('<|', '|>'), ('[', ']'), ('[[', ']]'), ('(', ')'),
          ('*', '*'), ('**', '**'), ('_', '_'), ('{', '}'), ('&lt;', '&gt;'), ('&lt;/', '&gt;'))
_MARKERS = frozenset(a + w + b for w in _SENTINEL_WORDS for a, b in _WRAPS)
_BARE = frozenset(('silent', 'silence', 'silenced'))
_BARE_LETTERS = frozenset(w for w in _SENTINEL_WORDS)
_SPEAKER_PREFIXES = ('assistant:', 'nodie:', 'nod.ie:')
SILENT_ANYWHERE = re.compile(
    r"\s*(?:&lt;|[<\[(*{_|])+\s*/?\s*(?:(?:stays?|remains?)\s*)?(?:silen(?:t|ce|ced)|no\s*(?:response|reply))"
    r"\s*/?\s*(?:&gt;|[>\])*}_|])+", re.I)
# Model control tokens that may wrap the sentinel, e.g. <s>silent</s>.
_CONTROL_TOKENS = re.compile(r"</?s>|<\|(?:im_start|im_end|endoftext|eot_id|end|assistant)\|>", re.I)
_OPENERS = ('<', '[', '(', '*', '_', '{', '&')
REPEAT_NUDGE = ('\nYour previous reply is already in this conversation; do not repeat it. If the latest '
                'speech may be TV or background talk rather than someone speaking to you, reply only <silent>.')
ADDRESSED_NUDGE = ('\nThe latest speech was meant for you (they used your name, pressed to talk to you, or are '
                   'talking with you while you are on screen): answer it in your own words. Do not reply <silent> '
                   'and do not ask whether it was for you.')
ASKS_REPEAT = re.compile(r"\b(?:again|repeat|pardon|come again|what did you say|say that)\b", re.I)
# "Was that for me?", "Was that meant for me?", "Were you talking to me?", "Did you mean me?": a short
# question (ending "?") with "for me", "to me" or ending "me?".
CLARIFY = re.compile(r"\b(?:for me|to me)\b|\bme\s*\?\s*$", re.I)
CLARIFY_MAX_WORDS = 8
# "That wasn't for me.": the model's spoken refusal is never spoken; it becomes silence (REFUSAL in lib/audio-gate.js).
# Only the whole reply (or a whole first sentence, while streaming): "That wasn't for me to decide, but ..." is an answer.
REFUSAL = re.compile(r"^\W*(?:sorry\W+)?(?:that|this|it)(?:'s|\s+is|\s+was)(?:n't|\s+not)\s+(?:meant\s+)?for me\W*$", re.I)
REFUSAL_MAX_WORDS = 10
REFUSAL_STARTS = frozenset('sorry that this it'.split())
# "Yes", "It is for you": soon after her "Was that for me?" or a turn she kept silent on, this addresses her.
# The whole answer, or its whole first sentence ("It is for you. Can you ...?"), must be one of these short phrases,
# after a leading greeting and her name, a trailing name or "please" and punctuation are removed: "It's raining
# outside" or "I bought a gift for you" never confirm. CONFIRM in lib/audio-gate.js is the same list.
CONFIRM = re.compile(r"^(?:(?:yes|yeah|yep|yup|sure|correct)(?: (?:it was|it is|it's|that was|i was|i am|i'm)(?: (?:for|talking to|speaking to) you)?)?|(?:it was|it is|it's|that was|that is|that's)(?: for you)?|(?:i was|i am|i'm) (?:talking|speaking) to you|for you)$")
FOR_YOU = CONFIRM


def confirms_for_you(text):
    text = NAME_LEAD.sub('', (text or '').replace('\u2019', "'"), count=1)
    text = next((part for part in re.split(r'[.!?]', text) if part.strip()), '')
    text = NAME_TAIL.sub('', text).lower()
    text = re.sub(r"(?:^| )please$", '', re.sub(r"[^a-z']+", ' ', text).strip()).strip()
    return bool(CONFIRM.match(text))


# A reply can only be a clarification if it starts like one; other replies are not held for it.
CLARIFY_STARTS = frozenset('sorry was were did do are is am oh um hmm so just that wait who'.split())
YES_NO = re.compile(r"^\W*(?:yes|yeah|yep|yup|no|nope|nah|it was|i was|i am|i'm|sure|correct|right)\b", re.I)

# Her name and its common mis-transcriptions: a copy of modules/name-variants.js NAME_PATTERNS, which
# lib/audio-gate.js uses (tests/unit/sofa-screen.test.js checks the two are identical). Variants that
# are also ordinary words count only at the start of the utterance, followed by a pause or the end,
# or as a vocative at the end (", naughty?"), so "nobody", "you're so naughty" do not.
NAME = re.compile(r"\b(?:nod[.\-_ ]?ie|nodey|nodee|nody|noddy|noddie|nodi|no[ -]dee|nordie|nordy"
                  r"|notey|noty|notie|nodia|knowdy|nogi|nadie)\b", re.I)
# Real-word soundalikes (modules/name-variants.js SOUNDALIKE_PATTERNS): her name only at the very start,
# then a command or question ("Hey Navy, remember ...", "Naughty, what's on?"); never mid-sentence.
SOUNDALIKE = r"(?:node[ -]e|navy|naughty|nadia|nerdy|nodding|nod[ -]?e|no[ -]?d(?:ee|y)?|knotty|notty|nottie)"
_GREETING = r"^\W*(?:(?:hey|hi|ok|okay|oi)\W+)?"
WEAK_NAME = r"(?:node[ -]?e|no[ -]d|naughty|nerdy)"
WEAK_START = re.compile(_GREETING + WEAK_NAME + r"(?:\s*[,!?.:;]|\s*$)", re.I)
WEAK_END = re.compile(r",\s*" + WEAK_NAME + r"\W*$", re.I)
# "Node E" is not an ordinary phrase, so at the start it counts even without a pause.
START_NAME = re.compile(_GREETING + r"node[ -]e\b", re.I)
# Stop words interrupt on their own when nothing is playing ("no" only repeated or exclaimed).
STOP = re.compile(r"\b(?:stop|wait|hang on|hold on|shh+|shush|quiet|enough|cancel|pause|shut up)\b"
                  r"|\bno\b(?:\W+no\b)+|\bno\s*!", re.I)
# Hesitations and back-channel acknowledgements never interrupt on their own.
FILLERS = frozenset('''a an and the so um umm uh uhh er erm hmm hm mm mmm mhm ah oh ooh huh yeah yes yep yup
no nope ok okay right sure cool nice wow like well'''.split())
# Idle rule: what "looks aimed at her" means without her name.
SECOND_PERSON = re.compile(r"\b(?:you|your|yours|you're|youre|you've|you'll|yourself)\b", re.I)
QUESTION_WORDS = frozenset('''what what's whats who who's whos where where's when why how how's is are am can
could will would do does did should shall may might have has any which whose'''.split())
# First-person requests, introductions and short on/off commands are aimed at her too.
REQUEST = re.compile(r"\b(?:i need|i want|i'd like|i would like|can i|could i|may i|let's|lets|we need|can we|could we"
                     r"|my name is|call me|i'm called|good (?:morning|afternoon|evening|night))\b", re.I)
SHORT_COMMAND = re.compile(r"\b(?:on|off|up|down|please)\W*$", re.I)
SHORT_COMMAND_MAX_WORDS = 4
IMPERATIVES = frozenset('''open play turn set tell show remind remember forget search put find start pause resume stop call
check read give help switch close look explain describe say add make let go skip mute unmute record run
take book order list count define spell translate'''.split())
LEADING = frozenset('please hey hi ok okay so and um uh er'.split())
# A short greeting or thanks starts (or continues) a conversation with her.
GREETINGS = frozenset('hello hi hey hiya morning afternoon evening goodnight night thanks thank cheers'.split())
GREETING_MAX_WORDS = 4
OUTCOMES = ('replied', 'gated', 'merged', 'silent')
REASONS = ('addressed', 'follow-up', 'push-to-talk', 'on-screen', 'confirmed', 'interruption', 'merged', 'open',
           'media-unaddressed', 'monologue', 'unaddressed-idle')
# Answering one of these opens the follow-up window while media plays.
OPENS_FOLLOW_UP = ('addressed', 'push-to-talk', 'on-screen', 'confirmed', 'interruption')
# Turns that are for her whatever the model thinks: never silenced. 'confirmed' ("It is for you" after her
# "Was that for me?") is answered like this but is not her name.
PROTECTED = ('addressed', 'push-to-talk', 'on-screen', 'confirmed')
SOUNDALIKE_START = re.compile(_GREETING + SOUNDALIKE + r"\b[\s,.!?:;-]*(.*)$", re.I)
WH_WORDS = frozenset("what what's whats who who's whos where where's when why how how's which whose".split())
ASKS_FOR = re.compile(r"^\W*(?:please\W+)?(?:can|could|would|will) you\b", re.I)
# Her name (and a greeting) before a confirmation: "Nodie, it is for you", "Hey Nodie, yes".
NAME_LEAD = re.compile(r"^\W*(?:(?:hey|hi|ok|okay)\b\W*)?(?:" + NAME.pattern + r")[\s,.!?:;-]*", re.I)
NAME_TAIL = re.compile(r"\W+(?:" + NAME.pattern + r")\W*$", re.I)


def words_of(text):
    return re.findall(r"[a-z0-9']+", (text or '').lower())


def meaningful_words(text):
    return sum(1 for w in words_of(text) if w not in FILLERS)


def soundalike_addressed(text):
    """A real-word soundalike at the very start, then a wh-word, an imperative, "can you ..." or a
    yes/no question ending with "?" (soundalikeAddressed in lib/audio-gate.js)."""
    match = SOUNDALIKE_START.search(text or '')
    if not match:
        return False
    rest = match.group(1).strip()
    first = next((w for w in words_of(rest) if w not in LEADING), '')
    if not first:
        return False
    return (first in WH_WORDS or first in IMPERATIVES or bool(ASKS_FOR.search(rest))
            or (first in QUESTION_WORDS and rest.endswith('?')))


def addressed(text):
    text = text or ''
    return bool(NAME.search(text) or WEAK_START.search(text) or WEAK_END.search(text) or START_NAME.search(text)
                or soundalike_addressed(text))


def is_request(text):
    """A request or command, not a greeting or thanks (isRequest in lib/audio-gate.js)."""
    plain = re.sub(r'^[\s,.!]+', '', NAME.sub(' ', text or ''))
    words = words_of(plain)
    first = next((w for w in words if w not in LEADING), '')
    if not words or first in GREETINGS or first == 'good':
        return False
    return bool(first in IMPERATIVES or ASKS_FOR.search(plain) or REQUEST.search(plain)
                or (len(words) <= SHORT_COMMAND_MAX_WORDS and SHORT_COMMAND.search(plain)))


def is_refusal(text):
    """"That wasn't for me": the model saying out loud that the speech was not for her."""
    return len(words_of(text)) <= REFUSAL_MAX_WORDS and bool(REFUSAL.search(text or ''))


def is_question(text):
    words = words_of(text)
    return (text or '').rstrip().endswith('?') or bool(words and words[0] in QUESTION_WORDS)


def looks_aimed(text):
    """Without her name: short, and second person, a question or an imperative."""
    words = words_of(text)
    if not words or len(words) > IDLE_MAX_WORDS:
        return False
    first = next((w for w in words if w not in LEADING), '')
    greeting = words[0] in GREETINGS and len(words) <= GREETING_MAX_WORDS
    command = len(words) <= SHORT_COMMAND_MAX_WORDS and bool(SHORT_COMMAND.search(text))
    return bool(SECOND_PERSON.search(text) or is_question(text) or first in IMPERATIVES or greeting or command
                or REQUEST.search(text) or ASKS_REPEAT.search(text))


def asks_repeat(text):
    return bool(ASKS_REPEAT.search(text or ''))


def is_clarification(text):
    """A short question asking whether the speech was meant for her."""
    text = (text or '').strip()
    return text.endswith('?') and len(words_of(text)) <= CLARIFY_MAX_WORDS and bool(CLARIFY.search(text))


def _refusal_forms():
    forms = []
    for subject in ('that', 'this', 'it'):
        for verb in ("isn't", "wasn't"):
            forms.append([subject, verb])
        for verb in ('is', 'was'):
            forms.append([subject, verb, 'not'])
    forms += [[short, 'not'] for short in ("that's", "it's", "this's")]
    return [f + meant + ['for', 'me'] for f in forms for meant in ([], ['meant'])]


_REFUSALS = _refusal_forms()


def could_be_refusal(text):
    """The words so far could still become "That wasn't for me" (so they are held, not spoken yet)."""
    words = words_of(text)
    if words and words[0] == 'sorry':
        words = words[1:]
    if re.search(r'[.?!]\s*\S', text or '') and not is_refusal(text):
        return False
    return any(form[:len(words)] == words for form in _REFUSALS) if len(words) <= 7 else False


def media_playing(relayed, now=None, summary=None):
    """True when Sofa's relayed report is fresh and something other than Nodie is playing.
    Missing, stale or invalid reports count as nothing playing (current behaviour)."""
    if not relayed:
        return False
    try:
        if summary is None:
            from unmute.now_playing_context import _relayed_summary as summary
        data = summary(relayed, now)
        return any(m.get('state') == 'playing' and not m.get('isYou') for m in data.get('media') or [])
    except Exception:
        return False


# Her page's local clock line (now-playing-relay.js localTime, sent as session.update nodie_local_time when
# speech starts): "Monday 17:13 (evening)". Used for the time only while at most LOCAL_TIME_MAX_AGE_SEC old.
LOCAL_TIME = re.compile(r'^([A-Z][a-z]{2,8}) ([0-2][0-9]):([0-5][0-9]) \((?:morning|afternoon|evening|night)\)$')
LOCAL_TIME_MAX_AGE_SEC = 600.0
_WEEKDAYS = ('Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday')


def clock_line(local_time, clock=time.monotonic):
    """The exact local time to the minute from her page's clock line (value, monotonic time received),
    moved on by the whole minutes since it arrived, with an instruction to say it exactly; '' if missing,
    malformed or stale. Unmute's constant instructions carry no clock, so without this she would guess."""
    try:
        value, received = local_time
        match = LOCAL_TIME.match(value) if isinstance(value, str) else None
        age = clock() - received
        if not match or match.group(1) not in _WEEKDAYS or not 0 <= age <= LOCAL_TIME_MAX_AGE_SEC:
            return ''
        hour, minute = int(match.group(2)), int(match.group(3))
        if hour > 23:
            return ''
        total = hour * 60 + minute + int(age // 60)
        day = _WEEKDAYS[(_WEEKDAYS.index(match.group(1)) + total // 1440) % 7]
        hour, minute = divmod(total % 1440, 60)
        spoken = f"{hour % 12 or 12}:{minute:02d} {'am' if hour < 12 else 'pm'}"
        return (f' The current local time is {hour:02d}:{minute:02d} ({spoken}) on {day}. When asked the time, say exactly'
                f' this time to the minute, e.g. "It\'s {spoken}."; never round it, never say "about", and never give a different time.')
    except (TypeError, ValueError):
        return ''


def turn_context(messages, media, how=None, local_time=None, clock=time.monotonic):
    """One line on the current turn for the model: whether the TV is playing, how the speech
    reached her ('name', 'push-to-talk' or None) and the local time (clock_line). No transcript text."""
    if not messages or messages[0].get('role') != 'system' or not isinstance(messages[0].get('content'), str):
        return messages
    line = ('\nRight now something is playing on the TV, so overheard speech is likely TV dialogue.' if media
            else '\nRight now nothing is playing on the TV.')
    if how == 'name':
        line += ' The latest speech used your name, so it is for you: answer it.'
    elif how == 'push-to-talk':
        line += (' The latest speech came from someone pressing to talk to you, so it is for you: answer it, and carry out'
                 ' a clear request as one addressed directly to you.')
    elif how == 'confirmed':
        line += (' They have just told you the speech is for you: answer it, and do not ask again whether it was'
                 ' meant for you.')
    elif how == 'on-screen':
        line += (' You are on screen and in a conversation with them, so the latest speech is for you even without'
                 ' your name: answer it, and do not ask whether it was meant for you.')
    line += clock_line(local_time, clock) if local_time else ''
    result = [dict(m) for m in messages]
    result[0]['content'] += line
    return result


class AudioGate:
    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.held = []  # [(text, stt_start)] heard while Nodie speaks, not yet a turn
        # When she finished speaking her last reply: TTS done, then moved to when her page finished playing it
        # (reply_played, session.update nodie_replied). Every window after her reply counts from this one time.
        self.assistant_done_at = None
        self.assistant_asked = False
        self.window_open = False  # her last reply answered someone who addressed her
        self.idle_window_open = False  # ... or someone whose speech looked aimed at her (quiet room)
        self.last_clarifying = False  # her last reply was "Was that for me?"
        self.clarified_at = None  # when she last asked "Was that for me?" (None once she is addressed)
        self.silenced_at = None  # when she last kept silent on a turn (the model judged it not for her)
        # That turn's words, in memory only until the next turn ends: a confirmation ("It is for you") answers them.
        self.silenced_text = None
        self.confirmed_text = None  # set by end_turn: the request a 'confirmed' turn also answers
        self.attention = 'off'  # lib/attention.js state from her window (session.update nodie_attention)
        # assistant_done_at of her last reply heard while she was visible ('on-screen' or 'window'), once its
        # playback was reported: the 'window' follow-up counts from it.
        self.attention_replied_at = None
        self.ptt_until = float('-inf')
        self.accepted_at = None  # when the last accepted turn ended and its reply began
        self.pending = None  # metrics of the turn whose reply is in progress
        self.last_turn = None
        self.answer_text = None  # set by end_turn when only part of a merged turn is answered
        self.answer_keep = None  # ... and how many of its STT words are kept
        self.dropped = []  # STT start times of words the last end_turn dropped from an accepted turn
        self._new_turn()

    def _new_turn(self):
        self.turn = {'started': None, 'first': None, 'last': None, 'words': 0, 'via': None,
                     'starts': [], 'base_text': None, 'base_words': 0, 'base_count': 0,
                     'opens': False, 'protected': False}

    @property
    def reason(self):
        """The gate's reason for the turn whose reply is in progress, if any."""
        return self.pending['reason'] if self.pending else None

    # --- Speech that becomes part of the user's turn -------------------------------------------
    def user_word(self, text, start):
        turn = self.turn
        if turn['started'] is None:
            turn['started'] = self.clock()
            turn['first'] = start
        turn['last'] = start
        turn['words'] += len(words_of(text)) or 1
        turn['starts'] = (turn['starts'] + [start])[-400:]

    def push_to_talk(self):
        self.ptt_until = self.clock() + PUSH_TO_TALK_SEC

    def remember_silenced(self, text):
        """The words of the turn just silenced, held in memory only until the next turn ends."""
        if self.silenced_at is not None and isinstance(text, str) and text.strip():
            self.silenced_text = text.strip()[:1000]

    def set_attention(self, value):
        """Her window's attention state; anything unknown is 'off' (her name needed). Going off (away, hidden,
        the corner, the setting off) forgets the follow-up window and any silenced words."""
        was, self.attention = self.attention, value if value in ATTENTION else 'off'
        if self.attention == 'off':
            self.attention_replied_at = None
            if was != 'off':
                self.forget()

    def reply_played(self):
        """Her page finished playing her speech (session.update nodie_replied): the page is the one source of
        "she finished speaking", whether it was a model reply or its own spoken-control acknowledgement, so the
        follow-up starts now. The page drops a report once a later turn begins; a report that still arrives while
        someone is speaking over her is stale (she was talked over, not heard out) and is ignored."""
        if self.turn['started'] is not None:
            return
        self.assistant_done_at = self.clock()
        self.attention_replied_at = self.assistant_done_at if self.attention != 'off' else None

    def forget(self):
        """History cleared, presence away or the setting off (session.update nodie_forget): drop what this
        conversation holds — silenced words, the confirmation window and the follow-up window. The "Was that
        for me?" cooldown stays: it only limits asking, and clearing it would let her ask again sooner."""
        self.silenced_at = None
        self.silenced_text = None
        self.confirmed_text = None
        self.last_clarifying = False  # a "Yes" no longer answers her "Was that for me?"
        self.attention_replied_at = None

    @property
    def clarified(self):
        """She asked "Was that for me?" within CLARIFY_COOLDOWN_SEC and has not been addressed since."""
        return self.clarified_at is not None and self.clock() - self.clarified_at < CLARIFY_COOLDOWN_SEC

    def _attention_addresses(self, started):
        if self.attention == 'on-screen':
            return True
        return (self.attention == 'window' and self.attention_replied_at is not None
                and started - self.attention_replied_at <= ON_SCREEN_FOLLOW_UP_SEC)

    # --- Speech heard while Nodie is replying ---------------------------------------------------
    def hold(self, text, start, media, tool=False):
        """Returns 'merge', 'interrupt' or 'hold' for a word heard while a reply is in progress.
        While a tool runs only her name interrupts, and nothing merges (the tool must finish)."""
        self.held.append((text, start))
        self.held = [(t, s) for t, s in self.held if start - s <= INTERRUPT_WINDOW_SEC][-20:]
        if (not tool and self.accepted_at is not None and self.clock() - self.accepted_at <= MERGE_WINDOW_SEC
                and self.last_turn and self.last_turn['via'] != 'merged'):
            return 'merge'
        heard = ' '.join(t for t, _ in self.held)
        if addressed(heard):
            return 'interrupt'
        if media or tool:
            return 'hold'  # TV dialogue easily has two words and a "stop"; only her name counts
        if STOP.search(heard) or meaningful_words(heard) >= INTERRUPT_MIN_WORDS:
            return 'interrupt'
        return 'hold'

    def release(self):
        held, self.held = self.held, []
        return held

    def allow_vad_interrupt(self):
        return VAD_INTERRUPTS

    def interrupted(self):
        self.turn['via'] = 'interruption'
        return self._finish(interrupted=True)

    def merged(self, base_text=''):
        """The reply to the last turn is abandoned; that turn continues with the new speech."""
        opens = bool(self.pending and self.pending['reason'] in OPENS_FOLLOW_UP)
        protected = bool(self.pending and self.pending.get('protected'))
        self.pending = None
        self.accepted_at = None
        if self.last_turn:
            self.turn = dict(self.last_turn, via='merged', base_text=base_text, base_words=self.last_turn['words'],
                             base_count=len(self.last_turn['starts']), opens=opens, protected=protected)
        return {'outcome': 'merged', 'reason': 'merged', 'interrupted': False, 'tool': False,
                'latency_ms': None, 'words': self.turn['words'], 'duration_ms': 0}

    # --- End of the user's turn -----------------------------------------------------------------
    def end_turn(self, text, media):
        """Decide whether a finished utterance goes to the language model. Returns (accept, metrics);
        metrics is None for accepted turns until their reply finishes. If answer_text is then set,
        only that (the original turn of a merge) is answered: answer_keep of its STT words are kept
        and `dropped` lists the start times of the discarded ones."""
        now = self.clock()
        turn, self.last_turn = self.turn, dict(self.turn)
        self._new_turn()
        self.held = []
        self.answer_text = self.answer_keep = None
        self.dropped = []
        held_request, self.silenced_text, self.confirmed_text = self.silenced_text, None, None
        duration = max(0.0, (turn['last'] or 0) - (turn['first'] or 0))
        words = max(turn['words'], len(words_of(text)))
        started = turn['started'] if turn['started'] is not None else now
        via = turn['via']
        if via == 'merged':
            base = turn['base_text'] or ''
            fragment = text[len(base):] if text.startswith(base) else text
            if media and words - turn['base_words'] > MERGE_MEDIA_MAX_WORDS and not addressed(fragment):
                # A long un-named "fragment" while media plays is the TV: answer the original turn alone.
                text, words, duration = base, turn['base_words'], 0.0
                self.answer_text, self.answer_keep = base, turn['base_count']
                self.dropped = turn['starts'][turn['base_count']:]
                self.last_turn['starts'] = turn['starts'][:turn['base_count']]
        window = FOLLOW_UP_MEDIA_AFTER_QUESTION_SEC if self.assistant_asked else FOLLOW_UP_MEDIA_SEC
        since = started - self.assistant_done_at if self.assistant_done_at is not None else float('inf')
        recent = since <= window
        aimed = False
        long_media = media and duration > FOLLOW_UP_MEDIA_MAX_SEC
        monologue = not media and duration >= MONOLOGUE_MIN_SEC and words >= MONOLOGUE_MIN_WORDS
        # "Yes" / "It is for you" soon after her "Was that for me?" or a turn she kept silent on.
        unanswered = ((self.last_clarifying and since <= CLARIFY_ANSWER_SEC)
                      or (self.silenced_at is not None and started - self.silenced_at <= CLARIFY_ANSWER_SEC))
        if started <= self.ptt_until:
            reason = 'push-to-talk'
            self.ptt_until = float('-inf')
        elif addressed(text):
            reason = 'addressed'
        elif via != 'merged' and not media and not monologue and self._attention_addresses(started):
            reason = 'on-screen'
        elif via != 'merged' and not media and unanswered and confirms_for_you(text):
            reason = 'confirmed'
        elif via == 'merged':
            reason = 'monologue' if monologue else 'merged'
        elif via == 'interruption':
            reason = 'media-unaddressed' if long_media else 'monologue' if monologue else 'interruption'
        elif media:
            short = words <= FOLLOW_UP_MEDIA_MAX_WORDS or is_question(text)
            reason = 'follow-up' if self.window_open and recent and short and not long_media else 'media-unaddressed'
        elif monologue:
            reason = 'monologue'
        else:
            aimed = looks_aimed(text)
            idle_follow = self.idle_window_open and since <= IDLE_FOLLOW_UP_SEC
            answer = self.last_clarifying and since <= CLARIFY_ANSWER_SEC and bool(YES_NO.search(text))
            short = len(words_of(text)) <= IDLE_SHORT_WORDS
            reason = 'open' if aimed or idle_follow or answer or short else 'unaddressed-idle'
        metrics = {'outcome': 'replied', 'reason': reason, 'interrupted': False, 'tool': False,
                   'latency_ms': None, 'words': words, 'duration_ms': round(duration * 1000)}
        if reason in ('media-unaddressed', 'monologue', 'unaddressed-idle'):
            self.answer_text = self.answer_keep = None
            self.dropped = []
            self.last_turn['starts'] = turn['starts']
            return False, dict(metrics, outcome='gated')
        # A confirmation answers the held request whatever made the turn hers: "It is for you", "Nodie, it is
        # for you", push-to-talk or on screen (the reason is about address; this is about what it answers).
        if (reason in PROTECTED and held_request and self.silenced_at is not None
                and started - self.silenced_at <= CLARIFY_ANSWER_SEC and confirms_for_you(text)):
            self.confirmed_text = held_request
        if reason in PROTECTED:
            self.clarified_at = None
            self.silenced_at = None
        self.last_turn['opens'] = reason in OPENS_FOLLOW_UP or (reason == 'merged' and turn['opens'])
        protected = reason in PROTECTED or (reason == 'merged' and turn['protected'])
        how = (reason if reason in ('push-to-talk', 'on-screen', 'confirmed') else turn.get('how') if reason == 'merged' and turn.get('how')
               else 'name' if protected else None)
        self.last_turn['how'] = how
        # Off screen, "Was that for me?" only about speech that clearly looks like a question or request to her.
        asks = looks_aimed(text) and (is_question(text) or is_request(text))
        self.accepted_at = now
        # Only a reply to speech that was for her (named, push-to-talk, interruption, merged, or aimed)
        # renews the quiet-room follow-up window.
        renews = reason in OPENS_FOLLOW_UP or reason in ('merged', 'follow-up') or aimed
        self.pending = dict(metrics, ended=now, opens=self.last_turn['opens'], protected=protected, how=how,
                            replies=0, done=0, tool_pending=False, renews=renews, asks=asks)
        return True, None

    # --- Nodie's reply --------------------------------------------------------------------------
    def reply_started(self):
        """A reply to the pending turn starts generating (the first, or one after a tool result). Its
        speech replaces any earlier reply's, whose speech loop is cancelled: count those as done."""
        if self.pending is not None:
            self.pending['done'] = self.pending['replies']
            self.pending['replies'] += 1
            self.pending['tool_pending'] = False

    def reply_audio_started(self):
        if self.pending is not None and self.pending['latency_ms'] is None:
            self.pending['latency_ms'] = round((self.clock() - self.pending['ended']) * 1000)

    def tool_called(self):
        """The reply asked for tools: another reply follows once they have run."""
        if self.pending is not None:
            self.pending['tool'] = True
            self.pending['tool_pending'] = True

    def tools_finished(self, reply_follows):
        """The reply's tools have run. If no tool reply follows (a tool failed, or returned nothing)
        and her speech already ended, the turn is final now. Returns its metrics, if final."""
        pending = self.pending
        if pending is None or reply_follows:
            return None
        pending['tool_pending'] = False
        return self._finish() if pending['done'] >= pending['replies'] else None

    def thought(self, thought, code, ms=None):
        """Whether the reply thought first (thinking.py): codes only. A turn keeps its first thought
        that is not 'none' (a tool reply after a thinking reply does not hide it)."""
        pending = self.pending
        if pending is not None and pending.get('thought') in (None, 'none'):
            pending['thought'], pending['think_code'] = thought, code

    def clarify_allowed(self):
        """She asks "Was that for me?" at most once in CLARIFY_COOLDOWN_SEC, and not again until she is
        next addressed."""
        return not self.clarified

    def may_clarify(self):
        """May the reply in progress be "Was that for me?"? Never on screen (the turn is for her); on a
        turn that used her name or push-to-talk as before; otherwise only once in a while
        (clarify_allowed) and only about speech that clearly looks like a question or request to her."""
        pending = self.pending
        if pending and pending.get('how') in ('on-screen', 'confirmed'):
            return False
        if self.addressed_turn():
            return True
        if pending is None:
            return self.clarify_allowed()
        return self.clarify_allowed() and bool(pending.get('asks'))

    def addressed_turn(self):
        """The reply in progress answers speech that used her name or push-to-talk."""
        return bool(self.pending and self.pending.get('protected'))

    def address_kind(self):
        """'name', 'push-to-talk', 'on-screen', 'confirmed' or None for the reply in progress."""
        return self.pending.get('how') if self.pending else None

    def silence_allowed(self):
        """Her name and push-to-talk are the guaranteed way to be answered: never silenced."""
        return not self.addressed_turn()

    def assistant_finished(self, text, more_coming=False):
        """Her speech ended. Answering someone who addressed her opens the follow-up window
        (while media plays); a clarifying "Was that for me?" never does. The turn's metrics are
        final (and returned) once every reply it started has finished and no tool reply is due."""
        clarifying = is_clarification(text)
        if clarifying:
            self.clarified_at = self.clock()
        self.last_clarifying = clarifying
        self.assistant_done_at = self.clock()
        self.window_open = bool(self.pending and self.pending.get('opens')) and not clarifying
        self.idle_window_open = bool(self.pending and self.pending.get('renews')) and not clarifying
        self.assistant_asked = (text or '').rstrip().endswith('?') and not clarifying
        # The on-screen follow-up window (attention 'window') opens only when her page reports the reply played.
        self.accepted_at = None
        self.held = []
        pending = self.pending
        if pending is not None:
            pending['done'] += 1
            if more_coming or pending['tool_pending'] or pending['done'] < pending['replies']:
                return None
        return self._finish()

    def silenced(self):
        """The model judged the turn not meant for her: nothing was spoken, the turn is dropped.
        Returns the turn's metrics (outcome 'silent'), or None if no user turn was pending."""
        metrics = self._finish()
        if metrics is not None:
            self.silenced_at = self.clock()
        return None if metrics is None else dict(metrics, outcome='silent')

    def dropped_starts(self):
        """STT start times of the last turn's words, to forget them after a gate or silence."""
        return list((self.last_turn or {}).get('starts') or [])

    def _finish(self, interrupted=False):
        pending, self.pending = self.pending, None
        self.accepted_at = None
        if pending is None:
            return None
        for key in ('ended', 'opens', 'protected', 'how', 'replies', 'done', 'tool_pending', 'renews', 'asks'):
            pending.pop(key, None)
        pending['interrupted'] = interrupted
        return pending


def previous_reply(history, interruption_char='—'):
    """The last assistant reply before the one being generated, without the interruption mark."""
    replies = [m.get('content') for m in history or [] if m.get('role') == 'assistant']
    for content in reversed(replies[:-1] if replies and not (replies[-1] or '').strip() else replies):
        if isinstance(content, str) and content.replace(interruption_char, '').strip():
            return content.replace(interruption_char, '').strip()
    return ''


def nudged(messages, nudge=REPEAT_NUDGE):
    result = [dict(m) for m in messages]
    if result and result[0].get('role') == 'system' and isinstance(result[0].get('content'), str):
        result[0]['content'] += nudge
    return result


def _sentinel_text(text):
    """Lower case, no whitespace or control tokens, without a leading thinking block or speaker label."""
    t = _CONTROL_TOKENS.sub('', re.sub(r'\s+', '', (text or '').lower()))
    t = re.sub(r'^<think>.*?</think>', '', t, flags=re.S)
    for prefix in _SPEAKER_PREFIXES:
        if t.startswith(prefix):
            return t[len(prefix):]
    return t


def _letters(text):
    return re.sub(r'[^a-z]', '', text)


def is_silent(text):
    """The whole reply is the "not for me" sentinel, e.g. <silent>, [silent], (stays silent), silent,
    or one of those cut off or wrapped in punctuation ("<silent", "...<silent>", "<|silent|>")."""
    t = _sentinel_text(text)
    return t.rstrip('.!') in _MARKERS or _letters(t) in _BARE_LETTERS


def starts_silent(text):
    """The reply opens with a bracketed sentinel: suppress it whatever follows."""
    t = _sentinel_text(text)
    return any(t.startswith(m) for m in _MARKERS)


def could_be_silent(text):
    """Text so far could still grow into the sentinel, so it must not reach speech yet."""
    raw = re.sub(r'\s+', '', (text or '').lower())
    if not raw or '<think>'.startswith(raw) or (raw.startswith('<think>') and '</think>' not in raw):
        return True
    t = _sentinel_text(text)
    if t == raw and any(p.startswith(raw) for p in _SPEAKER_PREFIXES):
        return True
    if any(m.startswith(t.rstrip('.!')) for m in _MARKERS | _BARE):
        return True
    # Punctuation around a (possibly incomplete) bare word: "...<silent", "<|sil", "\"silent\"", and a
    # control token still arriving ("<s>silent</s").
    letters = _letters(re.sub(r'</?s?$', '', t))
    return any(w.startswith(letters) for w in _BARE_LETTERS)


def _could_be_marker(text):
    t = re.sub(r'\s+', '', (text or '').lower())
    return any(m.startswith(t) for m in _MARKERS)


def strip_sentinel(delta):
    """A sentinel in the middle of a reply ("Okay. <silent>") is never spoken."""
    return SILENT_ANYWHERE.sub('', delta) if isinstance(delta, str) else delta


def _flush(parts):
    """Release held words, one chunk per word, unless a sentinel spans them (then one chunk)."""
    joined = ''.join(parts)
    stripped = strip_sentinel(joined)
    if stripped == joined:
        return [p for p in parts if p]
    return [stripped] if stripped.strip() else []


async def guard_reply(make_stream, messages, previous, on_repeat=None, on_silent=None,
                      allow_silence=True, allow_clarify=True, allow_repeat=False):
    """Stream reply words to speech, holding back only words that could still be the <silent>
    sentinel, a disallowed "Was that for me?", or the start of a repeat of the previous reply.
    - A sentinel reply is never spoken: the stream stops and on_silent() is called. When silence is
      not allowed (she was addressed by name), it is regenerated once with ADDRESSED_NUDGE and then
      replaced by ADDRESSED_FALLBACK.
    - A disallowed "Was that for me?" (allow_clarify False) is treated as silence.
    - "That wasn't for me" is always treated as silence: it is never spoken.
    - A reply repeating the previous one (unless allow_repeat) is cut before it is spoken,
      regenerated once with a nudge, and replaced by REPEAT_FALLBACK (or silence) if it repeats.
    - A sentinel later in the reply, even split over several words, is removed before speech.
    Non-text chunks (tool calls) release anything held and pass through."""
    prev = words_of(previous)
    guard_repeat = len(prev) >= REPEAT_MIN_WORDS and not allow_repeat
    nudge = None
    for attempt in range(2):
        stream = make_stream(messages if nudge is None else nudged(messages, nudge))
        held, released, outcome, tail = [], False, None, []
        maybe_silent, maybe_repeat, maybe_clarify, maybe_refusal = True, guard_repeat, not allow_clarify, True
        try:
            async for delta in stream:
                if released:
                    if not isinstance(delta, str):
                        for out in _flush(tail):
                            yield out
                        tail = []
                        yield delta
                        continue
                    if tail or any(c in delta for c in _OPENERS):
                        tail.append(delta)
                        joined = ''.join(tail)
                        start = min(joined.find(c) for c in _OPENERS if c in joined) if any(c in joined for c in _OPENERS) else 0
                        if _could_be_marker(joined[start:]):
                            continue
                        for out in _flush(tail):
                            yield out
                        tail = []
                        continue
                    yield delta
                    continue
                if not isinstance(delta, str):
                    released = True
                    for out in _flush(held):
                        yield out
                    held = []
                    yield delta
                    continue
                held.append(delta)
                text = ''.join(held)
                if maybe_silent:
                    if starts_silent(text):
                        outcome = 'silent'
                        break
                    maybe_silent = could_be_silent(text)
                if maybe_repeat:
                    words = words_of(text)
                    if len(words) > len(prev) or words != prev[:len(words)]:
                        maybe_repeat = False
                    elif len(words) >= REPEAT_PREFIX_WORDS:
                        outcome = 'repeat'
                        break
                if maybe_clarify:
                    first = (words_of(text) or [''])[0]
                    maybe_clarify = (first in CLARIFY_STARTS and len(words_of(text)) <= CLARIFY_MAX_WORDS
                                     and not re.search(r'[.?!]\s*\S', text))
                if maybe_refusal:
                    # A refusal only once its sentence is complete ("That wasn't for me."); "... for me to decide" is not.
                    if is_refusal(text) and re.search(r'[.!?]\s*$', text):
                        outcome = 'silent'
                        break
                    maybe_refusal = could_be_refusal(text)
                if not (maybe_silent or maybe_repeat or maybe_clarify or maybe_refusal):
                    released = True
                    for out in _flush(held):
                        yield out
                    held = []
            if outcome is None and not released:
                text = ''.join(held)
                if is_silent(text) or is_refusal(text) or (not allow_clarify and is_clarification(text)):
                    outcome = 'silent'
                elif maybe_repeat and words_of(text) == prev:
                    # A short previous reply counts as repeated only if this reply ends where it ended.
                    outcome = 'repeat'
        finally:
            close = getattr(stream, 'aclose', None)
            if outcome is not None and close is not None:
                await close()
        if outcome is None:
            for out in _flush(held + tail):
                yield out
            return
        if outcome == 'silent' and allow_silence:
            if on_silent is not None:
                on_silent()
            return
        if outcome == 'repeat' and on_repeat is not None:
            on_repeat(attempt)
        nudge = ADDRESSED_NUDGE if outcome == 'silent' else REPEAT_NUDGE
    if not allow_silence:
        fallback = ADDRESSED_FALLBACK
    elif allow_clarify:
        fallback = REPEAT_FALLBACK
    else:
        if on_silent is not None:
            on_silent()
        return
    for i, word in enumerate(fallback.split()):
        yield word if i == 0 else ' ' + word
