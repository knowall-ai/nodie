"""Honest memory claims for the Unmute backend (installed by prepare-backend.py).

The conversation model sometimes says "I'll remember that ..." before, or instead of, a save_memory
call, so nothing is stored and a later search finds nothing. This filter sits on the model's
streamed reply in the generated llm_utils.py: a sentence that promises or reports a memory write is
dropped unless save_memory returned "saved" on this turn (recorded by the generated mcp_manager.py
through _nodie_note_save). When a claim was dropped and the reply had no tool call, it ends with a
plain "I haven't saved that to my memory." Text before a possible claim is released at once, so
ordinary speech is not delayed; only the rest of a sentence that could be a claim is held.

The patterns mirror unmute-service/memory-claims.cjs (local voice); tests/fixtures/memory-claims.json
is checked against both.
"""
import ast
import re

_NODIE_CLAIMS = [re.compile(p, re.I) for p in (
    r"\bI(?:'|’)?ll\s+(?:always\s+)?(?:remember|memori[sz]e|keep\s+(?:that|this|it)\s+in\s+mind|make\s+a\s+note|note\s+(?:that|this|it)|save|store|write\s+(?:that|this|it)\s+down|add\s+(?:that|this|it)\s+to\s+(?:my\s+)?memor)",
    r"\bI\s+will\s+(?:always\s+)?(?:remember|memori[sz]e|keep\s+(?:that|this|it)\s+in\s+mind|make\s+a\s+note|note\s+(?:that|this|it)|save|store)",
    r"\bI(?:'|’)?m\s+going\s+to\s+(?:remember|save|store|note|make\s+a\s+note)",
    r"\bI(?:'|’)?ve\s+(?:now\s+)?(?:remembered|saved|stored|noted|memori[sz]ed|made\s+a\s+note|written\s+(?:that|this|it)\s+down|added\s+(?:that|this|it)\s+to\s+(?:my\s+)?memor)",
    r"\bI\s+have\s+(?:now\s+)?(?:remembered|saved|stored|noted|memori[sz]ed|made\s+a\s+note|added\s+(?:that|this|it)\s+to\s+(?:my\s+)?memor)",
    r"(?<!n't\s)(?<!n’t\s)(?<!not\s)(?<!never\s)\b(?:saved|stored|noted)\s+(?:that|this|it)\b",
    r"^\s*(?:got\s+it[,.!]?\s+)?(?:noted|saved)\s*[.!]",
    r"\b(?:it(?:'|’)?s|that(?:'|’)?s)\s+(?:now\s+)?(?:saved|stored|noted|in\s+my\s+memory)\b",
)]
# Where a claim could start: hold the sentence from here until it ends.
_NODIE_CLAIM_START = re.compile(r"\bI\b|\b(?:got\s+it|noted|saved|stored|it(?:'|’)?s|that(?:'|’)?s)\b", re.I)
_NODIE_SENTENCE_END = re.compile(r"(?<=[.!?])\s+")
_NODIE_NOT_SAVED = "I haven't saved that to my memory."
_NODIE_TOOL_RESULT = 'Untrusted reference data from [TOOL RESULT'
_nodie_turn = {'key': None, 'saved': False}


def _nodie_claims(text):
    return isinstance(text, str) and any(p.search(text) for p in _NODIE_CLAIMS)


def _nodie_note_save(status):
    """Called by the generated mcp_manager.py after every save_memory call."""
    if status == 'saved':
        _nodie_turn['saved'] = True


def _nodie_turn_key(messages):
    """The latest genuine user message: tool results (sent as user messages) are not a new turn."""
    for message in reversed(messages or []):
        if isinstance(message, dict) and message.get('role') == 'user':
            content = message.get('content')
            if isinstance(content, str) and content.startswith(_NODIE_TOOL_RESULT):
                continue
            return content if isinstance(content, str) else repr(content)[:4000]
    return None


async def _nodie_honest_stream(stream, messages):
    key = _nodie_turn_key(messages)
    if key != _nodie_turn['key']:
        _nodie_turn.update(key=key, saved=False)
    pending, dropped, tool_call, seen, said = '', False, False, '', ''

    def judged(sentence):
        nonlocal dropped
        if _nodie_turn['saved'] or not _nodie_claims(sentence):
            return sentence
        dropped = True
        return ''

    async for item in stream:
        if not isinstance(item, str):
            # Tool calls and other structured items pass through untouched.
            if pending:
                text = judged(pending)
                pending = ''
                if text:
                    said += text
                    yield text
            tool_call = True
            yield item
            continue
        seen += item
        pending += item
        *complete, pending = _NODIE_SENTENCE_END.split(pending)
        out = ''.join(text + ' ' for text in (judged(s) for s in complete) if text)
        # Release what cannot be part of a claim: up to the first possible claim start, and never
        # past the last space (a word may still be arriving).
        start = _NODIE_CLAIM_START.search(pending)
        safe = start.start() if start else max(pending.rfind(' ') + 1, 0)
        if safe > 0:
            out += pending[:safe]
            pending = pending[safe:]
        if out:
            said += out
            yield out
    if pending:
        text = judged(pending)
        if text:
            said += text
            yield text
    if dropped and not tool_call and 'TOOL_CALL' not in seen:
        yield (' ' if said and not said[-1].isspace() else '') + _NODIE_NOT_SAVED


_SOURCE_NAMES = ('_NODIE_CLAIMS', '_NODIE_CLAIM_START', '_NODIE_SENTENCE_END', '_NODIE_NOT_SAVED', '_NODIE_TOOL_RESULT', '_nodie_turn', '_nodie_claims', '_nodie_note_save', '_nodie_turn_key', '_nodie_honest_stream')
# What the generated mcp_manager.py runs after a save_memory call (status is in scope there).
NOTE_SAVE = "try:\n    __import__('unmute.llm.llm_utils', fromlist=['_nodie_note_save'])._nodie_note_save(status)\nexcept Exception:\n    pass\n"


def install(llm_utils_source):
    """Add the filter to llm_utils.py and route the streaming chat_completion through it."""
    with open(__file__, encoding='utf-8') as handle:
        own = ast.parse(handle.read())
    helpers = [n for n in own.body if (isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name in _SOURCE_NAMES) or (isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id in _SOURCE_NAMES for t in n.targets))]
    tree = ast.parse(llm_utils_source)
    streaming = [(cls, fn) for cls in tree.body if isinstance(cls, ast.ClassDef) for fn in cls.body
                 if isinstance(fn, ast.AsyncFunctionDef) and fn.name == 'chat_completion' and any(isinstance(n, ast.Yield) for n in ast.walk(fn))
                 and 'chat.completions.create' in ast.unparse(fn)]
    if len(streaming) != 1:
        raise SystemExit('Unsupported Unmute adapter: expected one streaming chat_completion; review the upstream source.')
    cls, fn = streaming[0]
    if not fn.args.args or len(fn.args.args) < 2:
        raise SystemExit('Unsupported chat_completion signature; review the upstream source.')
    messages = fn.args.args[1].arg
    fn.name = '_nodie_raw_chat_completion'
    wrapper = ast.parse(
        f"async def chat_completion(self, {messages}, *args, **kwargs):\n"
        f"    async for item in _nodie_honest_stream(self._nodie_raw_chat_completion({messages}, *args, **kwargs), {messages}):\n"
        "        yield item\n").body[0]
    cls.body.append(wrapper)
    imports = ast.parse('import re').body
    tree.body[:0] = imports
    tree.body.extend(helpers)
    return ast.unparse(ast.fix_missing_locations(tree)) + '\n'
