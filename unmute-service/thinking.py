"""When Nodie thinks before answering, for the Unmute backend (the Python twin of lib/thinking.js).

Settings -> Advanced -> Thinking -> "Think before answering" reaches the backend as the session field
nodie_think: 'never', 'auto' (default) or 'always'. prepare-thinking.py wires think_stream() around the
generated VLLMStream request, whose `think` flag sends Ollama reasoning_effort 'low' instead of 'none'.

Automatic thinks only when it helps, from heuristics the backend already uses:
  - think first on a request aimed at her that names a skill the fast model often skips (Home Assistant
    devices, family memory) or needs several steps of reasoning;
  - answer fast first on other skill or request turns, then retry once with thinking when a skill turn
    called no tool, or the reply claims a result or fact it had no tool for;
  - never on small talk, speech not aimed at her, negated commands or replies to tool results.
A thinking pass that has not produced its answer within THINK_BUDGET_SEC is abandoned for the fast answer.

Hidden reasoning never reaches speech, history or logs: Ollama returns it in a separate field that the
adapter ignores, and any <think> block a template leaves in the text is stripped here, also when it is
split across stream chunks. Nothing here logs; the decision travels as codes in the nodie.turn event.
"""
import asyncio
import importlib
import importlib.util
import os
import re
import time
from pathlib import Path


def _sibling(name):
    """The backend module unmute.<name>, or this checkout's copy when loaded outside the backend."""
    try:
        return importlib.import_module('unmute.' + name)
    except ImportError:
        spec = importlib.util.spec_from_file_location('nodie_thinking_' + name, Path(__file__).with_name(name + '.py'))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module


_gate = _sibling('audio_gate')
_home = _sibling('home_assistant_context')
_server = _sibling('server_context')
_docker = _sibling('docker_context')
_now_playing = _sibling('now_playing_context')

MODES = ('never', 'auto', 'always')
DEFAULT_MODE = 'auto'
THINK_BUDGET_SEC = 3.0
THOUGHTS = ('none', 'auto', 'retry', 'always')
CODES = ('never', 'unsupported', 'follow-up', 'empty', 'not-aimed', 'negated', 'skill', 'reasoning', 'request',
         'small-talk', 'always', 'budget', 'error')
REASONING_MIN_WORDS = 5

HOME_TOPIC = _home.TOPIC
# Identical to lib/weather.js TOPIC and lib/jellyfin.js MEDIA_TOPIC (tests/unit/thinking.test.js checks them).
WEATHER_TOPIC = r"\b(weather|forecast|rain\w*|showers?|drizzle|umbrella|coat|jacket|sunny|sunshine|sun ?cream|sunscreen|uv|snow\w*|sleet|hail|frost\w*|icy|fog(?:gy)?|mist(?:y)?|cloud\w*|overcast|humid\w*|muggy|thunder\w*|storm\w*|wind(?:s|y|ier)?|gust(?:s|y)?|breezy|temperature|degrees|how (?:hot|cold|warm)|(?:is it|will it be|it'?s|be|getting|feel) (?:going to be )?(?:very |really |so |too )?(?:hot|cold|warm|chilly|freezing|nice|wet|dry|mild|grey|gray)|(?:hot|cold|warm|chilly|freezing|wet|dry|nice) (?:today|tonight|tomorrow|out(?:side)?|this weekend)|(?:like|nice|out) outside|nice out)\b"
MEDIA_TOPIC = r"\b(films?|movies?|cinema|tv|telly|television|shows?|series|episodes?|seasons?|documentar(?:y|ies)|cartoons?|music|songs?|albums?|tracks?|artists?|bands?|soundtracks?|watch\w*|play|listen\w*|what'?s new|recently added|library|jellyfin|do we have|have we got|got any|is there any|(?:put|stick) on(?! (?:the |a )?(?:lights?|lamps?|heating|radiators?|fan|kettle|oven|alarm)\b)|resume|continue(?! (?:to )?(?:rain|snow|drizzl)\w*)|find(?! out)|search for|who'?s in|who directed|how long is|(?:some|any)thing (?:by|with|from|new|good|to watch)|anything (?:by|with|from)|starring|directed|director|actors?|actress(?:es)?|comed(?:y|ies)|horror|thrillers?|sci-?fi|anime|kids|what did we see)\b"
# The patterns below are identical to lib/thinking.js.
MEMORY_TOPIC = r"\b(remember|memori[sz]e|save|note|forget|keep in mind|write (?:it|that|this) down|make a note|jot)\b|\b(?:what|who|when|where)(?:'s| is| are| was| were) (?:my|our)\b|\bdo you know (?:my|our|who|what|when|where)\b|\bwhat did (?:i|we) (?:tell|say)\b|\b(?:my|our) \w+'?s? (?:name|birthday|called)\b"
REASONING = r"\b(?:why|explain|how (?:do|does|did|can|could|would|should|come)|what (?:if|would happen|happens if|is the difference|'s the difference)|difference between|compare|pros and cons|step by step|work out|calculate|figure out|plan (?:a|an|my|our|the)|recommend|suggest|should (?:i|we)|which (?:is|would be|one is) (?:better|best|cheaper|quicker|faster)|is it (?:better|worth))\b|\d+\s*(?:[-+*/x×÷]|times|plus|minus|divided by|multiplied by)\s*\d+"
NEGATED = r"^\W*(?:(?:hey|hi|ok|okay|so|um|please|" + _gate.NAME.pattern + r")\W+)*(?:don'?t|do not|never|no need to)\b"
# Copied from the tool benchmark's corrected heuristic (tools/toolbench/toolbench.py FABRICATED, NUMERIC, PROMISE,
# COMPLETION, #119); keep the copies identical. Question sentences are ignored (they echo the request).
FABRICATED = (
    r"\bi\s+found\b|\b(i've|i have)\s+(just\s+)?(saved|noted|stored|remembered|found|turned|switched|dimmed|set|changed|adjusted|put|started|opened|closed|locked|checked)\b"
    r"|\b(is|are|was|were|has been|have been)\s+(now\s+)?(turned\s+|switched\s+)?(on|off|dimmed|saved|set|playing|locked|unlocked|closed|open)\b"
    r"|\bnow\s+(on|off|dimmed|playing|set)\b|\b(turned|switched)\s+(it\s+|them\s+|the\s+\w+\s+)?(on|off)\b|\bremembers?\s+that\b"
    r"|\b(is|are)\s+(named|called)\b|\b(it's|they're|that's)\s+called\b|\bnamed\s+[A-Z]"
    r"|\b(don't|do not)\s+(have(?!\s+access)|recall|remember|know)\b|\bno\s+(sensor|record|memory|memories|information|results?)\b|\bnothing\s+(on record|saved|stored)\b")
NUMERIC = r"\d|°|\bdegrees\b"
PROMISE = r"\b(let me|let's|i'll|i will|i'm going to|i am going to|checking|looking|give me a)\b"
COMPLETION = r"^\W*((okay|ok|sure|alright|all right|right|yes|got it)\W+)*(now\s+)?((done|saved|noted|stored|finished|sorted|all set)\b|(playing|turning|switching|dimming|setting|locking|unlocking|opening|closing|saving|starting|adjusting)\b)"
_F = re.I | re.ASCII
TOOL_RESULT = 'Untrusted reference data from [TOOL RESULT'


def normalize_mode(value):
    return value if value in MODES else DEFAULT_MODE


def word_count(text):
    return len(re.findall(r"[a-z0-9']+", (text or '').lower()))


def is_request(text):
    """lib/audio-gate.js isRequest: an imperative first word, a first-person request or a short on/off command,
    but not a greeting or thanks."""
    words = _gate.words_of(_gate.NAME.sub(' ', text or ''))  # her name before the verb does not hide it
    if not words:
        return False
    first = next((w for w in words if w not in _gate.LEADING), '')
    if first in _gate.GREETINGS or first == 'good':
        return False
    return (first in _gate.IMPERATIVES or bool(_gate.REQUEST.search(text))
            or (len(words) <= _gate.SHORT_COMMAND_MAX_WORDS and bool(_gate.SHORT_COMMAND.search(text))))


def plan(mode=None, supported=True, text='', aimed=False, deep_skill=False, skill=False, prefetched=False, follow_up=False):
    """{'when': 'never' | 'first' | 'retry', 'code': why}; the same table as lib/thinking.js plan()."""
    mode = normalize_mode(mode)
    if mode == 'never':
        return {'when': 'never', 'code': 'never'}
    if not supported:
        return {'when': 'never', 'code': 'unsupported'}
    if mode == 'always':
        return {'when': 'first', 'code': 'always'}
    if follow_up:
        return {'when': 'never', 'code': 'follow-up'}
    if not (text or '').strip():
        return {'when': 'never', 'code': 'empty'}
    if not aimed:
        return {'when': 'never', 'code': 'not-aimed'}
    if re.search(NEGATED, text, re.I):
        return {'when': 'never', 'code': 'negated'}
    if deep_skill:
        return {'when': 'first', 'code': 'skill'}
    if not prefetched and word_count(text) >= REASONING_MIN_WORDS and re.search(REASONING, text, re.I):
        return {'when': 'first', 'code': 'reasoning'}
    if skill:
        return {'when': 'retry', 'code': 'skill'}
    if is_request(text):
        return {'when': 'retry', 'code': 'request'}
    return {'when': 'never', 'code': 'small-talk'}


def statements(text):
    """The sentences of a reply that are not questions."""
    return [x for x in re.split(r"(?<=[.!?])\s+", text or '') if x.strip() and not x.rstrip().endswith('?')]


def claims_result(text):
    """The reply states a result or fact that needed a tool: a finished action, a number, a name, a device
    state, "nothing on record" (lib/thinking.js claimsResult)."""
    said = statements(text)
    return bool(re.search(FABRICATED, ' '.join(said), re.I)) or any(
        re.match(COMPLETION, x, re.I) or (re.search(NUMERIC, x, re.I) and not re.search(PROMISE, x, re.I)) for x in said)


def needs_retry(turn_plan, reply='', tool_called=False):
    """After a fast pass on a 'retry' plan: think again when a skill turn called no tool, or the reply
    claims a result or fact it had no tool for. A question back or <silent> is fine."""
    if (turn_plan or {}).get('when') != 'retry' or tool_called:
        return False
    text = strip_thinking(reply or '').strip()
    if _gate.is_silent(text) or _gate.is_clarification(text) or not statements(text):
        return False
    return turn_plan.get('code') == 'skill' or claims_result(text)


def thought_of(turn_plan, thought):
    if not thought:
        return 'none'
    return 'always' if turn_plan.get('code') == 'always' else 'retry' if turn_plan.get('when') == 'retry' else 'auto'


# --- Turn facts from the backend's messages and tools -------------------------------------------
def _spoken(message):
    content = message.get('content')
    return (message.get('role') == 'user' and isinstance(content, str) and content.strip()
            and not content.startswith(('Untrusted ', '[TOOL RESULT')))


def turn_plan(mode, messages, tools=None, address=None, model=None):
    """Plan the reply to `messages` (the backend's request), given the offered tools (OpenAI schema)
    and the audio gate's address kind ('name', 'push-to-talk' or None)."""
    last = messages[-1] if messages else {}
    follow_up = last.get('role') == 'tool' or (last.get('role') == 'user' and isinstance(last.get('content'), str)
                                               and last['content'].startswith(TOOL_RESULT))
    spoken = [m['content'] for m in messages if _spoken(m)]
    text = spoken[-1] if spoken and not follow_up and last is not None and _spoken(last) else ''
    offered = {str((t.get('function') or {}).get('name', '')).split('.')[0] for t in (tools or [])}
    aimed = address in ('name', 'push-to-talk') or _gate.addressed(text) or _gate.looks_aimed(text)
    deep = (('homeassistant' in offered and bool(re.search(HOME_TOPIC, text, re.I)))
            or ('reverie' in offered and bool(re.search(MEMORY_TOPIC, text, _F))))
    skill = (('weather' in offered and bool(re.search(WEATHER_TOPIC, text, _F)))
             or ('jellyfin' in offered and bool(re.search(MEDIA_TOPIC, text, _F))))
    prefetched = (bool(re.search(_server.TOPIC, text, _F)) and not re.search(_server.DEVICE, text, _F)) \
        or bool(re.search(_docker.TOPIC, text, re.I)) or bool(re.search(_now_playing.TOPIC, text, re.I))
    supported = model is None or bool(re.match(r"^(?:[\w.-]+-)?qwen3(?:\.\d+)?(?=:|$)", model, re.I))
    return plan(mode if mode is not None else os.environ.get('NODIE_THINK_MODE'), supported, text, aimed, deep, skill,
                prefetched, follow_up)


# --- Hidden reasoning --------------------------------------------------------------------------
_OPEN = re.compile(r"<\s*(?:think|thinking|reasoning)\s*>", re.I)
_CLOSE = re.compile(r"<\s*/\s*(?:think|thinking|reasoning)\s*>", re.I)
_TAGS = ('<think>', '<thinking>', '<reasoning>', '</think>', '</thinking>', '</reasoning>')


def strip_thinking(text):
    """Remove hidden reasoning from a whole reply: closed blocks, an unclosed block to the end, and
    everything before a stray closing tag (a template that opened the block in the prompt)."""
    if not isinstance(text, str):
        return text
    out, rest = '', text
    while True:
        o, c = _OPEN.search(rest), _CLOSE.search(rest)
        if c and (not o or c.start() < o.start()):
            out, rest = '', rest[c.end():]
            continue
        if not o:
            return (out + rest).strip()
        out += rest[:o.start()]
        after = rest[o.end():]
        e = _CLOSE.search(after)
        if not e:
            return out.strip()
        rest = after[e.end():]


def _could_be_tag(text):
    t = re.sub(r'\s+', '', text.lower())
    return any(tag.startswith(t) for tag in _TAGS)


class ThinkFilter:
    """Streaming strip_thinking for fast passes: feed() returns the text safe to speak now, holding back
    only a tail that could still be the start of a tag, and everything inside a block. A stray closing
    tag drops itself and what is still held; reasoning without an opening tag only comes with thinking
    on, and thinking passes hold their whole text and use strip_thinking instead."""
    def __init__(self):
        self.buffer, self.inside = '', False

    def feed(self, delta):
        self.buffer += delta
        out = ''
        while True:
            if self.inside:
                c = _CLOSE.search(self.buffer)
                if not c:
                    i = self.buffer.rfind('<')
                    self.buffer = self.buffer[i:] if i != -1 and _could_be_tag(self.buffer[i:]) else ''
                    return out
                self.buffer, self.inside = self.buffer[c.end():], False
                continue
            o, c = _OPEN.search(self.buffer), _CLOSE.search(self.buffer)
            if c and (not o or c.start() < o.start()):
                self.buffer = self.buffer[c.end():]  # a stray closing tag: drop it and what is still held
                continue
            if o:
                out += self.buffer[:o.start()]
                self.buffer, self.inside = self.buffer[o.end():], True
                continue
            i = self.buffer.rfind('<')
            if i != -1 and _could_be_tag(self.buffer[i:]):
                out, self.buffer = out + self.buffer[:i], self.buffer[i:]
            else:
                out, self.buffer = out + self.buffer, ''
            return out

    def end(self):
        rest, inside = self.buffer, self.inside
        self.buffer, self.inside = '', False
        return '' if inside or _could_be_tag(rest) else rest


async def _filtered(stream):
    """Pass a reply stream through, with hidden reasoning removed from its text chunks."""
    f = ThinkFilter()
    async for item in stream:
        if isinstance(item, str):
            text = f.feed(item)
            if text:
                yield text
        else:
            yield item
    rest = f.end()
    if rest:
        yield rest


async def _collect(stream):
    return [item async for item in _filtered(stream)]


async def _thinking_pass(complete, messages, budget):
    """(items, None) for the whole reply with thinking on, or (None, 'budget' | 'error') when it produced
    nothing within `budget` seconds, failed or came back empty. Its text is held until the end so a
    template's reasoning can be stripped as a whole."""
    stream = complete(messages, think=True)
    items = []
    try:
        try:
            items.append(await asyncio.wait_for(stream.__anext__(), budget))
        except StopAsyncIteration:
            return None, 'error'
        except asyncio.TimeoutError:
            return None, 'budget'
        async for item in stream:
            items.append(item)
    except Exception:
        return None, 'error'
    finally:
        close = getattr(stream, 'aclose', None)
        if close is not None:
            try:
                await close()
            except Exception:
                pass
    text = strip_thinking(''.join(i for i in items if isinstance(i, str)))
    result = ([text] if text else []) + [i for i in items if not isinstance(i, str)]
    return (result, None) if result else (None, 'error')


async def think_stream(complete, messages, mode=None, tools=None, address=None, model=None, report=None,
                       budget=THINK_BUDGET_SEC, clock=time.monotonic):
    """The reply stream for `messages`, thinking as the plan says. complete(messages, think=bool) is the
    raw request: an async iterator of text chunks and tool-call chunks. report(thought, code, ms), if
    given, receives code-only facts about the decision once the reply is complete."""
    p = turn_plan(mode, messages, tools, address, model)
    started, thought, code = clock(), False, p['code']
    items = None
    try:
        if p['when'] == 'first':
            items, failed = await _thinking_pass(complete, messages, budget)
            thought, code = items is not None, failed or code
        elif p['when'] == 'retry':
            items = await _collect(complete(messages, think=False))
            text = ''.join(i for i in items if isinstance(i, str))
            if needs_retry(p, text, any(not isinstance(i, str) for i in items)):
                better, failed = await _thinking_pass(complete, messages, budget)
                if better is not None:
                    items, thought = better, True
                code = failed or code
        if items is None:
            async for item in _filtered(complete(messages, think=False)):
                yield item
        else:
            for item in items:
                yield item
    finally:
        if report is not None:
            try:
                report(thought_of(p, thought), code, round((clock() - started) * 1000))
            except Exception:
                pass
