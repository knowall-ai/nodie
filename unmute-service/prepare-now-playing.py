#!/usr/bin/env python3
"""Accept a bounded now-playing JSON string in session.update, keep it in memory only, skip it on
proactive curiosity turns, and disable tools on turns that carry it (titles are attacker-influenced)."""
import ast
from pathlib import Path
root = Path(__import__('os').environ.get('NODIE_GENERATED_DIR') or Path(__file__).resolve().parent / 'generated')
tree = ast.parse((root / 'unmute_handler.py').read_text(encoding='utf-8'))
if any(isinstance(n, ast.Attribute) and n.attr == '_nodie_now_playing' for n in ast.walk(tree)):
    raise SystemExit('Now-playing adapter already prepared; rerun prepare-backend.py instead')
events = (root / 'openai_realtime_api_events.py').read_text(encoding='utf-8')
if events.count('class SessionConfig(BaseModel):') != 1:
    raise SystemExit('Unsupported Unmute session schema')
events = events.replace('class SessionConfig(BaseModel):', 'class SessionConfig(BaseModel):\n    now_playing: str | None = Field(default=None, max_length=6000)')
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
method('update_session').body += ast.parse('if session.now_playing is not None:\n    self._nodie_now_playing = session.now_playing').body
# Proactive curiosity turns are not answers to a user question: never attach viewing data there.
response = method('_generate_response_task')
if 'curiosity' not in [a.arg for a in response.args.kwonlyargs]:
    raise SystemExit('Run prepare-curiosity.py before prepare-now-playing.py')
injects = [i for i, n in enumerate(response.body) if isinstance(n, ast.Assign) and isinstance(n.value, ast.Call) and isinstance(n.value.func, ast.Name) and n.value.func.id == 'now_playing_messages']
if len(injects) != 1:
    raise SystemExit('Unsupported now-playing injection anchor')
response.body[injects[0]] = ast.If(test=ast.parse('not curiosity', mode='eval').body, body=[response.body[injects[0]]], orelse=[])
# The per-turn scene block gates both the offered tools and tool execution; extend it to now-playing turns.
blocks = [n for n in ast.walk(cls) if isinstance(n, ast.Assign) and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name) and n.targets[0].id == 'scene_tools_blocked' and ast.unparse(n.value) == 'self._scene_tools_blocked']
if len(blocks) != 1:
    raise SystemExit('Unsupported tool-blocking anchor')
blocks[0].value = ast.parse("self._scene_tools_blocked or __import__('unmute.now_playing_context', fromlist=['now_playing_blocks_tools']).now_playing_blocks_tools(self.chatbot.chat_history, getattr(self, '_nodie_now_playing', None))", mode='eval').body
ast.fix_missing_locations(tree)
(root / 'openai_realtime_api_events.py').write_text(events, encoding='utf-8')
(root / 'unmute_handler.py').write_text(ast.unparse(tree) + '\n', encoding='utf-8')
print('Prepared in-memory now-playing relay with tools disabled on its turns.')
