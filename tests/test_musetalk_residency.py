"""MuseTalk loads and unloads on demand (musetalk-service/neural_api.py), without a GPU.

torch, diffusers, cv2 and the web framework are replaced by small fakes, so this checks the
residency state machine only: load, unload freeing CUDA memory, renders refused while unloaded,
an unload waiting for a render in progress, a failed load cleaning up, and local-only control.
"""
import asyncio
import importlib.util
import os
import sys
import types
import unittest
import weakref
from pathlib import Path
from unittest import mock

import numpy  # noqa: F401  imported once here, so the patched sys.modules does not reload it

SOURCE = Path(__file__).resolve().parents[1] / 'musetalk-service' / 'neural_api.py'


class HTTPException(Exception):
    def __init__(self, status_code, detail=''):
        super().__init__(detail)
        self.status_code, self.detail = status_code, detail


class FakeApp:
    def __init__(self, **_kwargs):
        pass

    def get(self, _path):
        return lambda function: function

    post = get


class FakeCuda:
    def __init__(self):
        self.calls = []

    def is_available(self):
        return True

    def empty_cache(self):
        self.calls.append('empty_cache')

    def ipc_collect(self):
        self.calls.append('ipc_collect')

    def mem_get_info(self):
        return (10 * 2**30, 24 * 2**30)


def load_module(preload='0'):
    cuda = FakeCuda()
    torch = types.ModuleType('torch')
    torch.cuda = cuda
    torch.float16 = 'float16'
    torch.inference_mode = lambda: (lambda function: function)
    fastapi = types.ModuleType('fastapi')
    fastapi.FastAPI, fastapi.HTTPException = FakeApp, HTTPException
    fastapi.Request = fastapi.Response = object
    stubs = {
        'torch': torch, 'fastapi': fastapi, 'cv2': types.ModuleType('cv2'), 'soundfile': types.ModuleType('soundfile'),
        'diffusers': types.SimpleNamespace(AutoencoderKL=None, UNet2DConditionModel=None),
        'scipy': types.ModuleType('scipy'), 'scipy.signal': types.SimpleNamespace(resample_poly=None),
        'transformers': types.SimpleNamespace(WhisperFeatureExtractor=None, WhisperModel=None),
    }
    with mock.patch.dict(sys.modules, stubs), mock.patch.dict(os.environ, {'NODIE_MUSETALK_PRELOAD': preload}):
        spec = importlib.util.spec_from_file_location('neural_api_under_test', SOURCE)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    return module, cuda


class Request:
    def __init__(self, origin=None):
        self.headers = {'origin': origin} if origin else {'content-type': 'audio/wav'}


class ResidencyTests(unittest.IsolatedAsyncioTestCase):
    async def test_load_then_unload_frees_cached_cuda_memory(self):
        api, cuda = load_module()
        api.Engine = lambda: types.SimpleNamespace(last_stats={})
        self.assertEqual((await api.health())['status'], 'unloaded')
        self.assertEqual((await api.health())['residency'], 'on-demand')
        loaded = await api.load(Request())
        self.assertEqual((loaded['status'], loaded['loaded']), ('ready', True))
        self.assertIsInstance(loaded['durationMs'], int)
        self.assertEqual((await api.load(Request()))['loaded'], False, 'a second load is a no-op')
        unloaded = await api.unload(Request())
        self.assertEqual((unloaded['status'], unloaded['unloaded']), ('unloaded', True))
        self.assertIsNone(api.engine)
        self.assertIn('empty_cache', cuda.calls)
        self.assertEqual((await api.unload(Request()))['unloaded'], False, 'a second unload is a no-op')

    async def test_render_is_refused_quickly_while_unloaded(self):
        api, _ = load_module()
        with self.assertRaises(HTTPException) as caught:
            await api.render(Request())
        self.assertEqual(caught.exception.status_code, 503)

    async def test_unload_waits_for_a_render_in_progress(self):
        api, _ = load_module()
        api.Engine = lambda: types.SimpleNamespace(last_stats={})
        await api.load(Request())
        await api.busy.acquire()  # a render holds the GPU lock
        unloading = asyncio.create_task(api.unload(Request()))
        await asyncio.sleep(0.05)
        self.assertFalse(unloading.done())
        self.assertIsNotNone(api.engine)
        api.busy.release()
        self.assertTrue((await unloading)['unloaded'])
        self.assertIsNone(api.engine)

    async def test_failed_load_cleans_up_and_reports_503(self):
        api, cuda = load_module()
        partial = []

        class OutOfMemory:
            def __init__(self):
                # Like Engine: some allocations made, then the next one fails.
                self.vae = bytearray(1024)
                partial.append(weakref.ref(self))
                raise RuntimeError('CUDA out of memory')
        api.Engine = OutOfMemory
        released = []
        # When the cache is emptied, the half-built engine must already be unreachable.
        cuda.empty_cache = lambda: released.append(partial[0]() is None)
        with self.assertRaises(HTTPException) as caught:
            await api.load(Request())
        self.assertEqual(caught.exception.status_code, 503)
        self.assertEqual((await api.health())['status'], 'failed')
        self.assertEqual(released, [True], 'the partial engine was freed before empty_cache()')
        self.assertIsNone(caught.exception.__context__ and caught.exception.__context__.__context__, 'no traceback chain keeps it alive')
        api.Engine = lambda: types.SimpleNamespace(last_stats={})
        self.assertEqual((await api.load(Request()))['status'], 'ready', 'a later load can succeed')

    async def test_browser_origins_cannot_load_or_unload(self):
        api, _ = load_module()
        for endpoint in (api.load, api.unload):
            with self.assertRaises(HTTPException) as caught:
                await endpoint(Request(origin='http://example.com'))
            self.assertEqual(caught.exception.status_code, 403)

    async def test_preload_keeps_the_old_start_up(self):
        api, _ = load_module(preload='1')
        api.Engine = lambda: types.SimpleNamespace(last_stats={})
        async with api.lifespan(None):
            self.assertEqual((await api.health())['status'], 'ready')
        self.assertIsNone(api.engine)
        api, _ = load_module(preload='0')
        async with api.lifespan(None):
            self.assertEqual((await api.health())['status'], 'unloaded')


if __name__ == '__main__':
    unittest.main()
