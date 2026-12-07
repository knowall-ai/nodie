#!/usr/bin/env python3
"""Wire "Think before answering" (thinking.py) into the generated Unmute backend with checked AST anchors.

  llm_utils.py      VLLMStream.chat_completion becomes _nodie_completion(messages, think=False), which sends
                    reasoning_effort 'low' when think is set and 'none' otherwise; the new chat_completion
                    asks thinking.think_stream() when to think, and strips any hidden reasoning. A reply
                    to a tool result never thinks; once a write tool's result is back in the turn, no
                    write tool (thinking.WRITE_TOOLS) is offered again, in every mode.
  events            session.update accepts nodie_think: 'never' | 'auto' | 'always'.
  unmute_handler    keeps the session's choice, and hands each reply's request the choice (never on
                    proactive curiosity turns), whether it answers a tool result (_is_tool_response, read
                    into a local before the handler resets it), whether a write tool's result is already
                    in the chat history after the last spoken user message, the audio gate's address
                    kind and a code-only report that ends up in the nodie.turn event (thought, think_code).
                    Its tool execution goes through thinking.guarded(), which refuses a write when one
                    already came back this turn, even if the model calls a tool it was not offered.
Run by prepare-backend.py after prepare-audio-gate.py; rerun prepare-backend.py rather than this script.
"""
import ast
from pathlib import Path

root = Path(__import__('os').environ.get('NODIE_GENERATED_DIR') or Path(__file__).resolve().parent / 'generated')

# --- llm_utils: a think switch on the raw request, and the planner around it ----------------------
llm_path = root / 'llm_utils.py'
llm = ast.parse(llm_path.read_text(encoding='utf-8'))
if any(isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == '_nodie_completion' for n in ast.walk(llm)):
    raise SystemExit('Thinking already prepared; rerun prepare-backend.py instead')
streams = [n for n in llm.body if isinstance(n, ast.ClassDef) and n.name == 'VLLMStream']
if len(streams) != 1:
    raise SystemExit('Unsupported Unmute LLM adapter: no single VLLMStream')
stream_cls = streams[0]
methods = [n for n in stream_cls.body if isinstance(n, ast.AsyncFunctionDef) and n.name == 'chat_completion']
if len(methods) != 1:
    raise SystemExit('Unsupported Unmute LLM adapter: chat_completion')
raw = methods[0]
efforts = [n for n in ast.walk(raw) if isinstance(n, ast.Dict) for k, v in zip(n.keys, n.values)
           if isinstance(k, ast.Constant) and k.value == 'reasoning_effort' and isinstance(v, ast.Constant) and v.value == 'none']
if len(efforts) != 1:
    raise SystemExit('Unsupported Unmute LLM adapter: reasoning_effort "none" must be set once (prepare-backend.py)')
request = efforts[0]
index = next(i for i, k in enumerate(request.keys) if isinstance(k, ast.Constant) and k.value == 'reasoning_effort')
request.values[index] = ast.parse("'low' if think else 'none'", mode='eval').body
raw.name = '_nodie_completion'
raw.args.kwonlyargs.append(ast.arg(arg='think'))
raw.args.kw_defaults.append(ast.Constant(False))
stream_cls.body.append(ast.parse('''
def chat_completion(self, messages):
    from unmute.thinking import after_tool, after_write, read_only_tools, think_stream
    follow_up = after_tool(messages, getattr(self, 'nodie_after_tool', None))
    if self.tools and after_write(messages, getattr(self, 'nodie_written', None)):
        self.tools = read_only_tools(self.tools) or None
    return think_stream(self._nodie_completion, messages, mode=getattr(self, 'nodie_think', None),
                        tools=getattr(self, 'tools', None), address=getattr(self, 'nodie_address', None),
                        model=getattr(self, 'model', None), report=getattr(self, 'nodie_report', None),
                        follow_up=follow_up)
''').body[0])
ast.fix_missing_locations(llm)

# --- Session field ------------------------------------------------------------------------------
events_path = root / 'openai_realtime_api_events.py'
events = events_path.read_text(encoding='utf-8')
anchor = 'class SessionConfig(BaseModel):'
if events.count(anchor) != 1 or 'class NodieTurn(' not in events:
    raise SystemExit('Unsupported Unmute session schema: run prepare-audio-gate.py first')
events = events.replace(anchor, anchor + '\n    nodie_think: Literal["never", "auto", "always"] | None = None')
ast.parse(events)

# --- Handler: the session's choice reaches every reply request -------------------------------------
handler_path = root / 'unmute_handler.py'
tree = ast.parse(handler_path.read_text(encoding='utf-8'))
classes = [c for c in tree.body if isinstance(c, ast.ClassDef) and c.name == 'UnmuteHandler']
if len(classes) != 1:
    raise SystemExit('Unsupported Unmute handler class')
cls = classes[0]


def method(name):
    found = [n for n in cls.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name]
    if len(found) != 1:
        raise SystemExit('Unsupported Unmute method: ' + name)
    return found[0]


if not any(isinstance(n, ast.Attribute) and n.attr == '_nodie_gate' for n in ast.walk(tree)) or \
        not any(isinstance(n, ast.FunctionDef) and n.name == '_nodie_last_spoken' for n in ast.walk(tree)):
    raise SystemExit('Run prepare-audio-gate.py before prepare-thinking.py')
response = method('_generate_response_task')
curiosity = 'curiosity' in [a.arg for a in response.args.kwonlyargs]
parents = [n for n in ast.walk(response) if isinstance(getattr(n, 'body', None), list)]
found = [(p, i) for p in parents for i, s in enumerate(p.body)
         if isinstance(s, ast.Assign) and [ast.unparse(t) for t in s.targets] == ['llm']
         and isinstance(s.value, ast.Call) and ast.unparse(s.value.func) == 'VLLMStream']
if len(found) != 1:
    raise SystemExit('Unsupported Unmute reply request anchor (llm = VLLMStream(...))')
parent, index = found[0]
parent.body[index + 1:index + 1] = ast.parse(
    ("llm.nodie_think = 'never' if curiosity else getattr(self, '_nodie_think', None)\n" if curiosity
     else "llm.nodie_think = getattr(self, '_nodie_think', None)\n")
    + 'llm.nodie_after_tool = _nodie_after_tool\n'
    + '_nodie_spoken = self._nodie_last_spoken()\n'
    + "llm.nodie_written = __import__('unmute.thinking', fromlist=['wrote']).wrote("
    + 'self.chatbot.chat_history[_nodie_spoken + 1:] if _nodie_spoken is not None else [])\n'
    + 'llm.nodie_address = self._nodie_gate.address_kind()\n'
    + 'llm.nodie_report = self._nodie_gate.thought\n').body
# Read before the handler's own "if self._is_tool_response: ... = False" at the top of the method.
first = 1 if response.body and isinstance(response.body[0], ast.Expr) and isinstance(response.body[0].value, ast.Constant) else 0
response.body[first:first] = ast.parse("_nodie_after_tool = bool(getattr(self, '_is_tool_response', False))").body
# Tool execution: a repeated write is refused even if the model calls a write tool it was not offered.
executes = [n for n in ast.walk(response) if isinstance(n, ast.Await) and isinstance(n.value, ast.Call)
            and ast.unparse(n.value.func) == 'self.mcp_manager.execute_tool']
if len(executes) != 1 or len(executes[0].value.args) < 1:
    raise SystemExit('Unsupported Unmute tool execution anchor (await self.mcp_manager.execute_tool(...))')
call = executes[0].value
call.args = [ast.Name('llm', ast.Load()), call.func] + call.args
call.func = ast.parse("__import__('unmute.thinking', fromlist=['guarded']).guarded", mode='eval').body
method('update_session').body += ast.parse('if session.nodie_think is not None:\n    self._nodie_think = session.nodie_think').body
ast.fix_missing_locations(tree)

llm_path.write_text(ast.unparse(llm) + '\n', encoding='utf-8')
events_path.write_text(events, encoding='utf-8')
handler_path.write_text(ast.unparse(tree) + '\n', encoding='utf-8')
print('Prepared "Think before answering": Never / Automatic / Always, capped and stripped.')
