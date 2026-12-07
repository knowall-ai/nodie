"""prepare-backend.py's patch of Unmute's MCP manager (unmute/mcp/mcp_manager.py), as a function so tests can
run it on a copy of the real upstream file (tests/fixtures/unmute/mcp/mcp_manager.py).

- Each tools/call request carries the session's own turn as params._meta.nodieTurn.
- Longer deadline for Reverie saves; an unconfirmed save pauses further saves.
- One tool call at a time per session.
Raises SystemExit on any anchor that does not match, before anything is written.
"""
import ast
import textwrap


def patch(manager):
    # The bridge can spend 3.5 s on the intent check + 5 s connecting + 2.5 s looking up + 7 s confirming a save.
    # Keep its outer deadline above that budget, and retain uncertainty if the child dies.
    manager_tree = ast.parse(manager)
    manager_class = next(n for n in manager_tree.body if isinstance(n, ast.ClassDef) and any(isinstance(m, ast.AsyncFunctionDef) and m.name == 'execute_tool' for m in n.body))
    execute = next(n for n in manager_class.body if isinstance(n, ast.AsyncFunctionDef) and n.name == 'execute_tool')
    execute.name = '_nodie_execute_tool'
    timeouts = [n for n in ast.walk(execute) if isinstance(n, ast.Call) and ast.unparse(n.func) == 'asyncio.wait_for' and n.args and ast.unparse(n.args[0]) == 'process.stdout.readline()']
    if len(timeouts) != 1:
        raise SystemExit('Unsupported MCP tool deadline; inspect upstream')
    # Its own session's turn rides on each tools/call request as params._meta.nodieTurn (the bridges read it there,
    # kit/intent.cjs requestTurn). Upstream keeps ONE persistent process per server per session and builds its env
    # only when it spawns, so an env value would be frozen at the first call. The model's arguments are a separate
    # key and cannot reach params._meta. The handler sets self._nodie_turn before each generation (see above).
    calls = [n for n in ast.walk(execute) if isinstance(n, ast.Dict) and any(isinstance(k, ast.Constant) and k.value == 'method' for k in n.keys)
             and any(isinstance(k, ast.Constant) and k.value == 'method' and isinstance(v, ast.Constant) and v.value == 'tools/call' for k, v in zip(n.keys, n.values))]
    if len(calls) != 1:
        raise SystemExit('Unsupported MCP tools/call request; inspect upstream')
    params = [v for k, v in zip(calls[0].keys, calls[0].values) if isinstance(k, ast.Constant) and k.value == 'params']
    if len(params) != 1 or not isinstance(params[0], ast.Dict) or [getattr(k, 'value', None) for k in params[0].keys] != ['name', 'arguments']:
        raise SystemExit('Unsupported MCP tools/call params (expected exactly name and arguments); inspect upstream')
    params[0].keys.append(ast.Constant('_meta'))
    params[0].values.append(ast.parse("{'nodieTurn': getattr(self, '_nodie_turn', None)}", mode='eval').body)
    next(k for k in timeouts[0].keywords if k.arg == 'timeout').value = ast.parse("20.0 if tool_name == 'reverie.save_memory' else 10.0", mode='eval').body
    manager_tree.body.extend(ast.parse('_nodie_uncertain_save = False').body)
    wrapper = ast.parse(textwrap.dedent('''
    async def execute_tool(self, tool_name, arguments):
        global _nodie_uncertain_save
        saving = tool_name == 'reverie.save_memory'
        if saving and _nodie_uncertain_save:
            return __import__('json').dumps({'status': 'not-saved', 'reason': 'A previous save is unconfirmed. Further saves are paused until stored notes are checked and the backend is restarted.'})
        try:
            result = await self._nodie_execute_tool(tool_name, arguments)
            if saving:
                try:
                    status = __import__('json').loads(result).get('status')
                except (ValueError, AttributeError, TypeError):
                    status = 'unknown'
                if status not in ('saved', 'not-saved'):
                    _nodie_uncertain_save = True
                    return __import__('json').dumps({'status': 'unknown', 'reason': 'Saving was not confirmed and might have committed. Do not retry automatically. Check stored notes before restarting the backend.'})
            return result
        except asyncio.CancelledError:
            if saving:
                _nodie_uncertain_save = True
            raise
        except Exception:
            if not saving:
                raise
            _nodie_uncertain_save = True
            return __import__('json').dumps({'status': 'unknown', 'reason': 'Saving was not confirmed and might have committed. Do not retry automatically. Check stored notes before restarting the backend.'})
    ''')).body[0]
    wrapper.name = '_nodie_guarded_execute_tool'
    manager_class.body.append(wrapper)
    manager_class.body.append(ast.parse("async def execute_tool(self, tool_name, arguments):\n    lock = getattr(self, '_nodie_tool_lock', None)\n    if lock is None:\n        lock = self._nodie_tool_lock = asyncio.Lock()\n    async with lock:\n        return await self._nodie_guarded_execute_tool(tool_name, arguments)\n").body[0])
    return ast.unparse(ast.fix_missing_locations(manager_tree))
