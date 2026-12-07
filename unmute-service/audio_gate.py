"""Audio gate for Unmute mode: which speech becomes a turn, what may interrupt Nodie, the
<silent> sentinel for speech the model judges not meant for her, and a guard against repeating
the previous reply word for word.

Wired into the generated UnmuteHandler by prepare-audio-gate.py. The decisions live here so they
can be tested without the backend. Nothing here logs or stores transcript text: the gate keeps only
the words of the current utterance in memory, and its metrics are counts, flags and reasons.
"""
import re
import time

# Thresholds. Seconds are wall-clock seconds measured on the backend.
# Media playing on Sofa: un-named speech counts as a reply to Nodie only when it starts this soon
# after she finished answering someone who used her name (or push-to-talk, or interrupted her),
# longer when that answer asked a question. Replies to follow-ups do not reopen the window.
FOLLOW_UP_MEDIA_SEC = 5.0
FOLLOW_UP_MEDIA_AFTER_QUESTION_SEC = 10.0
# A real follow-up is short; a longer un-named turn while media plays is treated as TV audio.
FOLLOW_UP_MEDIA_MAX_SEC = 12.0
# A push-to-talk request opens the gate for the next turn that starts within this window.
PUSH_TO_TALK_SEC = 10.0
# Nothing playing: drop an un-named, unbroken monologue (dense speech this long), e.g. a radio,
# a phone call or a TV that Sofa cannot see. Conversation has pauses, so turns end sooner.
MONOLOGUE_MIN_SEC = 25.0
MONOLOGUE_MIN_WORDS = 50
# Speech over Nodie's reply interrupts her only with this many meaningful words heard within
# INTERRUPT_WINDOW_SEC, or her name, or a stop word. While media plays, or while a tool runs,
# only her name does.
INTERRUPT_MIN_WORDS = 2
INTERRUPT_WINDOW_SEC = 3.0
# Voice-activity-only interruptions (no words yet) are off: the word rule above decides.
VAD_INTERRUPTS = False
# Speech starting this soon after a turn was accepted joins that turn instead of interrupting
# the reply it started (e.g. "What's the weather like?" ... "Tomorrow?"). Once per turn; while
# media plays a fragment longer than MERGE_MEDIA_MAX_WORDS is discarded and the original answered.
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
# Variants it might emit are accepted; a bare word counts only as the whole reply. A turn that used
# her name or push-to-talk is never silenced: the reply is regenerated with ADDRESSED_NUDGE instead.
SILENT_TOKEN = '<silent>'
SILENT = re.compile(r"\W*silen(?:t|ce)\W*", re.I)
SILENT_MARKER = re.compile(r"\s*[<\[(*{]+\s*/?\s*silen(?:t|ce)\s*/?\s*[>\])*}]", re.I)
SILENT_ANYWHERE = re.compile(r"\s*[<\[(*{]+\s*/?\s*silen(?:t|ce)\s*/?\s*[>\])*}]+", re.I)
SILENT_PREFIX = re.compile(r"\W*(?:s(?:i(?:l(?:e(?:n(?:t|c|ce)?)?)?)?)?)?\W*")
CLARIFICATIONS = ('was that for me', 'sorry was that for me')
REPEAT_NUDGE = ('\nYour previous reply is already in this conversation; do not repeat it. If the latest '
                'speech may be TV or background talk rather than someone speaking to you, reply only <silent>.')
ADDRESSED_NUDGE = ('\nThe latest speech was said to you by name, so it is for you: answer it in your own '
                   'words. Do not reply <silent>.')
ASKS_REPEAT = re.compile(r"\b(?:again|repeat|pardon|come again|what did you say|say that)\b", re.I)

# Her name and its common mis-transcriptions (kept in step with lib/audio-gate.js). Variants that
# are also ordinary words count only at the start of the utterance, followed by a pause or the end,
# or as a vocative at the end (", naughty?"), so "nobody", "you're so naughty" do not.
NAME = re.compile(r"\b(?:nod[.\-_ ]?ie|nodey|nodee|nody|noddy|noddie|nodi|no[ -]dee|nordie|nordy"
                  r"|notey|noty|notie|nodia|knowdy)\b", re.I)
WEAK_NAME = r"(?:node[ -]?e|no[ -]d|naughty|nerdy)"
WEAK_START = re.compile(r"^\W*(?:(?:hey|hi|ok|okay|oi)\W+)?" + WEAK_NAME + r"(?:\s*[,!?.:;]|\s*$)", re.I)
WEAK_END = re.compile(r",\s*" + WEAK_NAME + r"\W*$", re.I)
# Stop words interrupt on their own when nothing is playing ("no" only repeated or exclaimed).
STOP = re.compile(r"\b(?:stop|wait|hang on|hold on|shh+|shush|quiet|enough|cancel|pause|shut up)\b"
                  r"|\bno\b(?:\W+no\b)+|\bno\s*!", re.I)
# Hesitations and back-channel acknowledgements never interrupt on their own.
FILLERS = frozenset('''a an and the so um umm uh uhh er erm hmm hm mm mmm mhm ah oh ooh huh yeah yes yep yup
no nope ok okay right sure cool nice wow like well'''.split())
OUTCOMES = ('replied', 'gated', 'merged', 'silent')
REASONS = ('addressed', 'follow-up', 'push-to-talk', 'interruption', 'merged', 'open',
           'media-unaddressed', 'monologue')
# Answering one of these opens the follow-up window while media plays.
OPENS_FOLLOW_UP = ('addressed', 'push-to-talk', 'interruption')


def words_of(text):
    return re.findall(r"[a-z0-9']+", (text or '').lower())


def meaningful_words(text):
    return sum(1 for w in words_of(text) if w not in FILLERS)


def addressed(text):
    text = text or ''
    return bool(NAME.search(text) or WEAK_START.search(text) or WEAK_END.search(text))


def asks_repeat(text):
    return bool(ASKS_REPEAT.search(text or ''))


def is_clarification(text):
    return ' '.join(words_of(text)) in CLARIFICATIONS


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


def turn_context(messages, media, addressed_turn):
    """One line on the current turn for the model: whether the TV is playing and whether the
    speech used her name. No transcript text."""
    if not messages or messages[0].get('role') != 'system' or not isinstance(messages[0].get('content'), str):
        return messages
    line = ('\nRight now something is playing on the TV, so overheard speech is likely TV dialogue.' if media
            else '\nRight now nothing is playing on the TV.')
    if addressed_turn:
        line += ' The latest speech was said to you by name, so it is for you: answer it.'
    result = [dict(m) for m in messages]
    result[0]['content'] += line
    return result


class AudioGate:
    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.held = []  # [(text, stt_start)] heard while Nodie speaks, not yet a turn
        self.assistant_done_at = None
        self.assistant_asked = False
        self.window_open = False  # her last reply answered someone who addressed her
        self.clarified = False  # she asked "Was that for me?" since she was last addressed
        self.ptt_until = float('-inf')
        self.accepted_at = None  # when the last accepted turn ended and its reply began
        self.pending = None  # metrics of the turn whose reply is in progress
        self.last_turn = None
        self.answer_text = None  # set by end_turn when only part of a merged turn is answered
        self._new_turn()

    def _new_turn(self):
        self.turn = {'started': None, 'first': None, 'last': None, 'words': 0, 'via': None,
                     'starts': [], 'base_text': None, 'base_words': 0, 'opens': False, 'protected': False}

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
        turn['starts'] = (turn['starts'] + [start])[-200:]

    def push_to_talk(self):
        self.ptt_until = self.clock() + PUSH_TO_TALK_SEC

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

    def recent_held(self, start, media):
        """Words heard at the very end of her reply continue into the turn that follows."""
        held = self.release()
        if media or not held or start - held[-1][1] > INTERRUPT_WINDOW_SEC:
            return []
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
            self.turn = dict(self.last_turn, via='merged', base_text=base_text,
                             base_words=self.last_turn['words'], opens=opens, protected=protected)
        return {'outcome': 'merged', 'reason': 'merged', 'interrupted': False, 'tool': False,
                'latency_ms': None, 'words': self.turn['words'], 'duration_ms': 0}

    # --- End of the user's turn -----------------------------------------------------------------
    def end_turn(self, text, media):
        """Decide whether a finished utterance goes to the language model. Returns (accept, metrics);
        metrics is None for accepted turns until their reply finishes. If answer_text is then set,
        only that (the original turn of a merge) is answered."""
        now = self.clock()
        turn, self.last_turn = self.turn, dict(self.turn)
        self._new_turn()
        self.held = []
        self.answer_text = None
        duration = max(0.0, (turn['last'] or 0) - (turn['first'] or 0))
        words = max(turn['words'], len(words_of(text)))
        started = turn['started'] if turn['started'] is not None else now
        via = turn['via']
        if via == 'merged' and media and words - turn['base_words'] > MERGE_MEDIA_MAX_WORDS:
            # A long "fragment" while media plays is the TV: answer the original turn alone.
            text, words, self.answer_text = turn['base_text'] or '', turn['base_words'], turn['base_text'] or ''
            duration = 0.0
        follow_window = FOLLOW_UP_MEDIA_AFTER_QUESTION_SEC if self.assistant_asked else FOLLOW_UP_MEDIA_SEC
        follow = (self.window_open and self.assistant_done_at is not None
                  and started - self.assistant_done_at <= follow_window)
        long_media = media and duration > FOLLOW_UP_MEDIA_MAX_SEC
        monologue = not media and duration >= MONOLOGUE_MIN_SEC and words >= MONOLOGUE_MIN_WORDS
        if started <= self.ptt_until:
            reason = 'push-to-talk'
            self.ptt_until = float('-inf')
        elif addressed(text) and via != 'merged':
            reason = 'addressed'
        elif via == 'merged':
            reason = 'merged' if not monologue else 'monologue'
        elif via == 'interruption':
            reason = 'media-unaddressed' if long_media else 'monologue' if monologue else 'interruption'
        elif media:
            reason = 'follow-up' if follow and not long_media else 'media-unaddressed'
        elif monologue:
            reason = 'monologue'
        else:
            reason = 'open'
        metrics = {'outcome': 'replied', 'reason': reason, 'interrupted': False, 'tool': False,
                   'latency_ms': None, 'words': words, 'duration_ms': round(duration * 1000)}
        if reason in ('media-unaddressed', 'monologue'):
            return False, dict(metrics, outcome='gated')
        if reason in ('addressed', 'push-to-talk'):
            self.clarified = False
        self.last_turn['opens'] = reason in OPENS_FOLLOW_UP or (reason == 'merged' and turn['opens'])
        self.accepted_at = now
        protected = reason in ('addressed', 'push-to-talk') or (reason == 'merged' and turn['protected'])
        self.pending = dict(metrics, ended=now, opens=self.last_turn['opens'], protected=protected)
        return True, None

    # --- Nodie's reply --------------------------------------------------------------------------
    def reply_audio_started(self):
        if self.pending is not None and self.pending['latency_ms'] is None:
            self.pending['latency_ms'] = round((self.clock() - self.pending['ended']) * 1000)

    def tool_called(self):
        if self.pending is not None:
            self.pending['tool'] = True

    def clarify_allowed(self):
        """She asks "Was that for me?" at most once until she is next addressed."""
        return not self.clarified

    def addressed_turn(self):
        """The reply in progress answers speech that used her name or push-to-talk."""
        return bool(self.pending and self.pending.get('protected'))

    def silence_allowed(self):
        """Her name and push-to-talk are the guaranteed way to be answered: never silenced."""
        return not self.addressed_turn()

    def assistant_finished(self, text, more_coming=False):
        """Her speech ended. Answering someone who addressed her opens the follow-up window
        (while media plays); a clarifying "Was that for me?" never does. Returns final metrics."""
        clarifying = is_clarification(text)
        if clarifying:
            self.clarified = True
        self.assistant_done_at = self.clock()
        self.window_open = bool(self.pending and self.pending.get('opens')) and not clarifying
        self.assistant_asked = (text or '').rstrip().endswith('?') and not clarifying
        self.accepted_at = None
        self.held = []
        return None if more_coming else self._finish()

    def silenced(self):
        """The model judged the turn not meant for her: nothing was spoken, the turn is dropped.
        Returns the turn's metrics (outcome 'silent'), or None if no user turn was pending."""
        metrics = self._finish()
        return None if metrics is None else dict(metrics, outcome='silent')

    def dropped_starts(self):
        """STT start times of the last turn's words, to forget them after a gate or silence."""
        return list((self.last_turn or {}).get('starts') or [])

    def _finish(self, interrupted=False):
        pending, self.pending = self.pending, None
        self.accepted_at = None
        if pending is None:
            return None
        pending.pop('ended', None)
        pending.pop('opens', None)
        pending.pop('protected', None)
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


def is_silent(text):
    """The whole reply is the "not for me" sentinel, e.g. <silent>, [silent], silent."""
    return bool(SILENT.fullmatch(text or ''))


def starts_silent(text):
    """The reply opens with a bracketed sentinel: suppress it whatever follows."""
    return bool(SILENT_MARKER.match(text or ''))


def could_be_silent(text):
    """Text so far could still grow into the sentinel, so it must not reach speech yet."""
    return bool(SILENT_PREFIX.fullmatch((text or '').lower()))


def strip_sentinel(delta):
    """A sentinel in the middle of a reply ("Okay. <silent>") is never spoken."""
    return SILENT_ANYWHERE.sub('', delta) if isinstance(delta, str) else delta


async def guard_reply(make_stream, messages, previous, on_repeat=None, on_silent=None,
                      allow_silence=True, allow_clarify=True, allow_repeat=False):
    """Stream reply words to speech, holding back only words that could still be the <silent>
    sentinel, a disallowed "Was that for me?", or the start of a repeat of the previous reply.
    - A sentinel reply is never spoken: the stream stops and on_silent() is called. When silence is
      not allowed (she was addressed by name), it is regenerated once with ADDRESSED_NUDGE and then
      replaced by ADDRESSED_FALLBACK.
    - A second "Was that for me?" (allow_clarify False) is treated as silence.
    - A reply repeating the previous one (unless allow_repeat) is cut before it is spoken,
      regenerated once with a nudge, and replaced by REPEAT_FALLBACK (or silence) if it repeats.
    Non-text chunks (tool calls) release anything held and pass through."""
    prev = words_of(previous)
    guard_repeat = len(prev) >= REPEAT_MIN_WORDS and not allow_repeat
    nudge = None
    for attempt in range(2):
        stream = make_stream(messages if nudge is None else nudged(messages, nudge))
        held, released, outcome = [], False, None
        maybe_silent, maybe_repeat, maybe_clarify = True, guard_repeat, not allow_clarify
        try:
            async for delta in stream:
                if released:
                    delta = strip_sentinel(delta)
                    if not isinstance(delta, str) or delta.strip():
                        yield delta
                    continue
                if not isinstance(delta, str):
                    released = True
                    for h in held:
                        h = strip_sentinel(h)
                        if h.strip():
                            yield h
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
                    spoken = ' '.join(words_of(text))
                    maybe_clarify = any(c.startswith(spoken) for c in CLARIFICATIONS)
                if not (maybe_silent or maybe_repeat or maybe_clarify):
                    released = True
                    for h in held:
                        h = strip_sentinel(h)
                        if h.strip():
                            yield h
                    held = []
            if outcome is None and not released:
                text = ''.join(held)
                if is_silent(text) or (maybe_clarify and is_clarification(text)):
                    outcome = 'silent'
                elif maybe_repeat and words_of(text) == prev:
                    # A short previous reply counts as repeated only if this reply ends where it ended.
                    outcome = 'repeat'
        finally:
            close = getattr(stream, 'aclose', None)
            if outcome is not None and close is not None:
                await close()
        if outcome is None:
            for h in held:
                h = strip_sentinel(h)
                if h.strip():
                    yield h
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
