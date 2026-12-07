"""The on-screen camera recognises faces only, so it must never pause her tools.

Unmute blocks every tool for the rest of the session once a scene snapshot arrives
(prepare-backend.py `_scene_tools_blocked`, prepare-curiosity.py for curiosity snapshots).
The camera Nodie turns on by herself sends status 'camera-on-awaiting-analysis' and never an
image or a curiosity scene (modules/vision-context.js, modules/avatar-controls.js). This pins the
backend side: only 'snapshot' blocks, and the recognition-only status attaches no image.
"""
import ast
import importlib.util
import sys
import types
import unittest
from pathlib import Path

root = Path(__file__).resolve().parents[1] / 'unmute-service'


def scene_patches():
    tree = ast.parse((root / 'prepare-backend.py').read_text())
    found = [n for n in ast.walk(tree) if isinstance(n, ast.Assign) and [ast.unparse(t) for t in n.targets] == ['scene_patches']]
    assert len(found) == 1
    return ast.literal_eval(found[0].value)


def handler_class():
    """The patched UnmuteHandler.update_session, as prepare-backend.py writes it."""
    patch = next(new for old, new in scene_patches() if old.strip().startswith('async def update_session'))
    source = 'class Handler:\n    def __init__(self):\n        self._scene_data = None\n        self._scene_tools_blocked = False\n' + patch + '\n        pass\n'
    namespace = {'ora': types.SimpleNamespace(SessionConfig=object)}
    exec(compile(source, 'prepare-backend update_session', 'exec'), namespace)
    return namespace['Handler']


class Scene:
    def __init__(self, **data): self.data = data; self.status = data['status']
    def model_dump(self, exclude_none=True): return dict(self.data)


def update(handler, scene):
    import asyncio
    asyncio.run(handler.update_session(types.SimpleNamespace(scene_data=scene)))


class RecognitionOnlyCamera(unittest.TestCase):
    def test_only_a_snapshot_blocks_tools(self):
        Handler = handler_class()
        h = Handler()
        # The on-screen camera, repeatedly: on, recognising faces, no image.
        for _ in range(3): update(h, Scene(status='camera-on-awaiting-analysis'))
        update(h, Scene(status='camera-off'))
        self.assertFalse(h._scene_tools_blocked)
        # A person's camera with a picture: blocked, as before.
        update(h, Scene(status='snapshot', capturedAt='2026-01-01T00:00:00Z', imageJpeg='/9j/'))
        self.assertTrue(h._scene_tools_blocked)

    def test_curiosity_blocks_only_on_its_own_snapshot(self):
        source = (root / 'prepare-curiosity.py').read_text()
        self.assertIn("if session.curiosity_scene and session.curiosity_scene.status == 'snapshot': self._scene_tools_blocked = True", source)

    def test_recognition_only_status_attaches_no_image_and_says_on(self):
        spec = importlib.util.spec_from_file_location('unmute.scene_context', root / 'scene_context.py')
        module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module); sys.modules['unmute.scene_context'] = module
        messages = module.scene_messages([{'role': 'system', 'content': 'You are Nodie.'}, {'role': 'user', 'content': 'Turn on the lights'}], {'status': 'camera-on-awaiting-analysis'})
        self.assertEqual(len(messages), 2, 'no image message is inserted')
        self.assertIn('Current camera device state: ON.', messages[0]['content'])
        self.assertNotIn('image_url', str(messages))


if __name__ == '__main__':
    unittest.main()
