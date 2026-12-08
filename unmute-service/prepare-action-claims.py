#!/usr/bin/env python3
"""Route the generated Unmute reply stream through action_claims.honest_stream() with a checked AST anchor.

  llm_utils.py   VLLMStream.chat_completion (whatever earlier scripts made of it, e.g. prepare-thinking.py's
                 planner) becomes _nodie_action_inner; the new chat_completion returns honest_stream() over it,
                 told whether the reply answers a tool result (thinking.after_tool, from the handler's own
                 nodie_after_tool flag), whether tools were offered and whether
                 the user's words looked like a request; a reply to a press-button tool result (a cover asked
                 for without the push-to-talk button) is PRESS_BUTTON, said as it is: only when the reply
                 answers a tool result (the handler's flag; without it, the messages) and that result is the
                 last one since the latest fresh user turn.
Run by prepare-backend.py right after prepare-thinking.py; rerun prepare-backend.py rather than this script.
"""
import ast
from pathlib import Path

WRAPPER = '''
def chat_completion(self, messages, *args, **kwargs):
    from unmute.action_claims import PRESS_BUTTON, button_refused, cover_called, honest_stream, looks_like_request, request_of
    from unmute.thinking import after_tool
    inner = self._nodie_action_inner(messages, *args, **kwargs)
    request = request_of(messages)
    follow_up = after_tool(messages, getattr(self, 'nodie_after_tool', None))
    return honest_stream(inner, follow_up=follow_up, tools=getattr(self, 'tools', None),
                         requested=looks_like_request(request), request=request,
                         fixed=PRESS_BUTTON if follow_up and button_refused(messages) else None,
                         cover=follow_up and cover_called(messages))
'''


def install(source):
    tree = ast.parse(source)
    if any(isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == '_nodie_action_inner' for n in ast.walk(tree)):
        raise SystemExit('Honest actions already prepared; rerun prepare-backend.py instead')
    streams = [n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == 'VLLMStream']
    if len(streams) != 1:
        raise SystemExit('Unsupported Unmute LLM adapter: no single VLLMStream')
    methods = [n for n in streams[0].body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == 'chat_completion']
    if len(methods) != 1 or len(methods[0].args.args) < 2:
        raise SystemExit('Unsupported Unmute LLM adapter: chat_completion(self, messages)')
    methods[0].name = '_nodie_action_inner'
    streams[0].body.append(ast.parse(WRAPPER).body[0])
    return ast.unparse(ast.fix_missing_locations(tree)) + '\n'


if __name__ == '__main__':
    path = Path(__import__('os').environ.get('NODIE_GENERATED_DIR') or Path(__file__).resolve().parent / 'generated') / 'llm_utils.py'
    path.write_text(install(path.read_text(encoding='utf-8')), encoding='utf-8')
    print('Prepared honest actions: no "opening it" or "done" without a tool.')
