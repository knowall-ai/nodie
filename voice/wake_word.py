"""Local "Hey Nodie" wake-word detector for the TV (CPU only, no network).

Nod.ie (lib/wake-word.js) pipes the audio Sofa streams on a `wake` request to this process on stdin:
16 kHz, mono, signed 16-bit little-endian. It writes one JSON object per line on stdout:

    {"type":"ready","engine":"vosk"}
    {"type":"wake","start":<sample>,"end":<sample>,"score":<0..1>}
    {"type":"near","reason":"low-confidence"|"no-match","start":<sample>,"end":<sample>,"score":<0..1>}

A `near` event (vosk only) is a miss, reported once at the end of an utterance that began like the wake phrase
but did not wake her: `low-confidence` when "hey noddy" (or another of her greetings and names) was recognised
below the threshold, `no-match` when a greeting was recognised but none of her names followed it ("hey nobody",
"hey" and an unknown word). `score` is the best confidence such a phrase reached. Speech without a greeting is
never reported. Like `wake`, it carries codes and numbers only.

`start` and `end` count samples from the first byte read, so the caller can cut the wake phrase and
what follows out of its own short in-memory buffer. The event is sent as soon as the phrase shows up in
a partial result, so "Hey Nodie, open YouTube" in one breath is reported while the command is still
being spoken; the caller takes the command from its buffer from `end` onwards. Nothing is written to disk, nothing is sent
anywhere, and no transcript is printed: only the event, its sample offsets and a score.

Engines:

* vosk (default): the Vosk recogniser (Apache-2.0) with the small US English model
  (vosk-model-small-en-us-0.15, Apache-2.0), restricted to a tiny grammar: the wake phrases, a few
  soundalike decoys and "[unk]". "Nod.ie" is not in the model's vocabulary, so it is spelt the way
  it sounds ("noddy"). No training is needed.
* openwakeword: openWakeWord (Apache-2.0 code) with a model file you trained yourself for
  "hey nodie" (see docs/WAKE-WORD.adoc). Its stock models are CC BY-NC-SA 4.0 and are not used.
"""
import argparse
import json
import sys

RATE = 16000
CHUNK = 1600  # samples per read (100 ms)

# Spoken forms of the wake phrase that the Vosk vocabulary can represent. "Noddy" is how "Nod.ie"
# sounds; "node e" is how speech-to-text often splits it.
GREETINGS = ('hey', 'hi', 'okay')
NAMES = ('noddy', 'node e')
# Decoys: real phrases that sound close. Giving them a path through the grammar keeps the decoder from
# forcing them onto the wake phrase. "Naughty" is never her name (modules/name-variants.js).
DECOYS = ('hey naughty', 'hey nobody', 'hey body', 'hey buddy', 'hey daddy', 'hey nadia', 'hey everybody', 'hey nodding', 'nobody', 'naughty', 'not easy', 'knotty', 'noddy', 'node', 'nodding', 'nodded', 'nod')
# In many American accents "Nod.ie" and "naughty" sound the same. --us-accent also accepts "hey naughty";
# it is off by default because "naughty" is an ordinary word (it is never her name for commands).
US_NAMES = ('naughty',)
# A spoken name lasts well under this. With a tiny grammar the decoder has no good path for the words that
# follow ("open YouTube"), so it can stretch the name over them; the reported end is capped so the command
# is never counted as part of the wake phrase (the caller would then hear only the silence after it).
NAME_MAX_S = 0.8


def emit(message):
    sys.stdout.write(json.dumps(message, separators=(',', ':')) + '\n')
    sys.stdout.flush()


def wake_span(words, min_conf, names=NAMES):
    """Find a wake phrase in Vosk's word list ([{word, start, end, conf}], seconds). Returns (start, end, score) or None."""
    tokens = [w.get('word', '') for w in words]
    for i in range(len(tokens) - 1):
        if tokens[i] not in GREETINGS:
            continue
        for name in names:
            parts = name.split(' ')
            if tokens[i + 1:i + 1 + len(parts)] == parts:
                span = words[i:i + 1 + len(parts)]
                score = min(float(w.get('conf', 1.0)) for w in span)
                if score >= min_conf:
                    end = min(span[-1]['end'], span[-1]['start'] + NAME_MAX_S)
                    return span[0]['start'], end, score
    return None


def near_span(words, names=NAMES):
    """The closest a greeting came to the wake phrase in Vosk's word list: (reason, start, end, score) or None.

    reason 'low-confidence': a greeting and one of her names, whatever their confidence (the caller knows it was
    below the threshold); 'no-match': a greeting followed by anything else, or nothing. score: the lowest word
    confidence in the greeting and the word after it (the same measure as a wake's score)."""
    tokens = [w.get('word', '') for w in words]
    best = None
    for i, token in enumerate(tokens):
        if token not in GREETINGS:
            continue
        found = None
        for name in names:
            parts = name.split(' ')
            if tokens[i + 1:i + 1 + len(parts)] == parts:
                found = ('low-confidence', words[i:i + 1 + len(parts)])
                break
        if found is None:
            found = ('no-match', words[i:i + 2])
        reason, span = found
        score = min(float(w.get('conf', 1.0)) for w in span)
        candidate = (reason, span[0]['start'], min(span[-1]['end'], span[-1]['start'] + NAME_MAX_S), score)
        # A recognised name beats a mere greeting; then the higher score.
        if best is None or (candidate[0] == 'low-confidence', candidate[3]) > (best[0] == 'low-confidence', best[3]):
            best = candidate
    return best


class VoskEngine:
    name = 'vosk'

    def __init__(self, model_dir, min_conf, names=NAMES, recognizer=None):
        """recognizer(grammar): a fresh Vosk-like recogniser (tests); by default Vosk's KaldiRecognizer."""
        self.names = names
        phrases = [f'{g} {n}' for g in GREETINGS for n in names]
        self.grammar = json.dumps(phrases + [d for d in DECOYS if d not in phrases] + ['[unk]'])
        if recognizer is None:
            from vosk import Model, KaldiRecognizer, SetLogLevel
            SetLogLevel(-1)
            self.model = Model(model_dir)
            recognizer = lambda grammar: KaldiRecognizer(self.model, RATE, grammar)  # noqa: E731
        self.make = lambda: recognizer(self.grammar)
        self.min_conf = min_conf
        self.near = None  # a finished utterance's miss, for run() to report: (reason, start, end, score) in samples
        self.reset(0)

    def reset(self, offset):
        self.rec = self.make()
        self.rec.SetWords(True)
        self.rec.SetPartialWords(True)
        self.offset = offset  # sample offset of this recogniser's first sample
        self.closest = None   # this utterance's closest miss so far (near_span), in seconds

    def feed(self, pcm, position):
        """pcm: bytes; position: sample offset just after this chunk. Returns (start, end, score) in samples or None.

        Partial results count as soon as the phrase appears in them (same confidence threshold and decoys as a
        final result): waiting for the final would mean waiting for the end of the whole utterance and the
        endpoint silence after it."""
        final = self.rec.AcceptWaveform(pcm)
        result = json.loads(self.rec.Result() if final else self.rec.PartialResult())
        words = result.get('result') if final else result.get('partial_result')
        hit = wake_span(words or [], self.min_conf, self.names)
        if not hit:
            seen = near_span(words or [], self.names)
            if seen and (self.closest is None or (seen[0] == 'low-confidence', seen[3]) > (self.closest[0] == 'low-confidence', self.closest[3])):
                self.closest = seen
        if final and not hit:
            # Utterance over with no wake phrase: report how close it came (if it began like one), then start a fresh
            # recogniser so timings stay small.
            if self.closest:
                reason, start, end, score = self.closest
                self.near = (reason, self.offset + int(start * RATE), min(position, self.offset + int(end * RATE)), score)
            self.reset(position)
            return None
        if not hit:
            return None
        start, end, score = hit
        span = (self.offset + int(start * RATE), min(position, self.offset + int(end * RATE)), score)
        self.reset(position)
        return span


class OpenWakeWordEngine:
    """openWakeWord with a self-trained "hey nodie" model (.onnx or .tflite)."""
    name = 'openwakeword'
    PHRASE_SAMPLES = int(1.2 * RATE)

    def __init__(self, model_path, threshold):
        import numpy as np
        from openwakeword.model import Model
        self.np = np
        framework = 'tflite' if model_path.endswith('.tflite') else 'onnx'
        try:
            self.model = Model(wakeword_models=[model_path], inference_framework=framework)
        except TypeError:  # openWakeWord before 0.5
            self.model = Model(wakeword_model_paths=[model_path])
        self.threshold = threshold

    def feed(self, pcm, position):
        scores = self.model.predict(self.np.frombuffer(pcm, dtype=self.np.int16))
        score = max(scores.values()) if scores else 0.0
        if score < self.threshold:
            return None
        self.model.reset()
        return (max(0, position - self.PHRASE_SAMPLES), position, float(score))


def run(engine, stream, refractory_samples=RATE):
    """Read PCM until EOF, emitting wake events. A wake is not repeated within refractory_samples."""
    emit({'type': 'ready', 'engine': engine.name})
    position, last, rest = 0, -refractory_samples, b''
    while True:
        data = stream.read(CHUNK * 2)
        if not data:
            return
        data = rest + data
        usable = len(data) - len(data) % 2
        pcm, rest = data[:usable], data[usable:]
        position += len(pcm) // 2
        hit = engine.feed(pcm, position)
        near, engine.near = getattr(engine, 'near', None), None
        if near and not hit:
            emit({'type': 'near', 'reason': near[0], 'start': near[1], 'end': near[2], 'score': round(near[3], 3)})
        if hit and hit[0] - last >= refractory_samples:
            last = hit[1]
            emit({'type': 'wake', 'start': hit[0], 'end': hit[1], 'score': round(hit[2], 3)})


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--engine', choices=['vosk', 'openwakeword'], default='vosk')
    parser.add_argument('--model', required=True, help='Vosk model directory, or openWakeWord model file')
    parser.add_argument('--threshold', type=float, default=None, help='vosk: minimum word confidence (default 0.5); openwakeword: score (default 0.5)')
    parser.add_argument('--us-accent', action='store_true', help='vosk: also accept "hey naughty" (how many American accents say Nod.ie)')
    args = parser.parse_args(argv)
    try:
        if args.engine == 'vosk':
            engine = VoskEngine(args.model, 0.5 if args.threshold is None else args.threshold, NAMES + (US_NAMES if args.us_accent else ()))
        else:
            engine = OpenWakeWordEngine(args.model, 0.5 if args.threshold is None else args.threshold)
    except ImportError:
        emit({'type': 'error', 'code': 'engine-missing'})
        return 2
    except Exception:  # noqa: BLE001 - a bad model path or file; report a code only
        emit({'type': 'error', 'code': 'model-failed'})
        return 3
    try:
        run(engine, sys.stdin.buffer)
    except (BrokenPipeError, KeyboardInterrupt):
        pass
    return 0


if __name__ == '__main__':
    sys.exit(main())
