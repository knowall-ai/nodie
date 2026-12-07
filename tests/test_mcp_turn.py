"""Each tools/call carries its own session's turn (params._meta.nodieTurn), tested on the real upstream manager.

Upstream Unmute (tests/fixtures/unmute/mcp/mcp_manager.py, copied from the deployed tree) keeps ONE persistent
process per MCP server per session and builds its environment only when it spawns, so a turn in the
environment would be frozen at the first call. prepare_mcp_manager.patch adds the turn to every request instead;
the bridges read it there (unmute-service/kit/intent.cjs requestTurn).
"""
import asyncio
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SERVICE = ROOT / 'unmute-service'
FIXTURE = ROOT / 'tests/fixtures/unmute/mcp/mcp_manager.py'
sys.path.insert(0, str(SERVICE))
import prepare_mcp_manager  # noqa: E402
sys.path.pop(0)

BRIDGE = '''
const kit = require(%r);
const host = { id: 'echo', tools: [{ name: 'echo_turn', description: 'test', inputSchema: { type: 'object' } }],
  call: async (name, args, ctx) => ({ status: 'ok', utterance: ctx.turn ? ctx.turn.utterance : null, argumentsMeta: args._meta ?? null }) };
kit.serveStdio(kit.createMcpServer(host), { label: 'echo bridge' });
'''


def load_patched(source):
    """The patched manager as a module, with the mcp SDK and the package's exceptions stubbed."""
    class Err(Exception):
        def __init__(self, *args):
            super().__init__(*args)
    mcp = types.ModuleType('mcp')
    for name in ('ClientSession', 'StdioServerParameters', 'Tool'):
        setattr(mcp, name, type(name, (), {}))
    mcp.stdio_client = lambda *a, **k: None
    mcp_types = types.ModuleType('mcp.types')
    mcp_types.TextContent = type('TextContent', (), {})
    package = types.ModuleType('nodie_test_unmute_mcp'); package.__path__ = []
    exceptions = types.ModuleType('nodie_test_unmute_mcp.exceptions')
    exceptions.MCPToolNotFoundError = exceptions.MCPToolExecutionError = exceptions.MCPServerError = Err
    sys.modules.update({'mcp': mcp, 'mcp.types': mcp_types, 'nodie_test_unmute_mcp': package, 'nodie_test_unmute_mcp.exceptions': exceptions})
    module = types.ModuleType('nodie_test_unmute_mcp.mcp_manager'); module.__package__ = 'nodie_test_unmute_mcp'
    exec(compile(source, 'patched-mcp_manager', 'exec'), module.__dict__)
    return module


class PatchTests(unittest.TestCase):
    def test_the_patch_applies_to_the_real_upstream_manager(self):
        out = prepare_mcp_manager.patch(FIXTURE.read_text())
        self.assertIn("'_meta': {'nodieTurn': getattr(self, '_nodie_turn', None)}", out)
        compile(out, 'patched', 'exec')

    def test_an_unexpected_upstream_stops_before_anything(self):
        source = FIXTURE.read_text()
        changed = source.replace('"arguments": arguments or {}\n', '"arguments": arguments or {},\n                        "extra": 1\n', 1)
        self.assertNotEqual(changed, source)
        with self.assertRaises(SystemExit):
            prepare_mcp_manager.patch(changed)
        with self.assertRaises(SystemExit):
            prepare_mcp_manager.patch(source.replace('"tools/call"', '"tools/run"'))


@unittest.skipUnless(shutil.which('node') and (ROOT / 'node_modules/@modelcontextprotocol/sdk').exists(), 'needs node and the MCP SDK')
class PersistentProcessTests(unittest.TestCase):
    def test_one_persistent_bridge_sees_each_call_s_own_fresh_turn(self):
        module = load_patched(prepare_mcp_manager.patch(FIXTURE.read_text()))
        with tempfile.TemporaryDirectory() as d:
            bridge = Path(d) / 'echo.cjs'
            bridge.write_text(BRIDGE % str(SERVICE / 'kit/index.cjs'))
            manager = module.MCPManager(config_path=str(Path(d) / 'none.json'))
            manager.servers['echo'] = module.MCPServerConfig(name='echo', command='node', args=[str(bridge)])
            manager.available_tools['echo.echo_turn'] = object()
            turn = lambda text: json.dumps({'utterance': text, 'at': time.time(), 'previousUser': '', 'previousAssistant': ''})
            # A stale turn in the process environment at spawn must never be used for an Unmute call.
            old = os.environ.get('NODIE_HA_TURN')
            os.environ['NODIE_HA_TURN'] = turn('frozen at spawn')

            async def run():
                seen = []
                try:
                    for text in ('first question', 'second question', None):
                        manager._nodie_turn = turn(text) if text else None
                        seen.append(json.loads(await manager.execute_tool('echo.echo_turn', {'_meta': {'nodieTurn': turn('from the model')}})))
                    pids = {p.pid for p in manager.processes.values()}
                finally:
                    for p in manager.processes.values():
                        p.kill(); await p.wait()
                return seen, pids
            try:
                seen, pids = asyncio.run(run())
            finally:
                if old is None:
                    os.environ.pop('NODIE_HA_TURN', None)
                else:
                    os.environ['NODIE_HA_TURN'] = old
            self.assertEqual(len(pids), 1, 'one persistent process for all three calls')
            self.assertEqual([s['utterance'] for s in seen], ['first question', 'second question', None])
            # The model's own "_meta" stays inside its arguments, never becomes the turn.
            self.assertTrue(all(s['argumentsMeta'] is not None for s in seen))


class AllOrNothingTests(unittest.TestCase):
    def test_a_failing_step_leaves_generated_exactly_as_it_was(self):
        with tempfile.TemporaryDirectory() as d:
            repo = Path(d) / 'repo'
            shutil.copytree(SERVICE, repo / 'unmute-service', ignore=shutil.ignore_patterns('generated', 'node_modules', '__pycache__'))
            shutil.copy(ROOT / 'SYSTEM-PROMPT.md', repo / 'SYSTEM-PROMPT.md')
            generated = repo / 'unmute-service/generated'
            generated.mkdir()
            (generated / 'unmute_handler.py').write_text('# the working handler\n')
            before = {p.name: p.read_bytes() for p in generated.iterdir()}
            inode = (generated / 'unmute_handler.py').stat().st_ino
            # An Unmute tree with no LLM adapter.
            upstream = Path(d) / 'unmute'
            (upstream / 'unmute/llm').mkdir(parents=True)
            # Its first step writes a file (as the real one does), then the next step stops on a missing anchor.
            (repo / 'unmute-service/prepare-instructions.py').write_text(
                "import os\nfrom pathlib import Path\n(Path(os.environ['NODIE_GENERATED_DIR']) / 'system_prompt.py').write_text('# new prompt')\n")
            env = {k: v for k, v in os.environ.items() if k != 'NODIE_GENERATED_DIR'}
            run = subprocess.run([sys.executable, str(repo / 'unmute-service/prepare-backend.py'), str(upstream)], capture_output=True, text=True, env=env)
            self.assertNotEqual(run.returncode, 0)
            self.assertIn('generated/ was not changed', run.stderr + run.stdout)
            self.assertEqual({p.name: p.read_bytes() for p in generated.iterdir()}, before, 'not even the first step\'s file')
            self.assertEqual((generated / 'unmute_handler.py').stat().st_ino, inode)
            self.assertEqual([p.name for p in (repo / 'unmute-service').iterdir() if p.name.startswith('.generated-staging-')], [])


if __name__ == '__main__':
    unittest.main()
