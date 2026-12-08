#!/usr/bin/env python3
"""Route the generated Unmute reply stream through action_claims.honest_stream() with a checked AST anchor.

  llm_utils.py   VLLMStream.chat_completion (whatever earlier scripts made of it, e.g. prepare-thinking.py's
                 planner) becomes _nodie_action_inner; the new chat_completion returns honest_stream() over it,
                 told whether the reply answers a tool result (thinking.after_tool, from the handler's own
                 nodie_after_tool flag), whether tools were offered and whether
                 the user's words looked like a request. Whenever the turn holds a cover result that was not
                 confirmed, the reply is replaced by action_claims.turn_line (PRESS_BUTTON, a refusal's own
                 text, or "I couldn't move the <device> from here."), read from the turn's tool results whatever
                 the follow-up flag says; only a fresh user turn (the handler's flag false) skips it, so a
                 cut-off line never swallows the next request.
Run by prepare-backend.py right after prepare-thinking.py; rerun prepare-backend.py rather than this script.
"""
import ast
from pathlib import Path

WRAPPER = '''
def chat_completion(self, messages, *args, **kwargs):
    from unmute.action_claims import honest_stream, looks_like_request, request_of, turn_line
    from unmute.thinking import after_tool
    inner = self._nodie_action_inner(messages, *args, **kwargs)
    request = request_of(messages)
    flag = getattr(self, 'nodie_after_tool', None)
    follow_up = after_tool(messages, flag)
    return honest_stream(inner, follow_up=follow_up, tools=getattr(self, 'tools', None),
                         requested=looks_like_request(request), request=request,
                         fixed=None if flag is False else turn_line(messages))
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
