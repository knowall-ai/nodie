"""voice/wake_word.py: the wake phrase matcher, the event stream and (when installed) the Vosk engine."""
import io
import json
import os
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'voice'))
import wake_word as ww  # noqa: E402


def words(*items):
    return [{'word': w, 'start': i * 0.3, 'end': i * 0.3 + 0.25, 'conf': c} for i, (w, c) in enumerate(items)]


def test_wake_span_finds_greeting_and_name_with_its_timing():
    span = ww.wake_span(words(('[unk]', 1.0), ('hey', 0.9), ('noddy', 0.8), ('[unk]', 1.0)), 0.5)
    assert span == (0.3, 0.85, 0.8)


def test_wake_span_accepts_two_word_name_and_other_greetings():
    assert ww.wake_span(words(('okay', 1.0), ('node', 0.9), ('e', 0.7)), 0.5) == (0.0, 0.85, 0.7)
    assert ww.wake_span(words(('hi', 1.0), ('noddy', 1.0)), 0.5)


def test_wake_span_refuses_low_confidence_bare_name_decoys_and_naughty():
    assert ww.wake_span(words(('hey', 1.0), ('noddy', 0.4)), 0.5) is None
    assert ww.wake_span(words(('noddy', 1.0)), 0.5) is None
    assert ww.wake_span(words(('hey', 1.0), ('nobody', 1.0)), 0.5) is None
    assert ww.wake_span(words(('hey', 1.0), ('naughty', 1.0)), 0.5) is None
    # The US-accent option accepts "hey naughty" only when asked for.
    assert ww.wake_span(words(('hey', 1.0), ('naughty', 1.0)), 0.5, ww.NAMES + ww.US_NAMES)


def test_decoys_never_contain_a_wake_phrase():
    phrases = {f'{g} {n}' for g in ww.GREETINGS for n in ww.NAMES}
    assert not phrases & set(ww.DECOYS)


class FakeEngine:
    name = 'fake'

    def __init__(self, hits):
        self.hits = hits  # {position_after_chunk: (start, end, score)}

    def feed(self, pcm, position):
        return self.hits.get(position)


def run_events(engine, seconds, refractory=ww.RATE):
    out = io.StringIO()
    stdout, sys.stdout = sys.stdout, out
    try:
        ww.run(engine, io.BytesIO(b'\0' * (seconds * ww.RATE * 2)), refractory_samples=refractory)
    finally:
        sys.stdout = stdout
    return [json.loads(line) for line in out.getvalue().splitlines()]


def test_run_emits_ready_then_wake_events_with_sample_offsets_only():
    events = run_events(FakeEngine({16000: (8000, 15000, 0.9)}), 2)
    assert events[0] == {'type': 'ready', 'engine': 'fake'}
    assert events[1] == {'type': 'wake', 'start': 8000, 'end': 15000, 'score': 0.9}
    # No text of any kind leaves the detector.
    assert all(set(e) <= {'type', 'engine', 'start', 'end', 'score'} for e in events)


def test_run_does_not_repeat_a_wake_within_the_refractory_period():
    hits = {16000: (8000, 15000, 0.9), 17600: (15500, 17000, 0.9), 48000: (40000, 47000, 0.9)}
    events = [e for e in run_events(FakeEngine(hits), 4) if e['type'] == 'wake']
    assert [e['start'] for e in events] == [8000, 40000]


def test_missing_engine_reports_a_code(monkeypatch, capsys):
    monkeypatch.setitem(sys.modules, 'vosk', None)
    assert ww.main(['--model', '/nonexistent']) == 2
    assert json.loads(capsys.readouterr().out) == {'type': 'error', 'code': 'engine-missing'}


MODEL = Path(os.environ.get('NODIE_WAKE_MODEL', ROOT / 'voice-models' / 'vosk-model-small-en-us-0.15'))


@pytest.mark.skipif(not MODEL.is_dir(), reason='wake word model not installed (scripts/setup-wake-word.sh)')
def test_vosk_engine_stays_quiet_on_silence():
    pytest.importorskip('vosk')
    engine = ww.VoskEngine(str(MODEL), 0.5)
    assert [e for e in run_events(engine, 3) if e['type'] == 'wake'] == []
