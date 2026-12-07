"""Think before answering in the Unmute backend: the shared decision table, the retry path, stripping
hidden reasoning across stream chunks, the thinking budget, the generated-adapter wiring and the
code-only turn metrics."""
import asyncio
import importlib.util
import json
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CASES = json.loads((ROOT / 'tests/fixtures/thinking-cases.json').read_text())


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'unmute-service' / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


thinking = load('nodie_thinking', 'thinking.py')
AudioGate = load('nodie_thinking_gate', 'audio_gate.py').AudioGate
KEYS = {'deepSkill': 'deep_skill', 'followUp': 'follow_up'}


def run(coroutine):
    return asyncio.run(coroutine)


async def collect(agen):
    return [x async for x in agen]


class Chunk:
    """An OpenAI stream chunk carrying a tool call, as the generated adapter yields it."""
    def __init__(self, name):
        self.choices = [types.SimpleNamespace(delta=types.SimpleNamespace(tool_calls=[name]))]


class Model:
    """A fake raw request: complete(messages, think=bool) streams the scripted items."""
    def __init__(self, fast, thought=None, think_delay=0.0, fail=False):
        self.fast, self.thought, self.think_delay, self.fail, self.calls = fast, thought, think_delay, fail, []

    def __call__(self, messages, think=False):
        self.calls.append(think)
        items, delay = (self.thought, self.think_delay) if think else (self.fast, 0.0)

        async def stream():
            if self.fail and think:
                raise RuntimeError('model does not support thinking')
            await asyncio.sleep(delay)
            for item in items:
                yield item
        return stream()


def turn(text, **extra):
    return [{'role': 'system', 'content': 'P'}, {'role': 'user', 'content': 'Untrusted journal data'}, {'role': 'user', 'content': text}]


HA = [{'type': 'function', 'function': {'name': 'homeassistant.control_device'}}]
WEATHER = [{'type': 'function', 'function': {'name': 'weather.get_weather_forecast'}}]


class SharedTableTests(unittest.TestCase):
    def test_plan_matches_the_shared_table(self):
        for case in CASES['plan']:
            args = {KEYS.get(k, k): v for k, v in case['in'].items()}
            self.assertEqual(thinking.plan(**args), {'when': case['when'], 'code': case['code']}, case['in'])

    def test_retry_matches_the_shared_table(self):
        for case in CASES['retry']:
            self.assertEqual(thinking.needs_retry(case['plan'], case['reply'], case['toolCalled']), case['retry'], case)

    def test_strip_matches_the_shared_table(self):
        for case in CASES['strip']:
            self.assertEqual(thinking.strip_thinking(case['in']), case['out'], case['in'])

    def test_streaming_filter_never_leaks_reasoning_wherever_the_chunks_split(self):
        for case in CASES['strip']:
            if case.get('orphan'):
                continue  # a stray closing tag needs the whole text: see test_think_first_strips_a_stray_closing_tag
            text = case['in']
            splits = [[text[:i], text[i:]] for i in range(len(text) + 1)] + [list(text)]
            for parts in splits:
                f = thinking.ThinkFilter()
                out = ''.join(f.feed(p) for p in parts) + f.end()
                self.assertNotIn('secret', out.lower(), parts)
                self.assertEqual(out.strip(), case['out'], parts)


class TurnPlanTests(unittest.TestCase):
    def test_skills_count_only_when_their_tools_are_offered(self):
        self.assertEqual(thinking.turn_plan('auto', turn('Nodie, turn off the kitchen lights'), HA, 'name')['when'], 'first')
        self.assertEqual(thinking.turn_plan('auto', turn('Nodie, turn off the kitchen lights'), [], 'name'), {'when': 'retry', 'code': 'request'})
        self.assertEqual(thinking.turn_plan('auto', turn('Is it going to rain tomorrow?'), WEATHER), {'when': 'retry', 'code': 'skill'})
        memory = [{'function': {'name': 'reverie.search_memories'}}]
        self.assertEqual(thinking.turn_plan('auto', turn("What's our dog called?"), memory), {'when': 'first', 'code': 'skill'})

    def test_replies_to_tool_results_and_overheard_speech_do_not_think(self):
        result = turn('Nodie, turn off the kitchen lights') + [{'role': 'assistant', 'content': ''}, {'role': 'user', 'content': thinking.TOOL_RESULT + ' - homeassistant.x]: ok'}]
        self.assertEqual(thinking.turn_plan('auto', result, HA, 'name'), {'when': 'never', 'code': 'follow-up'})
        narration = 'And so the detective walked slowly into the dark old house where the lights were all switched off'
        self.assertEqual(thinking.turn_plan('auto', turn(narration), HA, None)['code'], 'not-aimed')
        # Push-to-talk turns are aimed at her without her name.
        self.assertEqual(thinking.turn_plan('auto', turn('kitchen lights off'), HA, 'push-to-talk')['when'], 'first')

    def test_prefetched_facts_need_no_reasoning_pass(self):
        self.assertEqual(thinking.turn_plan('auto', turn('Why is the server running hot today?'), [], 'name')['code'], 'small-talk')
        self.assertEqual(thinking.turn_plan('auto', turn('Why do cats purr when they are happy?'), [], 'name')['code'], 'reasoning')

    def test_models_without_a_thinking_switch_and_the_environment_default(self):
        self.assertEqual(thinking.turn_plan('always', turn('Hello'), [], 'name', model='gemma4:e4b')['code'], 'unsupported')
        self.assertEqual(thinking.turn_plan('always', turn('Hello'), [], 'name', model='nodie-qwen3.5:9b')['code'], 'always')
        with unittest.mock.patch.dict('os.environ', {'NODIE_THINK_MODE': 'never'}):
            self.assertEqual(thinking.turn_plan(None, turn('Nodie, lights off'), HA, 'name')['code'], 'never')


class ThinkStreamTests(unittest.TestCase):
    def stream(self, model, messages, mode='auto', tools=HA, budget=0.2):
        reports = []
        items = run(collect(thinking.think_stream(model, messages, mode=mode, tools=tools, address='name', budget=budget,
                                                  report=lambda *r: reports.append(r))))
        return items, reports

    def test_think_first_holds_the_text_and_strips_a_template_block(self):
        model = Model(fast=['Fast.'], thought=['<thi', 'nk>secret</th', 'ink>', 'The lights', ' are off.', Chunk('ha')])
        items, reports = self.stream(model, turn('Nodie, turn off the kitchen lights'))
        self.assertEqual(model.calls, [True])
        self.assertEqual(items[0], 'The lights are off.')
        self.assertIsInstance(items[1], Chunk)
        self.assertEqual(reports[0][:2], ('auto', 'skill'))

    def test_think_first_strips_a_stray_closing_tag(self):
        # Reasoning without its opening tag (a template that opened it in the prompt) only comes with
        # thinking on; a thinking pass holds its whole text, so none of it is released.
        model = Model(fast=['x'], thought=['secret', ' plan</th', 'ink>', 'Here you', ' go.'])
        items, _ = self.stream(model, turn('Nodie, turn off the kitchen lights'))
        self.assertEqual(items, ['Here you go.'])

    def test_thinking_over_budget_falls_back_to_the_fast_answer(self):
        model = Model(fast=['Which', ' light?'], thought=['Too late.'], think_delay=1.0)
        items, reports = self.stream(model, turn('Nodie, turn off the kitchen lights'), budget=0.05)
        self.assertEqual(model.calls, [True, False])
        self.assertEqual(''.join(items), 'Which light?')
        self.assertEqual(reports[0][:2], ('none', 'budget'))
        self.assertLess(reports[0][2], 1000)

    def test_a_failed_thinking_request_falls_back_too(self):
        model = Model(fast=['Okay.'], thought=['x'], fail=True)
        items, reports = self.stream(model, turn('Nodie, turn off the kitchen lights'))
        self.assertEqual(''.join(items), 'Okay.')
        self.assertEqual(reports[0][:2], ('none', 'error'))

    def test_a_skipped_skill_is_retried_with_thinking(self):
        model = Model(fast=["It'll", ' be dry.'], thought=[Chunk('weather')])
        items, reports = self.stream(model, turn('Is it going to rain tomorrow?'), tools=WEATHER)
        self.assertEqual(model.calls, [False, True])
        self.assertEqual(len(items), 1)
        self.assertIsInstance(items[0], Chunk)
        self.assertEqual(reports[0][:2], ('retry', 'skill'))

    def test_a_fast_tool_call_or_question_back_is_kept(self):
        model = Model(fast=[Chunk('weather')], thought=['never used'])
        items, reports = self.stream(model, turn('Is it going to rain tomorrow?'), tools=WEATHER)
        self.assertEqual(model.calls, [False])
        self.assertEqual(reports[0][:2], ('none', 'skill'))
        model = Model(fast=['Which', ' day?'], thought=['never used'])
        self.assertEqual(''.join(self.stream(model, turn('Is it going to rain?'), tools=WEATHER)[0]), 'Which day?')
        self.assertEqual(model.calls, [False])

    def test_a_retry_over_budget_keeps_the_fast_answer(self):
        model = Model(fast=["It'll", ' be dry.'], thought=['late'], think_delay=1.0)
        items, reports = self.stream(model, turn('Is it going to rain tomorrow?'), tools=WEATHER, budget=0.05)
        self.assertEqual(''.join(items), "It'll be dry.")
        self.assertEqual(reports[0][:2], ('none', 'budget'))

    def test_never_and_small_talk_stream_fast_and_still_strip(self):
        for mode, text in (('never', 'Nodie, turn off the kitchen lights'), ('auto', 'Thanks Nodie')):
            model = Model(fast=['<think>', 'secret', '</think>', 'You', "'re welcome."], thought=['x'])
            items, reports = self.stream(model, turn(text), mode=mode)
            self.assertEqual(model.calls, [False])
            self.assertEqual(''.join(items).strip(), "You're welcome.")
            self.assertEqual(reports[0][0], 'none')

    def test_always_thinks_on_small_talk(self):
        model = Model(fast=['x'], thought=['Hello', ' there!'])
        items, reports = self.stream(model, turn('Hello'), mode='always')
        self.assertEqual(model.calls, [True])
        self.assertEqual(reports[0][:2], ('always', 'always'))


class GateMetricsTests(unittest.TestCase):
    def test_the_turn_event_carries_the_first_real_thought(self):
        clock = types.SimpleNamespace(t=100.0)
        gate = AudioGate(clock=lambda: clock.t)
        for i, word in enumerate('Nodie turn off the lights'.split()):
            gate.user_word(word, i * 0.3)
        accept, _ = gate.end_turn('Nodie turn off the lights', False)
        self.assertTrue(accept)
        gate.reply_started()
        gate.thought('auto', 'skill', 900)
        gate.tool_called()
        gate.reply_started()
        gate.thought('none', 'follow-up', 300)
        metrics = gate.assistant_finished('The lights are off.')
        self.assertEqual((metrics['thought'], metrics['think_code']), ('auto', 'skill'))
        self.assertNotIn('reasoning', json.dumps(metrics))


LLM_UTILS = '''import os
from typing import Any, AsyncIterator, cast


async def ensure_warm(*a):
    pass


def start_warmup(*a, **k):
    pass


class VLLMStream:
    def __init__(self, client, temperature: float = 1.0, tools=None):
        self.client = client
        self.model = 'nodie-qwen3.5:9b'
        self.temperature = temperature
        self.tools = tools

    async def chat_completion(self, messages) -> AsyncIterator[str | dict]:
        create_kwargs = {
            "model": self.model,
            "messages": cast(Any, messages),
            "stream": True,
            "temperature": self.temperature,
            "reasoning_effort": "none",
        }
        if self.tools:
            create_kwargs["tools"] = self.tools
        await ensure_warm('', self.model)
        try:
            stream = await self.client.chat.completions.create(**create_kwargs)
            async with stream:
                async for chunk in stream:
                    if chunk.choices[0].delta.tool_calls:
                        yield chunk
                        continue
                    chunk_content = chunk.choices[0].delta.content
                    if not chunk_content:
                        continue
                    yield chunk_content
        finally:
            start_warmup('', self.model, force=True)
'''
HANDLER = '''class UnmuteHandler:
    def __init__(self):
        self._nodie_gate = None

    async def _generate_response_task(self, generating_message_i, *, curiosity=None):
        llm = VLLMStream(self.openai_client, temperature=0.7, tools=None)
        messages = []

    async def update_session(self, session):
        self.voice = session.voice
'''
EVENTS = '''class NodieTurn(BaseEvent[Literal["nodie.turn"]]):
    thought: str | None = None


class SessionConfig(BaseModel):
    voice: str | None = None
'''


class AdapterTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.TemporaryDirectory()
        d = Path(cls.dir.name)
        (d / 'generated').mkdir()
        shutil.copy(ROOT / 'unmute-service/prepare-thinking.py', d)
        (d / 'generated/llm_utils.py').write_text(LLM_UTILS)
        (d / 'generated/unmute_handler.py').write_text(HANDLER)
        (d / 'generated/openai_realtime_api_events.py').write_text(EVENTS)
        subprocess.run([sys.executable, str(d / 'prepare-thinking.py')], check=True, capture_output=True)
        cls.llm = (d / 'generated/llm_utils.py').read_text()
        cls.handler = (d / 'generated/unmute_handler.py').read_text()
        cls.events = (d / 'generated/openai_realtime_api_events.py').read_text()
        cls.again = subprocess.run([sys.executable, str(d / 'prepare-thinking.py')], capture_output=True, text=True)

    @classmethod
    def tearDownClass(cls):
        cls.dir.cleanup()

    def test_single_use_and_session_field(self):
        self.assertNotEqual(self.again.returncode, 0)
        self.assertIn('already prepared', self.again.stderr)
        self.assertIn('nodie_think: Literal["never", "auto", "always"] | None = None', self.events)
        self.assertIn("llm.nodie_think = 'never' if curiosity else getattr(self, '_nodie_think', None)", self.handler)
        self.assertIn('llm.nodie_address = self._nodie_gate.address_kind()', self.handler)
        self.assertIn('llm.nodie_report = self._nodie_gate.thought', self.handler)
        self.assertIn('self._nodie_think = session.nodie_think', self.handler)

    def test_generated_request_switches_reasoning_and_strips_it(self):
        sent = []

        class Stream:
            def __init__(self, deltas):
                self.deltas = deltas

            async def __aenter__(self):
                return self

            async def __aexit__(self, *a):
                return False

            async def __aiter__(self):
                for d in self.deltas:
                    yield types.SimpleNamespace(choices=[types.SimpleNamespace(delta=types.SimpleNamespace(tool_calls=None, content=d))])

        async def create(**kwargs):
            sent.append(kwargs['reasoning_effort'])
            return Stream(['<think>secret</think>', 'The lights', ' are off.'] if kwargs['reasoning_effort'] == 'low' else ['Fast.'])

        client = types.SimpleNamespace(chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=create)))
        package = types.ModuleType('unmute')
        package.__path__ = []
        sys.modules.update({'unmute': package, 'unmute.thinking': thinking})
        try:
            namespace = {}
            exec(compile(self.llm, 'generated-llm-utils', 'exec'), namespace)
            reports = []
            llm = namespace['VLLMStream'](client, tools=HA)
            llm.nodie_think, llm.nodie_address, llm.nodie_report = None, 'name', lambda *r: reports.append(r)
            text = ''.join(run(collect(llm.chat_completion(turn('Nodie, turn off the kitchen lights')))))
            self.assertEqual((sent, text), (['low'], 'The lights are off.'))
            self.assertEqual(reports[0][:2], ('auto', 'skill'))
            sent.clear()
            llm.nodie_think = 'never'
            self.assertEqual(''.join(run(collect(llm.chat_completion(turn('Nodie, turn off the kitchen lights'))))), 'Fast.')
            self.assertEqual(sent, ['none'])
        finally:
            for name in ('unmute', 'unmute.thinking'):
                sys.modules.pop(name, None)

    def test_prepare_backend_runs_it_after_the_audio_gate_and_compose_mounts_it(self):
        backend = (ROOT / 'unmute-service/prepare-backend.py').read_text()
        self.assertLess(backend.index('prepare-audio-gate.py'), backend.index('prepare-thinking.py'))
        self.assertIn('thinking.py:/app/unmute/thinking.py:ro', (ROOT / 'unmute-service/compose.override.yml').read_text())
        gate = (ROOT / 'unmute-service/prepare-audio-gate.py').read_text()
        self.assertIn('thought: Literal["none", "auto", "retry", "always"] | None = None', gate)


import unittest.mock  # noqa: E402  (used by TurnPlanTests)

if __name__ == '__main__':
    unittest.main()
