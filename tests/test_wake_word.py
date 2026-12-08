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


class ScriptedRecognizer:
    """A stand-in for Vosk's KaldiRecognizer: each AcceptWaveform call plays the next scripted step.

    A step is (final, words): words as Vosk reports them ([{word, start, end, conf}], seconds from the
    recogniser's first sample), as a final result or as a partial result.
    """

    def __init__(self, script):
        self.script, self.step = script, (False, [])

    def SetWords(self, value):
        pass

    def SetPartialWords(self, value):
        pass

    def AcceptWaveform(self, pcm):
        self.step = self.script.pop(0) if self.script else (False, [])
        return self.step[0]

    def Result(self):
        return json.dumps({'result': self.step[1]})

    def PartialResult(self):
        return json.dumps({'partial_result': self.step[1]})


def timed(*items):
    """(word, start, end, conf) tuples to Vosk words."""
    return [{'word': w, 'start': s, 'end': e, 'conf': c} for w, s, e, c in items]


def scripted_engine(*scripts):
    """A VoskEngine whose recognisers play the given scripts in order (one per reset)."""
    queue = [list(s) for s in scripts]
    return ww.VoskEngine(None, 0.5, recognizer=lambda grammar: ScriptedRecognizer(queue.pop(0) if queue else []))


def wake_events(engine, seconds):
    return [e for e in run_events(engine, seconds) if e['type'] == 'wake']


# "hey noddy open youtube" in one breath: hey 0.2-0.45 s, noddy 0.45-0.9 s, then the command until ~1.8 s.
ONE_BREATH = [
    (False, []),                                                                      # 0.1 s
    (False, []), (False, []),                                                         # 0.3 s
    (False, timed(('hey', 0.2, 0.45, 0.9))),                                          # 0.4 s
    (False, timed(('hey', 0.2, 0.45, 0.9), ('noddy', 0.45, 0.6, 0.3))),               # 0.5 s: name still uncertain
    (False, timed(('hey', 0.2, 0.45, 0.9), ('noddy', 0.45, 0.7, 0.4))),               # 0.6 s
    (False, timed(('hey', 0.2, 0.45, 0.9), ('noddy', 0.45, 0.8, 0.45))),              # 0.7 s
    (False, timed(('hey', 0.2, 0.45, 0.9), ('noddy', 0.45, 0.9, 0.5))),               # 0.8 s: confident enough
    (False, timed(('hey', 0.2, 0.45, 0.9), ('noddy', 0.45, 0.9, 0.8), ('[unk]', 0.9, 1.0, 1.0))),
] + [(False, timed(('hey', 0.2, 0.45, 0.9), ('noddy', 0.45, 0.9, 0.9), ('[unk]', 0.9, 1.8, 1.0)))] * 9 + [
    (True, timed(('hey', 0.2, 0.45, 0.95), ('noddy', 0.45, 0.9, 0.95), ('[unk]', 0.9, 1.8, 1.0))),   # final after the endpoint
]


def test_one_breath_wake_is_reported_from_the_partial_while_the_command_is_still_being_spoken():
    events = wake_events(scripted_engine(ONE_BREATH), 3)
    assert len(events) == 1
    # Reported at the first partial that holds the phrase with enough confidence (0.8 s in), not at the final
    # (1.8 s), so the command after "noddy" (0.9 s) is still ahead of the caller.
    assert events[0] == {'type': 'wake', 'start': int(0.2 * ww.RATE), 'end': min(int(0.9 * ww.RATE), 8 * ww.CHUNK), 'score': None}
    assert events[0]['end'] <= int(0.9 * ww.RATE)


def test_partial_below_the_threshold_never_fires_and_decoys_never_fire():
    quiet = [(False, timed(('hey', 0.2, 0.45, 0.9), ('noddy', 0.45, 0.9, 0.4)))] * 10 + [(True, timed(('hey', 0.2, 0.45, 0.9), ('nobody', 0.45, 0.9, 0.9)))]
    assert wake_events(scripted_engine(quiet), 2) == []
    decoy = [(False, timed(('hey', 0.2, 0.45, 0.9), ('nobody', 0.45, 0.9, 0.9)))] * 10
    assert wake_events(scripted_engine(decoy), 2) == []


def test_final_only_hit_has_its_end_capped_when_the_name_is_stretched_over_the_command():
    # The partials never held the phrase confidently; the final (after the endpoint) stretched "noddy" over
    # "open youtube" (0.45-1.8 s). The end is capped at 0.8 s after the name starts, not the end of the command.
    script = [(False, timed(('hey', 0.2, 0.45, 0.9), ('noddy', 0.45, 0.9, 0.3)))] * 20 + [(True, timed(('hey', 0.2, 0.45, 0.9), ('noddy', 0.45, 1.8, 0.9)))]
    events = wake_events(scripted_engine(script), 3)
    assert events == [{'type': 'wake', 'start': int(0.2 * ww.RATE), 'end': int((0.45 + ww.NAME_MAX_S) * ww.RATE), 'score': 0.9}]


def test_offsets_are_counted_from_the_first_byte_across_recogniser_resets():
    # First utterance has no wake phrase (final at 1.0 s resets the recogniser); the second recogniser's
    # timings are relative to its own start.
    first = [(False, [])] * 9 + [(True, timed(('[unk]', 0.1, 0.8, 1.0)))]
    second = [(False, [])] * 4 + [(False, timed(('hey', 0.1, 0.3, 0.9), ('noddy', 0.3, 0.5, 0.9)))]
    events = wake_events(scripted_engine(first, second), 3)
    assert events == [{'type': 'wake', 'start': ww.RATE + int(0.1 * ww.RATE), 'end': ww.RATE + int(0.5 * ww.RATE), 'score': None}]  # a partial hit: no score


def test_wake_span_caps_a_stretched_name_but_keeps_a_normal_one():
    assert ww.wake_span(timed(('hey', 0.0, 0.3, 1.0), ('noddy', 0.3, 2.5, 1.0)), 0.5) == (0.0, 0.3 + ww.NAME_MAX_S, 1.0)
    assert ww.wake_span(timed(('hey', 0.0, 0.3, 1.0), ('noddy', 0.3, 0.7, 1.0)), 0.5) == (0.0, 0.7, 1.0)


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


def test_a_word_without_a_confidence_gives_no_score_never_a_certain_one():
    # A word with no confidence: the phrase still wakes her, but its score is unknown (None), never 1.0.
    partial = [{'word': 'hey', 'start': 0.0, 'end': 0.25}, {'word': 'noddy', 'start': 0.3, 'end': 0.55}]
    assert ww.wake_span(partial, 0.5) == (0.0, 0.55, None)
    mixed = [{'word': 'hey', 'start': 0.0, 'end': 0.25, 'conf': 0.9}, {'word': 'noddy', 'start': 0.3, 'end': 0.55}]
    assert ww.wake_span(mixed, 0.5) == (0.0, 0.55, None)
    # A known confidence below the threshold still refuses the phrase.
    low = [{'word': 'hey', 'start': 0.0, 'end': 0.25, 'conf': 0.3}, {'word': 'noddy', 'start': 0.3, 'end': 0.55}]
    assert ww.wake_span(low, 0.5) is None


def test_a_wake_with_no_score_is_emitted_as_null():
    engine = scripted_engine([(False, [{'word': 'hey', 'start': 0.2, 'end': 0.45}, {'word': 'noddy', 'start': 0.45, 'end': 0.9}])] * 10)
    events = wake_events(engine, 2)
    assert len(events) == 1 and events[0]['score'] is None
    assert json.loads(json.dumps(events[0]))['score'] is None


def test_a_partial_result_hit_never_has_a_score_even_with_confident_words():
    # Real-shaped partial: Vosk's partial_result words, here with conf 1.0. Still no score: a partial is never sure.
    partial = [(False, timed(('hey', 0.2, 0.45, 1.0), ('noddy', 0.45, 0.9, 1.0)))] * 10
    events = wake_events(scripted_engine(partial), 2)
    assert len(events) == 1 and events[0]['score'] is None


def test_a_final_result_with_confident_words_keeps_its_score():
    final = [(False, [])] * 3 + [(True, timed(('hey', 0.2, 0.45, 0.95), ('noddy', 0.45, 0.9, 0.92)))]
    events = wake_events(scripted_engine(final), 2)
    assert len(events) == 1 and events[0]['score'] == 0.92


def test_a_confidence_that_is_not_a_number_from_0_to_1_counts_as_missing():
    for bad in (float('nan'), float('inf'), -0.2, 1.5, 'high', None):
        span = [{'word': 'hey', 'start': 0.0, 'end': 0.25, 'conf': 0.9}, {'word': 'noddy', 'start': 0.3, 'end': 0.55, 'conf': bad}]
        assert ww.wake_span(span, 0.5) == (0.0, 0.55, None), bad


def test_a_score_just_below_the_cover_bar_is_never_rounded_up():
    final = [(False, [])] * 3 + [(True, timed(('hey', 0.2, 0.45, 0.95), ('noddy', 0.45, 0.9, 0.7996)))]
    events = wake_events(scripted_engine(final), 2)
    assert len(events) == 1 and events[0]['score'] < 0.8


def test_a_confidence_of_the_wrong_type_or_a_huge_int_counts_as_missing_and_never_crashes():
    for bad in (True, False, '0.95', '1', 10 ** 400):
        span = [{'word': 'hey', 'start': 0.0, 'end': 0.25, 'conf': 0.9}, {'word': 'noddy', 'start': 0.3, 'end': 0.55, 'conf': bad}]
        assert ww.wake_span(span, 0.5) == (0.0, 0.55, None), repr(bad)[:20]
        final = [(False, [])] * 3 + [(True, [{**w, 'start': w['start'] + 0.2, 'end': w['end'] + 0.2} for w in span])]
        events = wake_events(scripted_engine(final), 2)
        assert len(events) == 1 and events[0]['score'] is None, repr(bad)[:20]


def test_an_openwakeword_hit_never_has_a_score():
    class FakeModel:
        def predict(self, frame):
            return {'hey_nodie': 0.99}

        def reset(self):
            pass

    class FakeNp:
        int16 = 'int16'

        @staticmethod
        def frombuffer(pcm, dtype=None):
            return pcm

    engine = object.__new__(ww.OpenWakeWordEngine)
    engine.np, engine.model, engine.threshold = FakeNp, FakeModel(), 0.5
    hit = engine.feed(b'\0' * ww.CHUNK * 2, ww.RATE * 2)
    assert hit is not None and hit[2] is None
