"""When Nodie thinks before answering, for the Unmute backend (the Python twin of lib/thinking.js).

Settings -> Advanced -> Thinking -> "Think before answering" reaches the backend as the session field
nodie_think: 'never', 'auto' (default) or 'always'. prepare-thinking.py wires think_stream() around the
generated VLLMStream request, whose `think` flag sends Ollama reasoning_effort 'low' instead of 'none'.

Automatic thinks only when it helps, from heuristics the backend already uses:
  - think first on a request aimed at her that names a skill the fast model often skips (Home Assistant
    devices, family memory) or needs several steps of reasoning;
  - on other skill turns (weather, media, downloads), answer fast but hold the reply until its first
    sentence (or FIRST_SENTENCE_CHUNKS chunks): a tool call, a question back or an honest "I can't" is
    kept and streamed on; a statement made without the tool is dropped and the request runs once more
    with thinking;
  - never on small talk, speech not aimed at her, a pure prohibition or a reply to a tool result.
Replies to a tool result never think. Once a write tool's result is back in a turn, the rest of the turn is
not offered write tools again, so a change cannot repeat; after a read they stay (search, then save).
A thinking pass that shows nothing within THINK_BUDGET_SEC is abandoned for a fast pass; once it starts
answering, its answer streams as it comes.

Hidden reasoning never reaches speech, history or logs: Ollama returns it in a separate field that the
adapter ignores, and any <think> block a template leaves in the text is stripped here, also when it is
split across stream chunks. The decision travels as codes in the nodie.turn event; the only log line here
is the code-only `nodie.write_guard code=repeat-write` when a repeated write is refused at execution.
"""
import asyncio
import importlib
import importlib.util
import json
import logging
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
# A skill turn's fast reply is judged on its first sentence, or on this many chunks (~tokens) if longer.
FIRST_SENTENCE_CHUNKS = 25
THOUGHTS = ('none', 'auto', 'retry', 'always')
CODES = ('never', 'unsupported', 'follow-up', 'empty', 'not-aimed', 'negated', 'skill', 'reasoning',
         'small-talk', 'always', 'budget', 'error')
REASONING_MIN_WORDS = 5
ANSWER_MAX_WORDS = 8

HOME_TOPIC = _home.TOPIC
# Identical to lib/weather.js TOPIC and lib/jellyfin.js MEDIA_TOPIC (tests/unit/thinking.test.js checks them).
WEATHER_TOPIC = r"\b(weather|forecast|rain\w*|showers?|drizzle|umbrella|coat|jacket|sunny|sunshine|sun ?cream|sunscreen|uv|snow\w*|sleet|hail|frost\w*|icy|fog(?:gy)?|mist(?:y)?|cloud\w*|overcast|humid\w*|muggy|thunder\w*|storm\w*|wind(?:s|y|ier)?|gust(?:s|y)?|breezy|temperature|degrees|how (?:hot|cold|warm)|(?:is it|will it be|it'?s|be|getting|feel) (?:going to be )?(?:very |really |so |too )?(?:hot|cold|warm|chilly|freezing|nice|wet|dry|mild|grey|gray)|(?:hot|cold|warm|chilly|freezing|wet|dry|nice) (?:today|tonight|tomorrow|out(?:side)?|this weekend)|(?:like|nice|out) outside|nice out)\b"
MEDIA_TOPIC = r"\b(films?|movies?|cinema|tv|telly|television|shows?|series|episodes?|seasons?|documentar(?:y|ies)|cartoons?|music|songs?|albums?|tracks?|artists?|bands?|soundtracks?|watch\w*|play|listen\w*|what'?s new|recently added|library|jellyfin|do we have|have we got|got any|is there any|(?:put|stick) on(?! (?:the |a )?(?:lights?|lamps?|heating|radiators?|fan|kettle|oven|alarm)\b)|resume|continue(?! (?:to )?(?:rain|snow|drizzl)\w*)|find(?! out)|search for|who'?s in|who directed|how long is|(?:some|any)thing (?:by|with|from|new|good|to watch)|anything (?:by|with|from)|starring|directed|director|actors?|actress(?:es)?|comed(?:y|ies)|horror|thrillers?|sci-?fi|anime|kids|what did we see)\b"
DOWNLOAD_TOPIC = r"\b(?:download\w*|torrent\w*|sonarr|radarr|transmission)\b|\b(?:ready|done|finished|here) yet\b|\bhow long (?:until|till|before)\b.*\b(?:ready|done|finished|here|watch)\b"
# The patterns below are identical to lib/thinking.js (tests/unit/thinking.test.js checks them).
MEMORY_TOPIC = r"\b(remember|memori[sz]e|save|note|forget|keep in mind|write (?:it|that|this) down|make a note|jot)\b|\b(?:what|who|when|where)(?:'s| is| are| was| were) (?:my|our)\b|\bdo you know (?:my|our|who|what|when|where)\b|\bwhat did (?:i|we) (?:tell|say)\b|\b(?:my|our) \w+'?s? (?:name|birthday|called)\b"
REASONING = r"\b(?:why|explain|how (?:do|does|did|can|could|would|should|come)|what (?:if|would happen|happens if|is the difference|'s the difference)|difference between|compare|pros and cons|step by step|work out|calculate|figure out|plan (?:a|an|my|our|the)|recommend|suggest|should (?:i|we)|which (?:is|would be|one is) (?:better|best|cheaper|quicker|faster)|is it (?:better|worth))\b|\d+\s*(?:[-+*/x×÷]|times|plus|minus|divided by|multiplied by)\s*\d+"
LEAD = r"^\W*(?:(?:hey|hi|ok|okay|so|um|please|" + _gate.NAME.pattern + r")\W+)*"
PROHIBITION = r"^(?:don't|dont|do not|never|no need to)\b"
NOT_PROHIBITION = r"^(?:(?:don't|dont|do not|never) forget|never mind|do not disturb|(?:don't|dont) you)\b"
CLAUSE = r"[,.;:!?]+|\b(?:but|instead|just|then|so)\b"
TAG_QUESTION = r"(?:,|\s)\s*(?:(?:isn't|aren't|wasn't|weren't|won't|wouldn't|don't|doesn't|didn't|can't|couldn't|shouldn't|haven't|hasn't)\s+(?:it|they|there|you|we|he|she|i|that)|right)\W*$"
BUT = r"\bbut\b"
PROMISE = r"\b(let me|let's|i'll|i will|i'm going to|i am going to|checking|looking|give me a)\b"
REFUSAL = r"\b(?:i\s*(?:can't|cannot|can not|am not able|am unable|'m not able|'m unable)|i\s+(?:don't|do not) (?:have (?:access|a way)|know)|i(?:'m| am) not sure|(?:isn't|is not) available|unavailable)\b"
ACK = r"^\W*(?:(?:okay|ok|sure|sure thing|alright|all right|right|yes|yeah|got it|of course|certainly|hmm|well|great|no problem|no worries|good question|great question|happy to help|oh|ah|sorry)\W*)+$"
ASKS_FOR = r"^\W*(?:please\W+)?(?:can|could|would|will) you\b"
_F = re.I | re.ASCII
TOOL_RESULT = '[TOOL RESULT'
# Tools that change something (Home Assistant devices and music, Jellyfin playback, memory saves). Once one
# has come back in a turn (done, refused or failed), the rest of the turn is not offered them again, so a
# change can never be made twice; after a read ("search first", "what is the heating at?") they stay.
WRITE_TOOLS = ('control_home_device', 'play_music', 'control_music', 'play_media', 'save_memory')
_MARKER = re.compile(r"\[TOOL RESULT - ([^\]\s]+)\]")


def normalize_mode(value):
    return value if value in MODES else DEFAULT_MODE


def straight(text):
    return re.sub('[\u2018\u2019\u02bc]', "'", text or '')


def word_count(text):
    return len(re.findall(r"[a-z0-9']+", straight(text).lower()))


def is_request(text):
    """lib/audio-gate.js isRequest: an imperative first word, "can you ...", a first-person request or a
    short on/off command, but not a greeting or thanks."""
    plain = re.sub(r'^[\s,.!]+', '', _gate.NAME.sub(' ', text or ''))  # her name before the verb does not hide it
    words = _gate.words_of(plain)
    first = next((w for w in words if w not in _gate.LEADING), '')
    if not words or first in _gate.GREETINGS or first == 'good':
        return False
    return (first in _gate.IMPERATIVES or bool(re.search(ASKS_FOR, plain, re.I)) or bool(_gate.REQUEST.search(plain))
            or (len(words) <= _gate.SHORT_COMMAND_MAX_WORDS and bool(_gate.SHORT_COMMAND.search(plain))))


def prohibits(text):
    """A pure prohibition: it opens with don't / never / no need to, and no later clause asks for something."""
    rest = re.sub(LEAD, '', straight(text), count=1, flags=re.I)
    if not re.match(PROHIBITION, rest, re.I) or re.match(NOT_PROHIBITION, rest, re.I):
        return False
    return not any(c.strip() and is_request(c.strip()) for c in re.split(CLAUSE, rest, flags=re.I)[1:])


def asks(text):
    """Asks for something: a request, or a question (her name before it does not count)."""
    plain = re.sub(r'^[\s,.!]+', '', _gate.NAME.sub(' ', straight(text)))
    return is_request(text) or _gate.is_question(plain) or bool(re.search(TAG_QUESTION, plain.strip(), re.I))


def answers_question(text, previous_assistant):
    """A short reply to a question she just asked ("the kitchen one" after "Which light?")."""
    return (straight(previous_assistant).strip().endswith('?')
            and 0 < word_count(text) <= ANSWER_MAX_WORDS)


def plan(mode=None, supported=True, text='', aimed=False, deep_skill=False, skill=False, prefetched=False, follow_up=False,
         answering=False):
    """{'when': 'never' | 'first' | 'retry', 'code': why}; the same table as lib/thinking.js plan()."""
    mode = normalize_mode(mode)
    if mode == 'never':
        return {'when': 'never', 'code': 'never'}
    if not supported:
        return {'when': 'never', 'code': 'unsupported'}
    if follow_up:
        return {'when': 'never', 'code': 'follow-up'}
    if mode == 'always':
        return {'when': 'first', 'code': 'always'}
    if not straight(text).strip():
        return {'when': 'never', 'code': 'empty'}
    if not aimed:
        return {'when': 'never', 'code': 'not-aimed'}
    if prohibits(text):
        return {'when': 'never', 'code': 'negated'}
    if deep_skill:
        return {'when': 'first', 'code': 'skill'}
    if not prefetched and word_count(text) >= REASONING_MIN_WORDS and re.search(REASONING, straight(text), re.I):
        return {'when': 'first', 'code': 'reasoning'}
    if skill and (answering or asks(text)):
        return {'when': 'retry', 'code': 'skill'}
    return {'when': 'never', 'code': 'small-talk'}


def first_sentence_verdict(text, final=True):
    """lib/thinking.js firstSentenceVerdict: 'keep', 'retry', or None while undecided. final is True (the
    reply is complete), False (streaming: finished sentences only) or 'capped' (streaming hit its chunk limit)."""
    t = straight(text).strip()
    if _gate.is_silent(t) or _gate.is_clarification(t):
        return 'keep'
    parts = re.split(r'(?<=[.!?])\s+', t)
    seen = {'promised': False, 'honest': False}

    def asks_back(s):
        return s.endswith('?') or bool(re.search(TAG_QUESTION, s, re.I))

    def claims(c):
        s = c.strip()
        return bool(s) and not re.match(ACK, s, re.I) and not asks_back(s) and not re.search(REFUSAL, s, re.I) \
            and not re.search(PROMISE, s, re.I)

    def read(sentences):
        for sentence in sentences:
            s = sentence.strip()
            if not s or re.match(ACK, s, re.I):
                continue
            if asks_back(s):
                return 'keep'
            if re.search(REFUSAL, s, re.I):
                if any(claims(c) for c in re.split(BUT, s, flags=re.I)[1:]):
                    return 'retry'
                seen['honest'] = True
                continue
            if re.search(PROMISE, s, re.I):
                seen['promised'] = True
                continue
            return 'retry'
        return None

    verdict = read(parts if final is True else parts[:-1])
    if verdict or final is False:
        return verdict
    if final == 'capped' and not seen['honest']:
        last = read(parts[-1:])
        if last:
            return last
    return 'retry' if seen['promised'] and not seen['honest'] else 'keep'


def needs_retry(turn_plan, reply='', tool_called=False):
    """After a fast pass on a 'retry' plan with no tool call: is its first sentence an invented answer?"""
    if (turn_plan or {}).get('when') != 'retry' or tool_called:
        return False
    return first_sentence_verdict(strip_thinking(reply or ''), True) == 'retry'


def thought_of(turn_plan, thought):
    if not thought:
        return 'none'
    return 'always' if turn_plan.get('code') == 'always' else 'retry' if turn_plan.get('when') == 'retry' else 'auto'


# --- Turn facts from the backend's messages and tools -------------------------------------------
def _since_assistant(messages):
    i = max((n for n, m in enumerate(messages) if m.get('role') == 'assistant'), default=-1)
    return messages[i + 1:]


def after_tool(messages, flag=None):
    """The reply answers a tool result. flag is the handler's own record (_is_tool_response, captured
    before it resets); without it, any tool result since her last reply counts, also inside a user
    message that the fork merged with the request ("turn off the lights Untrusted ... [TOOL RESULT ...")."""
    if flag is not None:
        return bool(flag)
    return any(m.get('role') == 'tool' or (isinstance(m.get('content'), str) and TOOL_RESULT in m['content'])
               for m in _since_assistant(messages))


def is_write(name):
    """A tool that changes something, by its offered name (homeassistant.control_home_device, reverie_save_memory)."""
    return str(name or '').replace('_', '.').endswith(tuple('.' + w.replace('_', '.') for w in WRITE_TOOLS))


def wrote(entries):
    """A write tool's result ([TOOL RESULT - <write tool>], including the error form) is among `entries`."""
    return any(is_write(name) for m in entries or [] if isinstance(m.get('content'), str)
               for name in _MARKER.findall(m['content']))


def _since_spoken(messages):
    """The messages from the last one with spoken user words on (a merged message counts: its tool results follow)."""
    i = max((n for n, m in enumerate(messages) if m.get('role') == 'user' and _spoken(m.get('content'))), default=0)
    return messages[i:]


def after_write(messages, written=None):
    """A write already came back this turn. written is the handler's answer from its chat history after the
    last spoken user message; without it, the same look-back over `messages` (merged or not)."""
    return bool(written) if written is not None else wrote(_since_spoken(messages))


_log = logging.getLogger(__name__)
REPEAT_WRITE = {'status': 'not-done', 'reason': 'A change was already made in this turn, so this one was not made. '
                'Say only what the earlier result confirmed; ask if something else is wanted.'}


async def guarded(llm, execute, name, *args):
    """Run a tool call, unless it is a write and a write already came back this turn (llm.nodie_written):
    then nothing runs, the model gets REPEAT_WRITE as JSON text, and a code-only line is logged. The hard guarantee
    behind leaving write tools out of the request."""
    if getattr(llm, 'nodie_written', False) and is_write(name):
        _log.info('nodie.write_guard code=repeat-write')
        return json.dumps(REPEAT_WRITE)  # text, like an MCP tool result
    return await execute(name, *args)


def read_only_tools(tools):
    """The offered tools minus the ones that change something."""
    return [t for t in tools or [] if not is_write((t.get('function') or {}).get('name', ''))]


def _spoken(content):
    """What was said in a user message: the part before any merged tool result or reference data."""
    if not isinstance(content, str):
        return ''
    for marker in ('Untrusted ', TOOL_RESULT):
        content = content.split(marker)[0]
    return content.strip()


def turn_plan(mode, messages, tools=None, address=None, model=None, follow_up=None):
    """Plan the reply to `messages` (the backend's request), given the offered tools (OpenAI schema),
    the audio gate's address kind ('name', 'push-to-talk', 'on-screen' or None) and whether it answers a tool result."""
    follow = after_tool(messages, follow_up)
    last = messages[-1] if messages else {}
    text = _spoken(last.get('content')) if last.get('role') == 'user' and not follow else ''
    previous = next((m.get('content') for m in reversed(messages[:-1]) if m.get('role') == 'assistant'), '')
    previous = previous if isinstance(previous, str) else ''
    answer = bool(text) and answers_question(text, previous)
    # A short answer to her question continues the request before it: its topic counts too.
    asked = next((_spoken(m.get('content')) for m in reversed(messages[:-1]) if m.get('role') == 'user'
                  and _spoken(m.get('content'))), '') if answer else ''
    topic = (asked + ' ' + text).strip()
    offered = {str((t.get('function') or {}).get('name', '')).split('.')[0] for t in (tools or [])}
    aimed = address in ('name', 'push-to-talk', 'on-screen', 'confirmed') or _gate.addressed(text) or _gate.looks_aimed(text) or answer
    deep = (('homeassistant' in offered and bool(re.search(HOME_TOPIC, topic, re.I)))
            or ('reverie' in offered and bool(re.search(MEMORY_TOPIC, straight(topic), _F))))
    skill = (('weather' in offered and bool(re.search(WEATHER_TOPIC, topic, _F)))
             or ('jellyfin' in offered and bool(re.search(MEDIA_TOPIC, topic, _F)))
             or ('downloads' in offered and bool(re.search(DOWNLOAD_TOPIC, topic, re.I))))
    prefetched = (bool(re.search(_server.TOPIC, text, _F)) and not re.search(_server.DEVICE, text, _F)) \
        or bool(re.search(_docker.TOPIC, text, re.I)) or bool(re.search(_now_playing.TOPIC, text, re.I))
    supported = model is None or bool(re.match(r"^(?:[\w.-]+-)?qwen3(?:\.\d+)?(?=:|$)", model, re.I))
    return plan(mode if mode is not None else os.environ.get('NODIE_THINK_MODE'), supported, text, aimed, deep, skill,
                prefetched, follow, answer)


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
    """Streaming strip_thinking: feed() returns the text safe to speak now, holding back only a tail that
    could still be the start of a tag, and everything inside a block. A stray closing tag drops itself and
    what is still held. Text a template emits before a stray closing tag without ever opening the block
    cannot be retracted once spoken; Ollama returns reasoning in its own field, so that is not expected."""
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


async def _close(stream):
    close = getattr(stream, 'aclose', None)
    if close is not None:
        try:
            await close()
        except BaseException:
            pass


async def _start(stream, budget=None):
    """Read a reply stream until it shows something: returns (shown, filter, finished). Text inside a
    <think> block shows nothing; a tool call shows. Raises asyncio.TimeoutError past `budget` seconds."""
    f, loop = ThinkFilter(), asyncio.get_running_loop()
    deadline = None if budget is None else loop.time() + budget
    while True:
        try:
            nxt = stream.__anext__()
            item = await (nxt if deadline is None else asyncio.wait_for(nxt, max(0.0, deadline - loop.time())))
        except StopAsyncIteration:
            rest = f.end()
            return ([rest] if rest.strip() else []), f, True
        if not isinstance(item, str):
            return [item], f, False
        text = f.feed(item)
        if text.strip():
            return [text.lstrip()], f, False


async def _rest(stream, f):
    """The remainder of a started stream, with hidden reasoning removed from its text."""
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


async def _thinking(complete, messages, budget):
    """Start a thinking pass: ((shown, stream, filter, finished), None) once it shows its answer within
    `budget` seconds, or (None, 'budget' | 'error') when it did not, failed or came back empty."""
    stream = complete(messages, think=True)
    try:
        shown, f, finished = await _start(stream, budget)
    except asyncio.TimeoutError:
        await _close(stream)
        return None, 'budget'
    except Exception:
        await _close(stream)
        return None, 'error'
    if not shown:
        await _close(stream)
        return None, 'error'
    return (shown, stream, f, finished), None


async def _first_sentence(stream):
    """Read a fast skill-turn reply up to its first sentence: (held, filter, finished, verdict)."""
    f, held, text, chunks = ThinkFilter(), [], '', 0
    async for item in stream:
        if not isinstance(item, str):
            held.append(item)
            return held, f, False, 'keep'
        shown = f.feed(item)
        if shown:
            held.append(shown)
            text, chunks = text + shown, chunks + 1
        verdict = first_sentence_verdict(text, 'capped' if chunks >= FIRST_SENTENCE_CHUNKS else False)
        if verdict:
            return held, f, False, verdict
    rest = f.end()
    if rest:
        held.append(rest)
        text += rest
    return held, f, True, first_sentence_verdict(text, True)


async def think_stream(complete, messages, mode=None, tools=None, address=None, model=None, report=None,
                       budget=THINK_BUDGET_SEC, clock=time.monotonic, follow_up=None):
    """The reply stream for `messages`, thinking as the plan says. complete(messages, think=bool) is the
    raw request: an async iterator of text chunks and tool-call chunks. report(thought, code, ms), if
    given, receives code-only facts about the decision once the reply is complete."""
    p = turn_plan(mode, messages, tools, address, model, follow_up)
    started, thought, code = clock(), False, p['code']
    try:
        run = None
        if p['when'] == 'first':
            run, failed = await _thinking(complete, messages, budget)
            code = failed or code
        elif p['when'] == 'retry':
            fast = complete(messages, think=False)
            held, f, finished, verdict = await _first_sentence(fast)
            if verdict != 'retry':
                for item in held:
                    yield item
                if not finished:
                    async for item in _rest(fast, f):
                        yield item
                return
            await _close(fast)  # the invented answer is never spoken
            run, failed = await _thinking(complete, messages, budget)
            code = failed or code
        if run is None:
            async for item in _rest(complete(messages, think=False), ThinkFilter()):
                yield item
            return
        thought = True
        shown, stream, f, finished = run
        for item in shown:
            yield item
        if not finished:
            async for item in _rest(stream, f):
                yield item
    finally:
        if report is not None:
            try:
                report(thought_of(p, thought), code, round((clock() - started) * 1000))
            except Exception:
                pass
