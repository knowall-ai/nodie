#!/usr/bin/env python3
"""Wire unprompted lines (opener_context.py) into the generated Unmute handler using checked AST anchors.

  receive                    the initial greeting waits (up to OPENER_WAIT_SEC of audio) for the client's
                             fresh Sofa report, so it is not spoken blind.
  _generate_response_task    messages come from opener_context.preprocessed(): each unprompted line stays its
                             own assistant message behind a marker, never behind a fabricated "Hello" or merged
                             into her previous reply; an unprompted turn (greeting or curiosity) gets the coarse
                             TV / time / recognition context and the never-ask rule, and is offered no tools.
  update_session             keeps the client's local clock line (nodie_local_time) in memory.
Run by prepare-backend.py after prepare-thinking.py; rerun prepare-backend.py rather than this script.
"""
import ast
from pathlib import Path

root = Path(__file__).resolve().parent / 'generated'
handler_path = root / 'unmute_handler.py'
events_path = root / 'openai_realtime_api_events.py'
tree = ast.parse(handler_path.read_text(encoding='utf-8'))
if any(isinstance(n, ast.FunctionDef) and n.name == '_nodie_opener_ready' for n in ast.walk(tree)):
    raise SystemExit('Opener adapter already prepared; rerun prepare-backend.py instead')

events = events_path.read_text(encoding='utf-8')
anchor = 'class SessionConfig(BaseModel):'
if events.count(anchor) != 1:
    raise SystemExit('Unsupported Unmute session schema')
events = events.replace(anchor, anchor + '\n    nodie_local_time: str | None = Field(default=None, max_length=40)')
ast.parse(events)

classes = [c for c in tree.body if isinstance(c, ast.ClassDef) and c.name == 'UnmuteHandler']
if len(classes) != 1:
    raise SystemExit('Unsupported Unmute handler class')
cls = classes[0]


def method(name):
    found = [n for n in cls.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name]
    if len(found) != 1:
        raise SystemExit('Unsupported Unmute method: ' + name)
    return found[0]


def one(nodes, what):
    nodes = list(nodes)
    if len(nodes) != 1:
        raise SystemExit('Unsupported Unmute anchor: ' + what)
    return nodes[0]


def expr(source):
    return ast.parse(source, mode='eval').body


OPENER = "__import__('unmute.opener_context', fromlist=['opener_context'])"

# --- The initial greeting waits for the TV context ------------------------------------------------
receive = method('receive')
initial = one((n for n in ast.walk(receive) if isinstance(n, ast.If) and
               ast.unparse(n.test) == 'len(self.chatbot.chat_history) == 1 and self.chatbot.get_instructions() is not None'),
              'initial response')
index = one((i for i, n in enumerate(initial.body) if ast.unparse(n) == 'await self._generate_response()'), 'initial response call')
# Its "Generating initial response." log line moves inside too, so waiting does not log every frame.
first = index - 1 if index and ast.unparse(initial.body[index - 1]).startswith('logger.') else index
initial.body[first:index + 1] = [ast.If(test=expr('self._nodie_opener_ready()'), body=initial.body[first:index + 1], orelse=[])]

# --- Messages: unprompted lines stay attributable -------------------------------------------------
response = method('_generate_response_task')
built = one((n for n in ast.walk(response) if isinstance(n, ast.Assign) and ast.unparse(n.value) == 'self.chatbot.preprocessed_messages()'),
            'preprocessed messages')
built.value = expr(OPENER + '.preprocessed(self.chatbot, INTERRUPTION_CHAR)')

# --- No tools on an unprompted turn ---------------------------------------------------------------
blocked = one((n for n in ast.walk(response) if isinstance(n, ast.Assign) and [ast.unparse(t) for t in n.targets] == ['scene_tools_blocked']),
              'tool blocking')
blocked.value = ast.BoolOp(op=ast.Or(), values=[blocked.value, expr(OPENER + '.unprompted_turn(self.chatbot.chat_history)')])

# --- Context and rule, after the curiosity reference (so it sees the whole turn) --------------------
curious = one((i for i, n in enumerate(response.body) if isinstance(n, ast.If) and ast.unparse(n.test) == 'curiosity'
               and 'curiosity_messages' in ast.unparse(n)), 'curiosity messages (run prepare-curiosity.py first)')
response.body[curious + 1:curious + 1] = ast.parse(f'''
if {OPENER}.unprompted_turn(self.chatbot.chat_history):
    messages = {OPENER}.opener_messages(messages, getattr(self, '_nodie_now_playing', None), getattr(self, '_nodie_local_time', None), getattr(self, '_nodie_faces', None), curiosity=bool(curiosity))
''').body

method('update_session').body += ast.parse(
    "if session.nodie_local_time is not None:\n    self._nodie_local_time = (session.nodie_local_time, __import__('time').monotonic())").body

cls.body += ast.parse(f'''
def _nodie_opener_ready(self):
    """Speak the initial greeting once the client's TV report arrived, or after OPENER_WAIT_SEC of audio without it."""
    opener = {OPENER}
    if opener.context_ready(getattr(self, '_nodie_now_playing', None)):
        return True
    now = self.audio_received_sec()
    since = getattr(self, '_nodie_opener_since', None)
    if since is None:
        since = self._nodie_opener_since = now
    return now - since >= opener.OPENER_WAIT_SEC
''').body

ast.fix_missing_locations(tree)
events_path.write_text(events, encoding='utf-8')
handler_path.write_text(ast.unparse(tree) + '\n', encoding='utf-8')
print('Prepared unprompted lines: TV context for the greeting and curiosity, kept attributable in history.')
