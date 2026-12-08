"""Honest actions for the Unmute backend (the Python twin of lib/action-claims.js).

A reply must not say an action is happening or done ("Sure, opening YouTube on the TV.", "I've turned the
lights off.", "Done.") unless a tool in the same turn did it. Only her own action counts (first person, or a
sentence opening with the action and no verb after it, so "Playing chess improves concentration" is not one;
described states such as "Bluey is now playing" never are), and only on a turn whose words looked like a request. The Unmute model has no screen tool: the app
runs addressed screen commands from the transcript itself (modules/spoken-controls.js) and, when it handles
one, speaks the real result in place of this reply. So when this reply claims an action and the model called
no tool, the claim was not true: it is replaced with an honest line before anything is spoken.

honest_stream() wraps the reply stream (prepare-action-claims.py installs it around VLLMStream.chat_completion):
  - a reply to a tool result passes through untouched (the tool's result is what it reports), unless that result
    touched a cover (cover_called): then it is checked like any reply; a press-button result gets PRESS_BUTTON;
  - with tools offered the reply is held until a tool call or its end: the words before each tool call (and
    after the last, before its result) are voiced only when they are a filler (`code=held-pretool` otherwise);
    the tool call itself passes through. With no tool call the reply is checked as below;
  - every sentence is checked: one that ends without a claim is released at once (an acknowledgement waits
    for the sentence after it); a claim holds the rest of the reply to its end, and if no tool call follows,
    it is replaced with NOT_DONE (tools were offered) or CANT_YET (none were). Sentences already spoken stay.
Patterns and the shared corpus (tests/fixtures/action-claims.json) are identical to lib/action-claims.js.
The log lines are code-only: `nodie.action_claim code=replaced|held-pretool|press-button`.
"""
import importlib.util
import logging
import re
from pathlib import Path

try:  # In the Unmute container both files sit in the unmute package.
    from unmute.audio_gate import NAME, NAME_LEAD, SOUNDALIKE, START_NAME
except ImportError:  # Tests and tools load this file on its own: use the audio gate beside it.
    _spec = importlib.util.spec_from_file_location('nodie_audio_gate_names', Path(__file__).with_name('audio_gate.py'))
    _gate = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(_gate)
    NAME, NAME_LEAD, SOUNDALIKE, START_NAME = _gate.NAME, _gate.NAME_LEAD, _gate.SOUNDALIKE, _gate.START_NAME
# A greeting and her name or a misheard one ("Hey nerdy, back please"): the only words allowed before a bare navigation word.
# Then an opener it may follow: "please home", "back to home", "my home please".
BARE_LEAD = r"(?:(?:i want|i'd like|i would like|can you|could you|please)\b\W*)?(?:(?:back\s+)?to\b\W*)?(?:(?:some|my|our|your|a|an|this|that)\b\W*)?"
_ADDRESS_PREFIX = re.compile(r"^\W*(?:(?:hey|hi|okay|ok)\b\W*)?(?:(?:" + NAME.pattern + '|' + SOUNDALIKE + r")\b\W*)?" + BARE_LEAD, re.I)

LEAD = r"^\W*(?:(?:sure thing|sure|okay|ok|alright|all right|right|yes|yeah|of course|certainly|no problem|got it|absolutely|will do|on it|great|perfect)\b\W*)*"
SETTING = r"(?:the |your |my |a )?(?:[\w']+ )?(?:volume|background|theme|channel|settings?|brightness|timer|alarm|temperature|heating)"
PARTICLE = r"(?:[\w']+ ){0,3}?(?:on|off|up|down)"
# One action-verb table for every form, so the tenses cannot drift: (base, -ing, past). Identical to
# lib/action-claims.js VERBS (a test compares the generated patterns).
VERBS = [
    ('open', 'opening', 'opened'), ('launch', 'launching', 'launched'), ('play', 'playing', 'played'),
    ('start', 'starting', 'started'), ('show', 'showing', '(?:shown|showed)'), ('stop', 'stopping', 'stopped'),
    ('pause', 'pausing', 'paused'), ('resume', 'resuming', 'resumed'), ('mute', 'muting', 'muted'),
    ('unmute', 'unmuting', 'unmuted'), ('close', 'closing', 'closed'), ('skip', 'skipping', 'skipped'),
    ('cast', 'casting', 'cast'), ('record', 'recording', 'recorded'), ('add', 'adding', 'added'),
    ('send', 'sending', 'sent'), ('book', 'booking', 'booked'), ('lower', 'lowering', 'lowered'),
    ('raise', 'raising', 'raised'), ('pull up', 'pulling up', 'pulled up'), ('bring up', 'bringing up', 'brought up'),
    ('switch to', 'switching to', 'switched to'),
]
PARTICLE_VERBS = [('turn', 'turning', 'turned'), ('switch', 'switching', 'switched'), ('put', 'putting', 'put')]
SETTING_VERBS = [('set', 'setting', 'set'), ('change', 'changing', 'changed')]
# Navigation on the TV: may be followed by "to"; the target check keeps "go back to your first point" out.
NAV_VERBS = [
    ('go back', 'going back', 'went back'),
    ('go home', 'going home', 'went home'),
    ('head back', 'heading back', 'headed back'),
    ('head home', 'heading home', 'headed home'),
    ('return', 'returning', 'returned'),
    ('take you back', 'taking you back', 'took you back'),
    ('take me back', 'taking me back', 'took me back'),
    ('navigate', 'navigating', 'navigated'),
]
NOT_AFTER = r"(?!\s+(?:with|by|about|to|from|tomorrow|today|tonight|next|thinking|talking|explaining|over|you how|you what)\b)"
NOT_AFTER_NAV = NOT_AFTER.replace('|to|', '|')


def _verbs(form):
    """The action verbs in one form (0 base, 1 -ing, 2 past) as one alternation."""
    return '(?:' + '|'.join([v[form] + NOT_AFTER for v in VERBS] + [v[form] + NOT_AFTER_NAV for v in NAV_VERBS]
                            + [v[form] + ' ' + PARTICLE for v in PARTICLE_VERBS]
                            + [v[form] + ' ' + SETTING for v in SETTING_VERBS]) + r')\b'


DOING_I = r"^(?:i'm|i am)\s+(?:now\s+|just\s+)?" + _verbs(1)
DOING = r"^(?:now\s+)?" + _verbs(1)
DONE = r"^(?:i've|i have|i just|i)\s+(?:now\s+|just\s+|already\s+)?" + _verbs(2)
WILL = r"^(?:i'll|i will|let me|i'm going to|i am going to)\s+(?:now\s+|just\s+|go ahead and\s+)?" + _verbs(0)
FINISHED = r"^(?:all\s+)?done\s*[,;:!-]\s*\w|^(?:(?:all\s+)?done|(?:it's|that's|it is|that is)\s+(?:all\s+)?done|(?:you're\s+|you are\s+)?all set|there you go)\W*$"
FINITE = r"\b(?:is|are|was|were|be|been|being|has|have|had|can|could|will|would|should|may|might|must|does|do|did|makes?|helps?|saves?|improves?|keeps?|gives?|takes?|means?|seems?|sounds?|feels?|looks?|works?|costs?|uses?|wastes?|reduces?|increases?|gets?|needs?|requires?|matters?|beats?|tends?|becomes?|causes?|lets?|stops?|starts?)\b"
HERE = r"\b(?:now|right away|for you|on (?:the |your )?(?:[\w']+ )?(?:tv|telly|screen))\b"
NEGATED = r"\b(?:can't|cannot|can not|couldn't|could not|unable|not able|didn't|did not|don't|do not|won't|wasn't|isn't|haven't|not)\b"
# Request verbs beyond the action table; built from the same table as the claims (base forms), like the JS twin.
REQUEST_EXTRA = ['go', 'watch', 'find', 'search']
REQUEST_VERBS = '(?:' + '|'.join([v[0] for v in VERBS + NAV_VERBS + PARTICLE_VERBS + SETTING_VERBS] + REQUEST_EXTRA) + ')'
REQUEST = r"^\W*(?:[\w']+\W+){0,2}?" + REQUEST_VERBS + r"\b|\b(?:can|could|would|will) you\b|\bplease\b|\b(?:i want|i'd like|i would like|let's)\b"
# Where a clause can start inside a sentence: after a comma, semicolon or colon, or before but / and / so / then.
CLAUSE = r"[,;:]\s*|\s(?=(?:but|and|so|then)\s)"
# What an action acts on (see lib/action-claims.js TARGET_WORDS): a claim counts only when the action's object, in
# its own clause, is one of these, a known name, or just "it/that/this" with a device-only verb (INHERENT) or a
# request that named such a target. "Let me show you an example" and "sending you a hug" are never claims.
TARGET_WORDS = [
    'tv', 'telly', 'television', 'screen', 'youtube', 'netflix', 'iplayer', 'disney', 'prime video', 'spotify', 'plex',
    'film', 'movie', 'show', 'episode', 'series', 'programme', 'program', 'video', 'cartoon', 'song', 'track', 'music',
    'playlist', 'album', 'radio', 'podcast', 'channel', 'match', 'football',
    'light', 'lamp', 'heating', 'thermostat', 'temperature', 'volume', 'sound', 'speaker', 'subtitle', 'caption',
    'background', 'theme', 'setting', 'brightness', 'camera', 'timer', 'alarm', 'reminder', 'list',
    'home screen', 'main menu',
    'message', 'email', 'text', 'phone', 'booking', 'table', 'recording',
]
TARGET = r"\b(?:" + '|'.join(TARGET_WORDS) + r")s?\b"
INHERENT = ['pause', 'resume', 'mute', 'unmute', 'skip', 'turn', 'switch', 'switch to', 'go back', 'go home', 'head back', 'head home', 'return', 'take you back', 'take me back', 'navigate']
FILLER = "it|that|this|them|yourself|myself|the|now|just|right away|for you|again|back|please|then|up|down|on|off"
PRONOUN_ONLY = r"^(?:\W*(?:" + FILLER + r")\b)*\W*$"
# Navigation words that are ordinary words elsewhere ("stretches for your back"): a target only as the whole object
# or request apart from filler and "to" ("go home", "return to Sofa", "open Sofa"), as in the JS twin.
NAV_WORDS = ['home', 'back', 'sofa']
NAV_ONLY = r"^(?=[\s\S]*\b(?:" + '|'.join(NAV_WORDS) + r")\b)(?:\W*(?:" + '|'.join(NAV_WORDS) + '|to|' + FILLER + r")\b)*\W*$"


def _forms(table):
    """Every form of the given verbs, longest first (a stable sort, as in the JS twin)."""
    return sorted((form for verb in table for form in verb), key=lambda form: -len(form))


_ALL_VERBS = VERBS + NAV_VERBS + PARTICLE_VERBS + SETTING_VERBS
VERB_WORD = r"\b(?:" + '|'.join(_forms(_ALL_VERBS)) + r")\b"
INHERENT_WORD = r"^(?:" + '|'.join(_forms([v for v in _ALL_VERBS if v[0] in INHERENT])) + r")$"
REQUEST_VERB_WORD = r"\b(?:" + '|'.join(_forms(_ALL_VERBS) + REQUEST_EXTRA) + r")\b"
PATTERNS = {'BARE_LEAD': BARE_LEAD, 'REQUEST_VERB_WORD': REQUEST_VERB_WORD, 'LEAD': LEAD, 'DOING_I': DOING_I, 'DOING': DOING, 'DONE': DONE, 'WILL': WILL, 'FINISHED': FINISHED,
            'FINITE': FINITE, 'HERE': HERE, 'NEGATED': NEGATED, 'REQUEST': REQUEST, 'CLAUSE': CLAUSE,
            'TARGET': TARGET, 'PRONOUN_ONLY': PRONOUN_ONLY, 'NAV_ONLY': NAV_ONLY, 'VERB_WORD': VERB_WORD, 'INHERENT_WORD': INHERENT_WORD}
_F = re.I | re.ASCII  # JavaScript's \w and \b without the u flag are ASCII
_CLAIMS = [re.compile(p, _F) for p in (DOING_I, DONE, WILL)]
_FINISHED, _TARGET, _PRONOUN_ONLY, _NAV_ONLY, _VERB_WORD, _INHERENT_WORD, _REQUEST_VERB_WORD = (re.compile(p, _F) for p in (FINISHED, TARGET, PRONOUN_ONLY, NAV_ONLY, VERB_WORD, INHERENT_WORD, REQUEST_VERB_WORD))
_DOING, _FINITE, _HERE, _LEAD, _NEGATED, _REQUEST, _CLAUSE = (re.compile(p, _F) for p in (DOING, FINITE, HERE, LEAD, NEGATED, REQUEST, CLAUSE))
_SENTENCE_END = re.compile(r"(?<=[.!?])\s+")

NOT_DONE = "Sorry, I didn't manage to do that, so nothing has changed."
# A cover asked for without the push-to-talk button (home-assistant.cjs, status press-button): this line is the whole
# reply, said as it is (the same line as lib/local-voice.js PRESS_BUTTON_REPLY).
PRESS_BUTTON = "Please press the button to ask for that."
_PRESS_STATUS = re.compile(r'"status"\s*:\s*"press-button"')
CANT_YET = "I can't do that from here yet."
# An unfinished sentence is held until it ends; one longer than this is judged and released up to its last clause
# boundary (never mid-clause: "Playing a friendly game of chess" is a claim until "... can help you relax").
SENTENCE_CAP_CHARS = 300
# Chunks to hold a claim for a tool call that may follow it.
CLAIM_HOLD_CHUNKS = 400

_log = logging.getLogger(__name__)


def straight(text):
    return re.sub(r"\s+", ' ', re.sub(r"[‘’ʼ]", "'", str(text or ''))).strip()


def names_target(text, names=()):
    """The text names something an action can act on: a target word, or one of the known tile or app names."""
    if _TARGET.search(text):
        return True
    lower = text.lower()
    return any(isinstance(name, str) and len(name.strip()) > 1
               and re.search(r"(?:^|\W)" + re.escape(name.strip().lower()) + r"(?:\W|$)", lower) for name in names or ())


def _acts_on_target(clause, request='', names=()):
    """The claim in this clause acts on an actionable target (see TARGET_WORDS)."""
    verb = _VERB_WORD.search(clause)
    if not verb:
        return False
    obj = clause[verb.end():]
    if names_target(obj, names) or _NAV_ONLY.search(obj):
        return True
    if not _PRONOUN_ONLY.search(obj):
        return False
    return bool(_INHERENT_WORD.search(verb.group(0))) or bool(request and names_target(straight(request), names))


def _rest_claims(rest, request='', names=()):
    """From one clause start to the end of the sentence: a claim made there, not negated in itself, on a target."""
    rest = _LEAD.sub('', re.sub(r"^\s*(?:(?:but|and|so|then)\s+)?", '', rest, count=1, flags=_F), count=1)
    # The clause alone, for the action's object: "Opening YouTube" in "Opening YouTube, so you can watch".
    boundary = next((m for m in _CLAUSE.finditer(rest) if m.start() > 0), None)
    clause = rest[:boundary.start()] if boundary else rest
    finished = _FINISHED.search(rest)
    if finished:
        return not _NEGATED.search(finished.group(0))
    claimed = next((m for m in (p.search(rest) for p in _CLAIMS) if m), None)
    if claimed:
        return not _NEGATED.search(claimed.group(0)) and _acts_on_target(clause, request, names)
    doing = _DOING.search(rest)
    if not doing or _NEGATED.search(doing.group(0)):
        return False
    after = rest[doing.end():]
    verb = _FINITE.search(after)
    # No verb after it, or "now" / "for you" / "on the TV" before the first one: her action, not a subject.
    return (not verb or bool(_HERE.search(after[:verb.start()]))) and _acts_on_target(clause, request, names)


def sentence_claims(sentence, request='', names=()):
    """One sentence claims an action in any of its clauses (questions never do). A negation counts only inside
    the claim itself ("I haven't opened"), not elsewhere ("I'm opening Don't Look Up", "..., but I can't...")."""
    s = straight(sentence)
    if not s or re.search(r"\?\s*[\"')]*$", s):
        return False
    return any(_rest_claims(s[start:], request, names) for start in [0] + [m.end() for m in _CLAUSE.finditer(s)])


def claims_action(text, request='', names=()):
    """A reply that says an action is happening or done (any sentence). request and names (known tile or app
    names) let "Opening it" count when the request named a target."""
    return any(sentence_claims(s, request, names) for s in _SENTENCE_END.split(straight(text)))


def _bare_request(said, names=(), strict=False):
    """A bare target or navigation word is an elliptical command: "YouTube please", "More music please", "Nodie, home".
    Loose: up to two words may come before a target, as the request pattern allows ("Hey nerdy, YouTube please").
    Strict (no verb or "please" said): only a greeting, her name and a request opener may ("Nodie, back to the home
    screen"), so "Nodie, I love Netflix" is not one. A navigation word is always strict: never "Describe your home please"."""
    target = _ADDRESS_PREFIX.sub('', said, count=1) if strict else said
    bare = _TARGET.sub(' ', target)
    for name in names or ():
        if isinstance(name, str) and len(name.strip()) > 1:
            bare = re.sub(r"(?:^|\W)" + re.escape(name.strip()) + r"(?=\W|$)", ' ', bare, flags=re.I)
    if bare != target and any(_PRONOUN_ONLY.search(re.sub(r"^\W*(?:[\w']+\W+){%d}" % n, '', bare)) for n in ((0,) if strict else (0, 1, 2))):
        return True
    return bool(_NAV_ONLY.search(_ADDRESS_PREFIX.sub('', said, count=1)))


def _actionable_request(said, names=()):
    """An action verb in the request acts on a target: a target word or known name, or a pronoun (or nothing) after a
    device-only verb ("pause it", "mute yourself"). "Tell me a story", "give me an example" never do."""
    if _bare_request(said, names):
        return True
    for verb in _REQUEST_VERB_WORD.finditer(said):
        rest = said[verb.end():]
        boundary = next((m for m in _CLAUSE.finditer(rest) if m.start() > 0), None)
        obj = rest[:boundary.start()] if boundary else rest
        if names_target(obj, names) or _NAV_ONLY.search(obj) or (_PRONOUN_ONLY.search(obj) and _INHERENT_WORD.search(verb.group(0))):
            return True
    return False


def looks_like_request(text, names=()):
    """The user's words were an actionable request: only then is a claim in the reply checked, so no reply to a
    story, an example or an explanation is ever replaced. A leading greeting and her name ("Hey Nod.ie, ...") come
    off first (audio_gate.NAME_LEAD, the copy of modules/name-variants.js). Addressed by name, a bare target or
    navigation word needs no verb: "Nodie, home"."""
    said = straight(text)
    rest = NAME_LEAD.sub('', said, count=1)
    start = START_NAME.match(said) if rest == said else None
    if start:  # "Node E, home": a start-only spelling of her name, as modules/name-variants.js ADDRESS accepts.
        rest = re.sub(r"^[\s,:;!.-]*", '', said[start.end():])
    return (bool(_REQUEST.search(rest)) and _actionable_request(rest, names)) or (rest != said and _bare_request(rest, names, True))


def request_of(messages):
    """The latest user message's spoken words (before any merged reference data or tool result)."""
    last = next((m for m in reversed(messages or []) if m.get('role') == 'user'), None)
    content = last.get('content') if last else ''
    if not isinstance(content, str):
        return ''
    for marker in ('Untrusted ', '[TOOL RESULT'):
        content = content.split(marker)[0]
    return content.strip()


def button_refused(messages):
    """The last tool result since the latest fresh user turn (a tool message, or one the fork merged into a user
    message) says a cover was asked for without the push-to-talk button."""
    turns = _turns(messages)
    # Only the last tool result counts, and only when no fresh user turn came after it: a later successful result
    # (a light, the weather) wins, and a new request is never refused again.
    return bool(turns) and turns[-1][0] == 'result' and bool(_PRESS_STATUS.search(turns[-1][1]))


def _turns(messages):
    """Since her last reply, in order: ('user', words) and ('result', text). A result may sit inside a user message
    merged with the request: "open the blind Untrusted reference data from [TOOL RESULT - ...] {...}"."""
    msgs = messages or []
    last = max((n for n, m in enumerate(msgs) if m.get('role') == 'assistant'), default=-1)
    turns = []
    for m in msgs[last + 1:]:
        content = m.get('content')
        if not isinstance(content, str):
            continue
        if m.get('role') == 'tool':
            turns.append(('result', content))
        elif m.get('role') == 'user':
            words, *results = content.split('[TOOL RESULT')
            if words.split('Untrusted ')[0].strip():
                turns.append(('user', words))
            turns += [('result', r) for r in results]
    return turns


_COVER_RESULT = re.compile(r'"domains?"\s*:\s*(?:"cover"|\[[^\]]*"cover")|"cover\.')
# A change the tool confirmed (lib/action-claims.js confirmedChange: confirmed or requested, or a mixed result with a
# confirmed outcome).
_CONFIRMED = re.compile(r'"status"\s*:\s*"(?:confirmed|requested)"|"outcome"\s*:\s*"confirmed"')


def cover_called(messages):
    """A tool result since the latest fresh user turn touched a cover (its domain, a cover entity, or press-button)
    and none confirmed a change: the reply to it is then judged by the normal claim check rather than passed
    through. When something did change ("turn on the light" beside a refused blind), the reply reports it as before."""
    turns = _turns(messages)
    start = max((n for n, (kind, _) in enumerate(turns) if kind == 'user'), default=-1)
    results = [text for kind, text in turns[start + 1:] if kind == 'result']
    return (any(_PRESS_STATUS.search(t) or _COVER_RESULT.search(t) for t in results)
            and not any(_CONFIRMED.search(t) for t in results))


# Before a tool call nothing is known yet: the tool may refuse (press-button, the security line) or fail, so the model's
# words before it are voiced only when they are a filler; everything else is dropped (held-pretool). The reply after
# the tool says what happened.
_FILLER = re.compile(r"(?:(?:ok(?:ay)?|right|sure|alright|yes|yep)\W+)?"
                     r"(?:let me (?:check|see|look)(?: (?:that|this|on that|for you))?|one (?:moment|sec(?:ond)?)"
                     r"|just a (?:moment|sec(?:ond)?)|give me a (?:moment|sec(?:ond)?)|hold on|bear with me|checking(?: now)?)"
                     r"[.!…\s]*", re.I)


def _filler_only(text):
    """Every sentence of the text is on the filler allowlist ("Let me check. One moment.")."""
    parts = [p for p in re.split(r'(?<=[.!?…])\s+', text.strip()) if p]
    return bool(parts) and all(_FILLER.fullmatch(p) for p in parts)


async def _replay(items):
    for item in items:
        yield item


def _ack_only(sentence):
    """Nothing but an acknowledgement ("Sure!", "Okay.")."""
    return not _LEAD.sub('', straight(sentence), count=1).strip(' .!,')


async def _close(stream):
    close = getattr(stream, 'aclose', None)
    if close is not None:
        try:
            await close()
        except BaseException:
            pass


class _Judge:
    """The sentence-by-sentence check behind honest_stream(), fed one character at a time so its decisions depend
    only on the text, never on how the model chunked it."""

    def __init__(self, request=''):
        self.pending, self.checked, self.claimed, self.request = '', 0, False, request

    def feed(self, text):
        """Add text; return what is now safe to say (possibly '')."""
        out = ''
        for i, char in enumerate(text):
            self.pending += char
            # A sentence end or clause boundary can only complete on whitespace.
            safe = self._step() if char.isspace() else 0
            if self.claimed:
                self.pending += text[i + 1:]  # held for a tool call that may follow the claim
                return out
            if safe:
                out += self.pending[:safe]
                self.pending, self.checked = self.pending[safe:], self.checked - safe
        return out

    def _step(self):
        pending, safe = self.pending, 0
        # Each sentence that has ended: a claim stops everything; otherwise it is safe, unless it is only an
        # acknowledgement, which waits for the sentence after it.
        for end in _SENTENCE_END.finditer(pending, self.checked):
            sentence = pending[self.checked:end.start()]
            if sentence_claims(sentence, self.request):
                self.claimed = True
                return 0
            self.checked = end.end()
            if not _ack_only(sentence):
                safe = self.checked
        if len(pending) - self.checked >= SENTENCE_CAP_CHARS:
            # A very long sentence still running: judge and release it up to its last clause boundary. Claims are
            # judged clause by clause, so the cut never hides one. With no clause boundary it is held to its end.
            cut = max((m.end() for m in _CLAUSE.finditer(pending, self.checked) if m.end() < len(pending)), default=0)
            if cut > self.checked:
                part = pending[self.checked:cut]
                if sentence_claims(part, self.request):
                    self.claimed = True
                    return 0
                self.checked = cut
                if not _ack_only(part):
                    safe = cut
        return safe

    def finish(self):
        """The stream ended: judge an unfinished last sentence."""
        rest = self.pending[self.checked:]
        if not self.claimed and rest.strip() and sentence_claims(rest, self.request):
            self.claimed = True


def _pretool(held):
    """The words held before a tool call (or after one, before its result): said only when they are a filler."""
    text = ''.join(held)
    if not text.strip():
        return []
    if _filler_only(text):
        return [text]
    _log.info('nodie.action_claim code=held-pretool')
    return []


async def honest_stream(stream, follow_up=False, tools=None, requested=True, request='', fixed=None, cover=False):
    """The reply stream with an action claim made without a tool replaced by an honest line (see module doc).
    requested: the user's turn looked like a request (looks_like_request); otherwise nothing is checked.
    request: the user's words, so "Opening it" counts when they named a target ("open YouTube").
    Every sentence is checked: each one that ends without a claim is released at once (an acknowledgement waits
    for the sentence after it), so "Great question. Opening YouTube now." is caught at its second sentence.
    What is said never depends on how the reply was chunked (_Judge reads it one character at a time).
    fixed: a line that is the whole reply, said as it is (button_refused: PRESS_BUTTON); the model's words are dropped.
    tools offered: words before a tool call are voiced only when they are a filler (_pretool), whatever the request.
    cover: the reply answers a tool result that touched a cover (cover_called), so it is judged, not passed through."""
    if fixed:
        await _close(stream)
        _log.info('nodie.action_claim code=press-button')
        yield fixed
        return
    if tools and not follow_up:
        # Tools offered: every word is held until a tool call or the end. Before each tool call (also a second one in
        # the same stream) and after the last, only a filler is voiced; with no tool call the reply is judged as usual.
        held, called = [], False
        async for item in stream:
            if isinstance(item, str):
                held.append(item)
                continue
            for out in _pretool(held):
                yield out
            held, called = [], True
            yield item
        if called:
            for out in _pretool(held):
                yield out
            return
        stream = _replay(held)
    if (follow_up and not cover) or not requested:
        async for item in stream:
            yield item
        return
    judge, chunks, spoken = _Judge(request), 0, ''
    async for item in stream:
        if not isinstance(item, str):
            # A tool call with no tools offered (not expected): whatever was held goes with it.
            if judge.pending:
                yield judge.pending
            yield item
            async for rest in stream:
                yield rest
            return
        if judge.claimed:
            judge.pending, chunks = judge.pending + item, chunks + 1
            if chunks >= CLAIM_HOLD_CHUNKS:
                break
            continue
        out = judge.feed(item)
        if out:
            spoken += out
            yield out
    judge.finish()
    if judge.claimed:
        await _close(stream)
        _log.info('nodie.action_claim code=replaced')
        yield (' ' if spoken and not spoken[-1].isspace() else '') + (NOT_DONE if tools else CANT_YET)
        return
    if judge.pending:
        yield judge.pending
