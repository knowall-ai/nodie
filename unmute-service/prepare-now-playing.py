#!/usr/bin/env python3
"""Accept a bounded now-playing JSON string in session.update and keep it in memory only."""
import ast
from pathlib import Path
root = Path(__file__).resolve().parent / 'generated'
events = (root / 'openai_realtime_api_events.py').read_text()
assert events.count('class SessionConfig(BaseModel):') == 1
events = events.replace('class SessionConfig(BaseModel):', 'class SessionConfig(BaseModel):\n    now_playing: str | None = Field(default=None, max_length=6000)')
ast.parse(events)
(root / 'openai_realtime_api_events.py').write_text(events)
tree = ast.parse((root / 'unmute_handler.py').read_text())
cls = next(c for c in tree.body if isinstance(c, ast.ClassDef) and c.name == 'UnmuteHandler')
update = next(n for n in cls.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == 'update_session')
update.body += ast.parse('if session.now_playing is not None:\n    self._nodie_now_playing = session.now_playing').body
ast.fix_missing_locations(tree)
(root / 'unmute_handler.py').write_text(ast.unparse(tree) + '\n')
print('Prepared in-memory now-playing relay.')
