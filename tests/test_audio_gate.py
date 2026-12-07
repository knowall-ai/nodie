"""Audio gate: addressed turns while media plays, follow-up windows, monologue drop, hardened
interruption, turn merging, repeat guard, and the generated-handler wiring."""
import asyncio
import importlib.util
import json
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
import unittest.mock
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'unmute-service' / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


gate_module = load('audio_gate', 'audio_gate.py')
now_playing = load('now_playing_context', 'now_playing_context.py')
recognition = load('recognition_context', 'recognition_context.py')
AudioGate = gate_module.AudioGate


class Clock:
    def __init__(self):
        self.t = 100.0

    def __call__(self):
        return self.t


def report(state='playing', age=0, app='jellyfin'):
    at = datetime.now(timezone.utc) - timedelta(seconds=age)
    return json.dumps({'checkedAt': at.isoformat().replace('+00:00', 'Z'), 'source': 'sofa-launcher', 'screen': 'app',
                       'foreground': {'appId': app, 'name': app}, 'pip': None,
                       'media': [{'appId': app, 'player': app, 'state': state, 'title': 'Synthetic', 'artist': None,
                                  'album': None, 'season': None, 'episode': None, 'positionSec': 10, 'durationSec': 100}]})


def speak(gate, clock, text, start=0.0, spacing=0.3):
    """Feed an utterance word by word, as STT would, advancing both clocks."""
    words = text.split()
    for i, word in enumerate(words):
        gate.user_word(word, start + i * spacing)
        clock.t += spacing
    return text


def collect(agen):
    async def run():
        return [x async for x in agen]
    return asyncio.run(run())


def stream_of(*replies):
    calls = []

    def make(messages):
        calls.append(messages)
        text = replies[min(len(calls) - 1, len(replies) - 1)]

        async def gen():
            for i, word in enumerate(text.split()):
                yield word if i == 0 else ' ' + word
        return gen()
    return make, calls


class GateDecisionTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.gate = AudioGate(clock=self.clock)

    def end(self, text, media, **kw):
        speak(self.gate, self.clock, text, **kw)
        return self.gate.end_turn(text, media)

    def test_media_unaddressed_speech_is_dropped_with_text_free_metrics(self):
        accept, metrics = self.end("I don't think he's coming back tonight", media=True)
        self.assertFalse(accept)
        self.assertEqual(metrics['outcome'], 'gated')
        self.assertEqual(metrics['reason'], 'media-unaddressed')
        self.assertEqual(set(metrics), {'outcome', 'reason', 'interrupted', 'tool', 'latency_ms', 'words', 'duration_ms'})
        self.assertNotIn('coming', json.dumps(metrics))

    def test_media_addressed_speech_and_mis_transcribed_names_are_accepted(self):
        for text in ("Nodie what's the weather like", "Hey Noddy is it raining", "what time is it nod.ie",
                     "Nody turn it down", "no dee are you there", "okay Nodey"):
            accept, _ = self.end(text, media=True)
            self.assertTrue(accept, text)
            self.gate.assistant_finished('Done.')
            self.clock.t += 60

    def answered(self, reply, text='Nodie, what is the weather', media=True):
        self.assertTrue(self.end(text, media=media)[0])
        self.gate.assistant_finished(reply)

    def test_media_follow_up_window_after_she_spoke(self):
        self.answered('It will be sunny.')
        self.clock.t += 3
        self.assertEqual(self.end('and tomorrow', media=True)[0], True)
        self.gate.assistant_finished('Rain tomorrow.')
        self.clock.t += 6
        self.assertEqual(self.end('and the day after', media=True), (False, unittest.mock.ANY))

    def test_media_follow_up_window_is_longer_after_a_question(self):
        self.answered('Shall I put the heating on?')
        self.clock.t += 8
        accept, _ = self.end('yes please', media=True)
        self.assertTrue(accept)
        self.assertEqual(self.gate.pending['reason'], 'follow-up')

    def test_media_long_follow_up_is_treated_as_tv(self):
        self.answered('Okay.')
        self.clock.t += 1
        accept, metrics = self.end(' '.join(['word'] * 50), media=True, spacing=0.3)
        self.assertFalse(accept)
        self.assertEqual(metrics['reason'], 'media-unaddressed')

    def test_reply_to_a_follow_up_does_not_reopen_the_window(self):
        self.answered('It will be sunny.')
        self.clock.t += 2
        self.assertTrue(self.end('and tomorrow', media=True)[0])
        self.gate.assistant_finished('Rain tomorrow.')
        self.clock.t += 2
        self.assertEqual(self.end('and the day after', media=True)[1]['reason'], 'media-unaddressed')

    def test_reply_to_an_open_turn_does_not_open_the_window(self):
        self.answered('Paris.', text='what is the capital of France', media=False)
        self.clock.t += 2
        self.assertFalse(self.end('and Spain', media=True)[0])

    def test_clarification_opens_no_window_and_is_asked_once_until_addressed(self):
        self.answered('Was that for me?', text='Nodie hmm')
        self.assertFalse(self.gate.assistant_asked)
        self.assertFalse(self.gate.clarify_allowed())
        self.clock.t += 2
        self.assertFalse(self.end('yes it was', media=True)[0])
        self.answered('Sure.', text='Nodie, is it raining')
        self.assertTrue(self.gate.clarify_allowed())

    def test_addressed_and_push_to_talk_turns_may_not_be_silenced(self):
        self.end('Nodie what is that', media=True)
        self.assertTrue(self.gate.addressed_turn())
        self.assertFalse(self.gate.silence_allowed())
        self.gate.assistant_finished('A film.')
        self.gate.push_to_talk()
        self.end('what is that', media=True)
        self.assertFalse(self.gate.silence_allowed())
        self.gate.assistant_finished('A film.')
        self.end('what is that', media=False)
        self.assertTrue(self.gate.silence_allowed())

    def test_weak_name_variants_count_only_at_the_start_or_as_a_vocative(self):
        for text in ('Notey, what time is it', 'hey noty', 'Naughty?', 'what is the time, nerdy?', 'Node E, lights off',
                     'No D, help', 'Knowdy what is that', 'nodia', 'okay notie, stop'):
            self.assertTrue(gate_module.addressed(text), text)
        for text in ('nobody knows', 'you are so naughty', 'naughty dog', 'that is a nerdy joke', 'no, don\'t',
                     'the node exporter', 'no doubt about it', 'he is not even here'):
            self.assertFalse(gate_module.addressed(text), text)

    # Un-named requests seen in real use and in the toolbench: none may be dropped.
    AIMED = ('what time is it', 'is it going to rain?', 'can you help me', 'turn the lights off', 'please play some music',
             "what's on tonight", 'tell me a joke', 'thank you', 'I need the weather', 'Lights on', 'Lights off', 'Volume up',
             'Good morning', 'Good night', 'Timer for ten minutes', "Let's play a game", 'Sing a song', 'Which one is bigger',
             'Whose turn is it', 'Pardon', 'Again', 'Repeat that', 'Cancel that', 'Never mind', 'My name is Ben',
             'I want to watch something funny tonight with the family', 'Can we put the heating up a bit this evening',
             'could I have the forecast for the weekend at home please')

    def test_idle_drops_only_longer_unnamed_statements(self):
        for text in ("he said he'd be back by six tonight", 'so anyway we went to the shop and it was shut',
                     'the dog needs a walk later after dinner', ' '.join(['you'] * 25)):
            gate = AudioGate(clock=self.clock)
            speak(gate, self.clock, text)
            accept, metrics = gate.end_turn(text, media=False)
            self.assertFalse(accept, text)
            self.assertEqual((metrics['outcome'], metrics['reason']), ('gated', 'unaddressed-idle'))
        for text in self.AIMED + ('Dinner is ready', 'Oh dear', 'Weather tomorrow', 'Yes', 'No'):
            gate = AudioGate(clock=self.clock)
            speak(gate, self.clock, text)
            self.assertEqual(gate.end_turn(text, media=False)[0], True, text)
            self.assertEqual(gate.pending['reason'], 'open')

    def test_idle_window_is_15_s_after_a_reply_to_speech_that_was_for_her_and_not_renewed_otherwise(self):
        self.answered('Shall I check the weather?', text='Nodie hello', media=False)
        self.clock.t += 12
        self.assertTrue(self.end('right that sounds lovely for the weekend with the kids', media=False)[0])
        self.gate.assistant_finished('Sunny all weekend.')  # a reply to a not-aimed turn
        self.clock.t += 2
        self.assertEqual(self.end('and then he told her that he was leaving town', media=False)[1]['reason'], 'unaddressed-idle')

    def test_a_short_yes_or_no_after_her_clarification_is_heard(self):
        self.answered('Was that for me?', text='what about the other one', media=False)
        self.clock.t += 8
        self.assertTrue(self.end('yes it was the one I meant the other day', media=False)[0])
        self.answered('Was that for me?', text='what about the other one', media=False)
        self.clock.t += 2
        self.assertEqual(self.end('anyway we went to the shop and it was shut', media=False)[1]['reason'], 'unaddressed-idle')

    def test_aimed_detection_matches_lib_audio_gate(self):
        # The same phrases are asserted in tests/unit/audio-gate.test.js.
        for text in self.AIMED:
            self.assertTrue(gate_module.looks_aimed(text) or len(gate_module.words_of(text)) <= gate_module.IDLE_SHORT_WORDS, text)

    def test_media_follow_up_must_be_short_or_a_question(self):
        self.answered('It will be sunny.')
        self.clock.t += 1
        accept, metrics = self.end('and then we went down to the river and sat there for an hour or two', media=True, spacing=0.2)
        self.assertEqual((accept, metrics['reason']), (False, 'media-unaddressed'))
        self.answered('It will be sunny.')
        self.clock.t += 1
        self.assertTrue(self.end('and what about the weekend if we go to the coast with the kids?', media=True, spacing=0.2)[0])

    def test_node_e_at_the_start_counts_without_a_pause(self):
        self.assertTrue(gate_module.addressed('Node E what is this'))
        self.assertFalse(gate_module.addressed('the node exporter is down'))

    def test_clarification_variants(self):
        for text in ('Was that for me?', 'Was that meant for me?', 'Were you talking to me?', 'Sorry, was that for me?',
                     'Did you mean me?', 'Are you asking me?'):
            self.assertTrue(gate_module.is_clarification(text), text)
        for text in ('Sunny, 12 degrees.', 'That one is for me to decide, but here is a long answer about it all.',
                     'Play that one for me too please', 'Okay, I will do that for me.'):
            self.assertFalse(gate_module.is_clarification(text), text)

    def test_nothing_playing_keeps_current_behaviour(self):
        accept, _ = self.end('what is the capital of France', media=False)
        self.assertTrue(accept)
        self.assertEqual(self.gate.pending['reason'], 'open')

    def test_nothing_playing_drops_long_dense_unaddressed_monologue(self):
        accept, metrics = self.end(' '.join(['blah'] * 100), media=False, spacing=0.3)
        self.assertFalse(accept)
        self.assertEqual(metrics['reason'], 'monologue')
        self.assertGreaterEqual(metrics['duration_ms'], 25000)

    def test_long_turn_with_conversational_pauses_or_her_name_is_kept(self):
        self.assertTrue(self.end(' '.join(['pause'] * 20), media=False, spacing=1.5)[0])
        self.gate.assistant_finished('Sure.')
        self.assertTrue(self.end('Nodie ' + ' '.join(['story'] * 100), media=False, spacing=0.3)[0])

    def test_push_to_talk_opens_one_turn_even_while_media_plays(self):
        self.gate.push_to_talk()
        accept, _ = self.end('what is this show', media=True)
        self.assertTrue(accept)
        self.assertEqual(self.gate.pending['reason'], 'push-to-talk')
        self.gate.assistant_finished('It is a film.')
        self.clock.t += 30
        self.assertFalse(self.end('what is this show', media=True)[0])

    def test_push_to_talk_expires(self):
        self.gate.push_to_talk()
        self.clock.t += gate_module.PUSH_TO_TALK_SEC + 1
        self.assertFalse(self.end('what is this', media=True)[0])


class AttentionTests(unittest.TestCase):
    """On screen in a conversation (lib/attention.js via session.update nodie_attention): no name needed."""
    def setUp(self):
        self.clock = Clock()
        self.gate = AudioGate(clock=self.clock)

    def end(self, text, media=False, **kw):
        speak(self.gate, self.clock, text, **kw)
        return self.gate.end_turn(text, media)

    def test_on_screen_un_named_speech_is_addressed_and_protected(self):
        self.gate.set_attention('on-screen')
        accept, _ = self.end('so then he told her everything about the trip')
        self.assertTrue(accept)
        self.assertEqual(self.gate.pending['reason'], 'on-screen')
        self.assertFalse(self.gate.silence_allowed())
        self.assertEqual(self.gate.address_kind(), 'on-screen')
        messages = gate_module.turn_context([{'role': 'system', 'content': 'P'}], False, 'on-screen')
        self.assertIn('do not ask whether it was meant for you', messages[0]['content'])

    def test_away_or_corner_needs_her_name(self):
        for value in ('off', 'nonsense'):
            self.gate.set_attention(value)
            accept, metrics = self.end('so then he told her everything about the trip')
            self.assertFalse(accept, value)
            self.assertEqual(metrics['reason'], 'unaddressed-idle')

    def test_on_screen_with_media_playing_is_not_addressed(self):
        self.gate.set_attention('on-screen')
        self.assertEqual(self.end('he never came back', media=True)[1]['reason'], 'media-unaddressed')

    def test_window_follow_up_lasts_twenty_seconds(self):
        self.gate.set_attention('window')
        self.assertFalse(self.end('so then he told her everything about the trip')[0], 'no reply yet')
        self.assertTrue(self.end('Nodie, what is the capital of France')[0])
        self.gate.assistant_finished('Paris.')
        self.gate.reply_played()
        self.clock.t += 5
        self.assertTrue(self.end('and what about the capital city of Spain then')[0])
        self.assertEqual(self.gate.pending['reason'], 'on-screen')
        self.gate.assistant_finished('Madrid.')
        self.gate.reply_played()
        self.clock.t += gate_module.ON_SCREEN_FOLLOW_UP_SEC + 1
        self.assertEqual(self.end('so then he told her everything about the trip')[1]['reason'], 'unaddressed-idle')

    def test_on_screen_never_clarifies(self):
        self.gate.set_attention('on-screen')
        self.end('what about that one')
        self.assertFalse(self.gate.may_clarify())
        make, calls = stream_of('Was that for me?', 'The blue one.')
        out = collect(gate_module.guard_reply(make, [{'role': 'system', 'content': 'P'}], '',
                                              allow_silence=self.gate.silence_allowed(), allow_clarify=self.gate.may_clarify()))
        self.assertEqual(''.join(out), 'The blue one.')
        self.assertIn('do not ask whether it was for you', calls[1][0]['content'])

    def test_follow_up_window_never_clarifies(self):
        self.gate.set_attention('window')
        self.end('Nodie, what is the capital of France')
        self.gate.assistant_finished('Paris.')
        self.gate.reply_played()
        self.clock.t += 3
        self.end('and that one')
        self.assertFalse(self.gate.may_clarify())

    def test_off_screen_clarifies_only_when_aimed_and_once_in_a_few_minutes(self):
        self.end('what about that one')
        self.assertTrue(self.gate.may_clarify())
        self.gate.assistant_finished('Was that for me?')
        self.clock.t += 30
        self.end('what about this one')
        self.assertFalse(self.gate.may_clarify(), 'not twice within the cooldown')
        self.gate.silenced()
        self.clock.t += gate_module.CLARIFY_COOLDOWN_SEC
        self.end('hmm right')
        self.assertFalse(self.gate.may_clarify(), 'not clearly aimed at her')
        self.gate.silenced()
        self.clock.t += 20
        self.end('can you show the other one')
        self.assertTrue(self.gate.may_clarify())

    def test_real_transcripts_soundalikes_and_for_you(self):
        for text in ('Hey Navy, remember that the bins go out on Tuesday', 'Nogi, turn the lights on in the lounge',
                     'Hey Nogi, how many films do we have?', 'Nody, what time is it', 'Nadie, open YouTube'):
            self.assertTrue(gate_module.addressed(text), text)
        for text in ('the navy sailed at dawn', 'Navy is my favourite colour', 'Naughty boy', 'my friend Nadia is coming round'):
            self.assertFalse(gate_module.addressed(text), text)
        # "That was not for me" is never spoken: it is silence.
        make, _ = stream_of('That was not for me.')
        silent = []
        self.assertEqual(collect(gate_module.guard_reply(make, [], '', on_silent=lambda: silent.append(1))), [])
        self.assertEqual(silent, [1])
        # A legitimate answer that starts like one is spoken in full, never regenerated.
        for answer in ("That wasn't for me to decide, but rain is likely.", "It wasn't for me to say, honestly."):
            make, calls = stream_of(answer)
            self.assertEqual(''.join(collect(gate_module.guard_reply(make, [], '', allow_silence=False))), answer)
            self.assertEqual(len(calls), 1, answer)
        for bare in ("That wasn't for me.", 'That was not for me', 'Sorry, that was not meant for me.'):
            self.assertTrue(gate_module.is_refusal(bare), bare)
            make, calls = stream_of(bare, 'The blue one.')
            self.assertEqual(''.join(collect(gate_module.guard_reply(make, [], '', allow_silence=False))), 'The blue one.')
        self.assertFalse(gate_module.is_refusal("That wasn't for me to decide"))
        make, _ = stream_of('It is sunny today.')
        self.assertEqual(''.join(collect(gate_module.guard_reply(make, [], ''))), 'It is sunny today.')
        # A turn she kept silent on, then "It is for you. Can you ...": addressed.
        self.end('the lights in the lounge')
        self.gate.silenced()
        self.clock.t += 2
        self.assertTrue(self.end('It is for you. Can you turn the lights on in the lounge?')[0])
        self.assertEqual(self.gate.pending['reason'], 'confirmed')
        self.assertFalse(self.gate.silence_allowed())
        self.assertFalse(self.gate.may_clarify(), 'she does not ask again')
        self.assertEqual(self.gate.address_kind(), 'confirmed')

    def test_follow_up_is_judged_at_speech_onset(self):
        self.gate.set_attention('window')
        self.end('Nodie, what is the capital of France')
        self.gate.assistant_finished('Paris.')
        self.gate.reply_played()
        self.clock.t += 15
        # Starts 15 s after her reply and lasts about 6 s: still addressed (the turn's start counts).
        self.assertTrue(self.end(' '.join(['and what about the capital city of Spain then'] * 2), spacing=0.3)[0])
        self.assertEqual(self.gate.pending['reason'], 'on-screen')

    def test_silenced_request_is_held_only_for_the_confirmation_window(self):
        self.end('turn the lights on in the lounge')
        self.gate.silenced()
        self.gate.remember_silenced('turn the lights on in the lounge')
        self.clock.t += 2
        self.end('It is for you')
        self.assertEqual(self.gate.pending['reason'], 'confirmed')
        self.assertEqual(self.gate.confirmed_text, 'turn the lights on in the lounge')
        self.gate.assistant_finished('Done.')
        # Too late, or any other turn first: the request is gone.
        self.end('turn the lights on in the lounge')
        self.gate.silenced()
        self.gate.remember_silenced('turn the lights on in the lounge')
        self.clock.t += gate_module.CLARIFY_ANSWER_SEC + 5
        self.end('it is for you')
        self.assertIsNone(self.gate.confirmed_text)
        self.assertIsNone(self.gate.silenced_text)

    def test_follow_up_starts_when_playback_drains_not_when_tts_finishes(self):
        self.gate.set_attention('window')
        self.end('Nodie, tell me about the history of the castle')
        self.gate.assistant_finished('A long answer.')
        # TTS finished, but her page is still playing 25 s of audio: no window yet, and none from then.
        self.clock.t += 25
        self.gate.reply_played()
        self.clock.t += 15
        self.assertTrue(self.end('and who built the tower then')[0], '15 s after it was heard')
        self.assertEqual(self.gate.pending['reason'], 'on-screen')
        # A turn with no relayed playback (a silent outcome, an older page) opens nothing.
        self.gate.assistant_finished('Done.')
        self.clock.t += 50
        self.assertEqual(self.end('so then he told her everything about the trip')[1]['reason'], 'unaddressed-idle')
        # A report while someone is speaking over her is stale: nothing changes.
        done = self.gate.assistant_done_at
        self.gate.user_word('and', 0.0)
        self.gate.reply_played()
        self.assertEqual(self.gate.assistant_done_at, done)

    def test_confirmation_window_after_was_that_for_me_starts_when_it_was_heard(self):
        self.end('what about that one')
        self.gate.assistant_finished('Was that for me?')
        self.clock.t += 6
        self.gate.reply_played()  # her page played it late (buffered audio)
        self.clock.t += gate_module.CLARIFY_ANSWER_SEC - 1
        self.end('yes it was')
        self.assertEqual(self.gate.pending['reason'], 'confirmed')

    def test_forget_closes_the_answer_window_after_was_that_for_me(self):
        for forget in (lambda g: g.forget(), lambda g: (g.set_attention('window'), g.set_attention('off'))):
            gate = AudioGate(clock=self.clock)
            speak(gate, self.clock, 'what about that one')
            gate.end_turn('what about that one', False)
            gate.assistant_finished('Was that for me?')
            forget(gate)
            self.assertTrue(gate.clarified, 'the ask cooldown is kept')
            self.clock.t += 2
            speak(gate, self.clock, 'Yes')
            gate.end_turn('Yes', False)
            self.assertNotEqual((gate.pending or {}).get('reason'), 'confirmed')

    def test_silenced_words_and_windows_are_forgotten(self):
        for forget in (lambda g: g.forget(), lambda g: g.set_attention('off')):
            gate = AudioGate(clock=self.clock)
            gate.set_attention('window')
            speak(gate, self.clock, 'Nodie, what time is it')
            gate.end_turn('Nodie, what time is it', False)
            gate.assistant_finished('Ten.')
            gate.reply_played()
            speak(gate, self.clock, 'turn the lights on in the lounge')
            gate.end_turn('turn the lights on in the lounge', False)
            gate.silenced()
            gate.remember_silenced('turn the lights on in the lounge')
            forget(gate)
            self.assertIsNone(gate.silenced_text)
            self.assertIsNone(gate.silenced_at)
            self.assertIsNone(gate.attention_replied_at)
            gate.set_attention('window')
            self.clock.t += 2
            speak(gate, self.clock, 'It is for you')
            gate.end_turn('It is for you', False)
            self.assertNotEqual((gate.pending or {}).get('reason'), 'confirmed')
            self.assertIsNone(gate.confirmed_text)

    def test_confirmation_is_a_whole_short_phrase(self):
        # The same table as tests/unit/attention.test.js CONFIRM_CASES.
        for text, expected in [["Yes", True], ["yeah.", True], ["Yep!", True], ["Yes it was", True], ["It was", True], ["It is for you", True], ["it's for you", True], ["That was for you", True], ["I was talking to you", True], ["Yes, Nodie", True], ["Nodie, it is for you", True], ["Hey Nodie, yes it was", True], ["Yes please", True], ["It’s for you.", True], ["It's raining outside", False], ["I bought a gift for you", False], ["No, it wasn't for you", False], ["It's not for you", False], ["it is not for you", False], ["No", False], ["Never mind", False], ["Yes, it's for you. Don't make them too bright.", True], ["It is for you. Can you turn the lights on in the lounge?", True], ["Yes, what is my wallet balance?", False], ["yes it was the one I meant the other day", False], ["Nodie, turn the lights on", False], ["what time is it", False], ["Nodie, it wasn't for you", False], ["", False]]:
            self.assertEqual(gate_module.confirms_for_you(text), expected, text)
        for text in ("It's raining outside", 'I bought a gift for you'):
            gate = AudioGate(clock=self.clock)
            speak(gate, self.clock, 'turn the lights on in the lounge')
            gate.end_turn('turn the lights on in the lounge', False)
            gate.silenced()
            gate.remember_silenced('turn the lights on in the lounge')
            self.clock.t += 2
            speak(gate, self.clock, text)
            gate.end_turn(text, False)
            self.assertNotEqual((gate.pending or {}).get('reason'), 'confirmed', text)
            self.assertIsNone(gate.confirmed_text, text)

    def test_negated_confirmation_is_not_one(self):
        for text in ("No, it wasn't for you", "It's not for you", 'it is not for you', 'No', 'Never mind', "It isn't for you"):
            self.assertFalse(gate_module.confirms_for_you(text), text)
            gate = AudioGate(clock=self.clock)
            speak(gate, self.clock, 'turn the lights on in the lounge')
            gate.end_turn('turn the lights on in the lounge', False)
            gate.silenced()
            self.clock.t += 2
            speak(gate, self.clock, text)
            gate.end_turn(text, False)
            self.assertNotEqual((gate.pending or {}).get('reason'), 'confirmed', text)
        for text in ('It is for you', 'Yes', "Yes, it's for you"):
            self.assertTrue(gate_module.confirms_for_you(text), text)

    def test_session_flag_wiring_tolerates_older_clients(self):
        self.gate.set_attention('on-screen')
        self.gate.set_attention(None)
        self.assertEqual(self.gate.attention, 'off')


class InterruptionTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.gate = AudioGate(clock=self.clock)

    def feed(self, text, media, start=0.0):
        decision = None
        for i, word in enumerate(text.split()):
            decision = self.gate.hold(word, start + i * 0.3, media)
            if decision != 'hold':
                return decision
        return decision

    def test_one_word_or_backchannel_never_interrupts(self):
        for text in ('okay', 'yeah', 'um yeah', 'mm hmm right', 'oh wow'):
            self.gate.release()
            self.assertEqual(self.feed(text, media=False), 'hold', text)

    def test_two_meaningful_words_stop_word_or_name_interrupts_without_media(self):
        for text in ('what about tomorrow', 'actually Paris', 'wait', 'no stop', 'Nodie'):
            self.gate.release()
            self.assertEqual(self.feed(text, media=False), 'interrupt', text)

    def test_while_media_plays_only_her_name_interrupts(self):
        for text in ('what about tomorrow', 'stop right there', 'wait for me John'):
            self.gate.release()
            self.assertEqual(self.feed(text, media=True), 'hold', text)
        self.gate.release()
        self.assertEqual(self.feed('Nodie stop', media=True), 'interrupt')

    def test_stop_words_and_repeated_no_interrupt_without_media(self):
        for text in ('no no', 'No!', 'quiet', 'enough', 'cancel', 'pause', 'shush', 'be quiet', 'stop'):
            gate = AudioGate(clock=self.clock)
            self.assertEqual(gate.hold(text, 0.0, media=False), 'interrupt', text)
        for text in ('no', 'okay', 'nope'):
            self.assertEqual(AudioGate(clock=self.clock).hold(text, 0.0, media=False), 'hold', text)
        self.assertEqual(AudioGate(clock=self.clock).hold('quiet', 0.0, media=True), 'hold')

    def test_while_a_tool_runs_only_her_name_interrupts_and_nothing_merges(self):
        gate = AudioGate(clock=self.clock)
        speak(gate, self.clock, 'Nodie what is the weather')
        gate.end_turn('Nodie what is the weather', media=False)
        self.assertEqual(gate.hold('what about', 9.0, media=False, tool=True), 'hold')
        self.assertEqual(gate.hold('tomorrow then', 9.3, media=False, tool=True), 'hold')
        self.assertEqual(gate.hold('Nodie', 9.6, media=False, tool=True), 'interrupt')

    def test_sparse_words_do_not_accumulate_into_an_interruption(self):
        self.assertEqual(self.gate.hold('kitchen', 0.0, False), 'hold')
        self.assertEqual(self.gate.hold('garden', 5.0, False), 'hold')
        self.assertEqual([t for t, _ in self.gate.release()], ['garden'])

    def test_released_words_keep_order_and_clear(self):
        self.feed('hang on a second', media=False)
        self.assertEqual([t for t, _ in self.gate.release()], ['hang', 'on'])
        self.assertEqual(self.gate.release(), [])

    def test_voice_activity_alone_does_not_interrupt(self):
        self.assertFalse(self.gate.allow_vad_interrupt())

    def test_words_held_over_a_reply_that_ends_are_dropped(self):
        self.gate.hold('what', 10.0, False)
        self.gate.assistant_finished('Done.')
        self.assertEqual(self.gate.held, [])
        self.assertFalse(hasattr(self.gate, 'recent_held'))


class MergeAndMetricsTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.gate = AudioGate(clock=self.clock)

    def test_fragment_just_after_an_accepted_turn_merges_and_is_accepted_again(self):
        speak(self.gate, self.clock, "what's the weather like", start=1.0)
        self.assertTrue(self.gate.end_turn("what's the weather like", False)[0])
        self.clock.t += 1.5
        self.assertEqual(self.gate.hold('Tomorrow?', 4.0, False), 'merge')
        metrics = self.gate.merged()
        self.assertEqual((metrics['outcome'], metrics['reason']), ('merged', 'merged'))
        self.assertEqual([t for t, _ in self.gate.release()], ['Tomorrow?'])
        self.gate.user_word('Tomorrow?', 4.0)
        accept, _ = self.gate.end_turn("what's the weather like Tomorrow?", True)
        self.assertTrue(accept)
        self.assertEqual(self.gate.pending['reason'], 'merged')

    def merged_turn(self, base, fragment, media):
        gate = AudioGate(clock=self.clock)
        speak(gate, self.clock, base)
        gate.end_turn(base, media=media)
        self.assertEqual(gate.hold(fragment.split()[0], 9.0, media=media), 'merge')
        gate.merged(base)
        speak(gate, self.clock, fragment, start=9.0)
        return gate, gate.end_turn(base + ' ' + fragment, media=media)

    def test_only_one_merge_per_turn(self):
        gate, (accept, _) = self.merged_turn('whats the weather like', 'tomorrow?', media=False)
        self.assertTrue(accept)
        self.assertEqual(gate.pending['reason'], 'merged')
        self.assertNotEqual(gate.hold('and', 12.0, media=False), 'merge')

    def test_long_fragment_while_media_plays_is_discarded_and_the_original_answered(self):
        base = 'Nodie whats the weather like'
        gate, (accept, _) = self.merged_turn(base, 'no I told you we are not going there again', media=True)
        self.assertTrue(accept)
        self.assertEqual(gate.answer_text, base)
        self.assertEqual(gate.pending['words'], 5)
        self.assertFalse(gate.silence_allowed(), 'the original turn used her name')
        gate, (accept, _) = self.merged_turn(base, 'tomorrow in London?', media=True)
        self.assertTrue(accept)
        self.assertIsNone(gate.answer_text)

    def test_name_in_a_merge_fragment_counts_as_addressed(self):
        gate, (accept, _) = self.merged_turn("what's the weather like", 'Nodie tomorrow', media=False)
        self.assertTrue(accept)
        self.assertEqual(gate.pending['reason'], 'addressed')
        self.assertFalse(gate.silence_allowed())
        gate, (accept, _) = self.merged_turn("Nodie what's the weather like", 'Nodie I mean tomorrow in London please', media=True)
        self.assertIsNone(gate.answer_text, 'a named fragment is never discarded as TV')

    def test_discarded_fragment_reports_what_to_keep_and_forget(self):
        base = 'Nodie whats the weather like'
        gate, (accept, _) = self.merged_turn(base, 'no I told you we are not going there again', media=True)
        self.assertEqual(gate.answer_keep, 5)
        self.assertEqual(len(gate.dropped), 10)
        self.assertEqual(gate.dropped_starts()[:5], gate.dropped_starts())

    def test_merged_and_interruption_turns_get_the_length_checks(self):
        long = ' '.join(['word'] * 60)
        gate = AudioGate(clock=self.clock)
        speak(gate, self.clock, 'what is the time')
        gate.end_turn('what is the time', media=False)
        gate.hold('and', 9.0, media=False)
        gate.merged('what is the time')
        speak(gate, self.clock, long, start=9.0, spacing=0.5)
        self.assertEqual(gate.end_turn(long, media=False)[1]['reason'], 'monologue')
        gate = AudioGate(clock=self.clock)
        gate.interrupted()
        speak(gate, self.clock, long, spacing=0.3)
        self.assertEqual(gate.end_turn(long, media=True)[1]['reason'], 'media-unaddressed')

    def test_fragment_after_the_merge_window_is_an_ordinary_held_word(self):
        speak(self.gate, self.clock, 'tell me a joke')
        self.gate.end_turn('tell me a joke', False)
        self.clock.t += gate_module.MERGE_WINDOW_SEC + 0.5
        self.assertEqual(self.gate.hold('ha', 9.0, False), 'hold')

    def test_reply_metrics_latency_tool_and_completion(self):
        speak(self.gate, self.clock, "what's the weather")
        self.gate.end_turn("what's the weather", False)
        self.gate.reply_started()
        self.clock.t += 0.8
        self.gate.reply_audio_started()
        self.gate.tool_called()
        self.assertIsNone(self.gate.assistant_finished('Let me check.'), 'a tool reply is still due')
        self.gate.reply_started()
        metrics = self.gate.assistant_finished('Sunny, 12 degrees.')
        self.assertEqual(metrics['latency_ms'], 800)
        self.assertTrue(metrics['tool'])
        self.assertFalse(metrics['interrupted'])
        self.assertEqual(metrics['words'], 3)
        self.assertNotIn('ended', metrics)

    def test_fast_tool_reply_replaces_the_first_reply_and_still_finalises(self):
        speak(self.gate, self.clock, 'Nodie weather')
        self.gate.end_turn('Nodie weather', False)
        self.gate.reply_started()
        self.gate.tool_called()
        self.gate.reply_started()  # the tool reply starts; the first reply's speech loop is cancelled
        metrics = self.gate.assistant_finished('Sunny.')
        self.assertEqual((metrics['reason'], metrics['tool']), ('addressed', True))

    def test_failed_tool_with_no_tool_reply_finalises_whichever_ends_last(self):
        for speech_first in (True, False):
            gate = AudioGate(clock=self.clock)
            speak(gate, self.clock, 'Nodie weather')
            gate.end_turn('Nodie weather', False)
            gate.reply_started()
            gate.tool_called()
            if speech_first:
                self.assertIsNone(gate.assistant_finished('Let me check.'))
                metrics = gate.tools_finished(reply_follows=False)
            else:
                self.assertIsNone(gate.tools_finished(reply_follows=False))
                metrics = gate.assistant_finished('Let me check.')
            self.assertEqual(metrics['tool'], True, speech_first)
            self.assertIsNone(gate.pending)

    def test_interrupted_reply_metrics_and_reason(self):
        speak(self.gate, self.clock, 'tell me about volcanoes')
        self.gate.end_turn('tell me about volcanoes', False)
        metrics = self.gate.interrupted()
        self.assertTrue(metrics['interrupted'])
        speak(self.gate, self.clock, 'actually tell me about lakes')
        self.assertTrue(self.gate.end_turn('actually tell me about lakes', True)[0])
        self.assertEqual(self.gate.pending['reason'], 'interruption')


class MediaStateTests(unittest.TestCase):
    def playing(self, relayed):
        return gate_module.media_playing(relayed, summary=now_playing._relayed_summary)

    def test_only_fresh_playing_media_other_than_nodie_counts(self):
        self.assertTrue(self.playing(report()))
        self.assertFalse(self.playing(report(state='paused')))
        self.assertFalse(self.playing(report(age=300)))
        self.assertFalse(self.playing(report(app='nodie')))
        self.assertFalse(self.playing(None))
        self.assertFalse(self.playing('{not json'))
        self.assertFalse(self.playing(json.dumps({'state': 'unavailable'})))


class RepeatGuardTests(unittest.TestCase):
    PREVIOUS = "I don't have access to private conversations, sorry about that."

    def test_identical_reply_is_regenerated_once_with_a_nudge(self):
        make, calls = stream_of(self.PREVIOUS, 'The film is a comedy.')
        out = collect(gate_module.guard_reply(make, [{'role': 'system', 'content': 'P'}], self.PREVIOUS))
        self.assertEqual(''.join(out), 'The film is a comedy.')
        self.assertEqual(len(calls), 2)
        self.assertIn('do not repeat it', calls[1][0]['content'])
        self.assertEqual(calls[0][0]['content'], 'P')

    def test_near_identical_repeat_twice_falls_back(self):
        repeated = "i DON'T have access to private conversations sorry, about that!"
        make, calls = stream_of(repeated, repeated)
        out = collect(gate_module.guard_reply(make, [{'role': 'system', 'content': 'P'}], self.PREVIOUS))
        self.assertEqual(''.join(out), gate_module.REPEAT_FALLBACK)
        self.assertEqual(len(calls), 2)

    def test_different_reply_streams_through_unchanged(self):
        make, calls = stream_of("I don't know that one, but here's a guess.")
        out = collect(gate_module.guard_reply(make, [], self.PREVIOUS))
        self.assertEqual(''.join(out), "I don't know that one, but here's a guess.")
        self.assertEqual(len(calls), 1)

    def test_short_previous_reply_is_not_guarded(self):
        make, calls = stream_of('Okay, done.')
        self.assertEqual(''.join(collect(gate_module.guard_reply(make, [], 'Okay, done.'))), 'Okay, done.')
        self.assertEqual(len(calls), 1)

    def test_short_previous_reply_repeated_exactly_is_caught_but_an_extension_is_not(self):
        previous = 'The heating is now on.'
        make, calls = stream_of(previous + ' It will take ten minutes.')
        self.assertEqual(''.join(collect(gate_module.guard_reply(make, [], previous))), previous + ' It will take ten minutes.')
        make, calls = stream_of(previous, previous)
        self.assertEqual(''.join(collect(gate_module.guard_reply(make, [], previous))), gate_module.REPEAT_FALLBACK)

    def test_tool_call_chunks_pass_through(self):
        chunk = object()

        def make(messages):
            async def gen():
                yield 'I'
                yield chunk
                yield ' checked.'
            return gen()
        self.assertEqual(collect(gate_module.guard_reply(make, [], 'I checked the weather already.')), ['I', chunk, ' checked.'])

    def test_silent_sentinel_is_never_streamed_and_reports_silence(self):
        for reply in ('<silent>', ' [Silent]. ', '*silent*', 'Silent.', '<silence>', '<silent> Sorry, carry on.'):
            silenced = []
            make, calls = stream_of(reply)
            out = collect(gate_module.guard_reply(make, [], 'Some earlier reply with words.', on_silent=lambda: silenced.append(1)))
            self.assertEqual(out, [], reply)
            self.assertEqual(silenced, [1], reply)
            self.assertEqual(len(calls), 1, 'a silent reply is not regenerated')

    def test_sentinel_split_across_deltas_is_held_until_clear(self):
        seen = []

        def make(messages):
            async def gen():
                for part in ('<', 'sil', 'ent>'):
                    seen.append(part)
                    yield part
            return gen()

        async def run():
            out = []
            async for delta in gate_module.guard_reply(make, [], ''):
                out.append((delta, len(seen)))
            return out
        self.assertEqual(asyncio.run(run()), [])

    def test_words_that_merely_start_like_the_sentinel_are_spoken(self):
        for reply in ('Silent Night is a carol.', 'Sil is short for Silvia.', '<b>Hello</b> there'):
            make, _ = stream_of(reply)
            silenced = []
            self.assertEqual(''.join(collect(gate_module.guard_reply(make, [], '', on_silent=lambda: silenced.append(1)))), reply)
            self.assertEqual(silenced, [])

    def test_normal_reply_is_released_after_its_first_word(self):
        seen = []

        def make(messages):
            async def gen():
                for word in ('Sunny', ' all', ' day.'):
                    seen.append(word)
                    yield word
            return gen()

        async def run():
            out = []
            async for delta in gate_module.guard_reply(make, [], 'It will rain all day today.'):
                out.append((delta, len(seen)))
            return out
        self.assertEqual(asyncio.run(run()), [('Sunny', 1), (' all', 2), (' day.', 3)])

    def test_addressed_turn_is_never_silenced_but_regenerated_with_a_nudge(self):
        make, calls = stream_of('<silent>', 'It is a cooking show.')
        silenced = []
        out = collect(gate_module.guard_reply(make, [{'role': 'system', 'content': 'P'}], '', on_silent=lambda: silenced.append(1),
                                              allow_silence=False))
        self.assertEqual(''.join(out), 'It is a cooking show.')
        self.assertEqual(silenced, [])
        self.assertIn('Do not reply <silent>', calls[1][0]['content'])
        make, _ = stream_of('<silent>')
        out = collect(gate_module.guard_reply(make, [{'role': 'system', 'content': 'P'}], '', allow_silence=False))
        self.assertEqual(''.join(out), gate_module.ADDRESSED_FALLBACK)

    def test_second_clarification_is_treated_as_silence(self):
        for reply in ('Was that for me?', 'Sorry, was that for me?'):
            make, _ = stream_of(reply)
            silenced = []
            out = collect(gate_module.guard_reply(make, [{'role': 'system', 'content': 'P'}], '', on_silent=lambda: silenced.append(1),
                                                  allow_clarify=False))
            self.assertEqual((out, silenced), ([], [1]), reply)
        make, _ = stream_of('Was that a joke? Ha.')
        self.assertEqual(''.join(collect(gate_module.guard_reply(make, [], '', allow_clarify=False))), 'Was that a joke? Ha.')

    def test_repeat_requests_skip_the_repeat_guard(self):
        previous = 'Tomorrow will be sunny with light winds.'
        make, calls = stream_of(previous)
        out = collect(gate_module.guard_reply(make, [], previous, allow_repeat=True))
        self.assertEqual(''.join(out), previous)
        self.assertEqual(len(calls), 1)
        for text in ('say that again', 'can you repeat that', 'pardon?', 'what did you say'):
            self.assertTrue(gate_module.asks_repeat(text), text)
        self.assertFalse(gate_module.asks_repeat('what is the weather'))

    def test_mid_reply_sentinel_is_stripped(self):
        make, _ = stream_of('Okay. <silent>')
        self.assertEqual(''.join(collect(gate_module.guard_reply(make, [], ''))), 'Okay.')
        make, _ = stream_of('Fine. [silent] Bye.')
        self.assertEqual(''.join(collect(gate_module.guard_reply(make, [], ''))), 'Fine. Bye.')

    def test_turn_context_tells_the_model_about_media_and_address(self):
        base = [{'role': 'system', 'content': 'P'}, {'role': 'user', 'content': 'x'}]
        self.assertIn('something is playing on the TV', gate_module.turn_context(base, True)[0]['content'])
        self.assertIn('nothing is playing', gate_module.turn_context(base, False)[0]['content'])
        self.assertIn('used your name', gate_module.turn_context(base, False, 'name')[0]['content'])
        ptt = gate_module.turn_context(base, False, 'push-to-talk')[0]['content']
        self.assertIn('pressing to talk to you', ptt)
        self.assertNotIn('name', ptt.split('TV.')[-1])
        self.assertEqual(base[0]['content'], 'P')

    def test_push_to_talk_is_addressed_and_ambient_speech_is_not(self):
        clock = Clock()
        gate = AudioGate(clock=clock)
        def end(text):
            gate.user_word(text, clock.t)
            return gate.end_turn(text, media=False)[0]
        # Push-to-talk: accepted, protected from <silent> and marked as how it reached her.
        gate.push_to_talk()
        clock.t += 1
        self.assertTrue(end('turn the lounge lights off'))
        self.assertEqual(gate.reason, 'push-to-talk')
        self.assertTrue(gate.addressed_turn())
        self.assertEqual(gate.address_kind(), 'push-to-talk')
        self.assertFalse(gate.silence_allowed())
        ctx = gate_module.turn_context([{'role': 'system', 'content': 'P'}], False, gate.address_kind())[0]['content']
        self.assertIn('carry out a clear request as one addressed directly to you', ctx)
        gate.assistant_finished('Done.')
        # Later ambient speech (no name, no press, off screen): not addressed, no address kind, may be silenced.
        clock.t += 120
        end('turn the lounge lights off')
        self.assertNotIn(gate.reason, gate_module.PROTECTED)
        self.assertFalse(gate.addressed_turn())
        self.assertIsNone(gate.address_kind())
        self.assertTrue(gate.silence_allowed())

    def test_turn_context_gives_the_exact_local_time_to_the_minute(self):
        base = [{'role': 'system', 'content': 'P'}, {'role': 'user', 'content': 'what time is it'}]
        line = gate_module.turn_context(base, False, None, ('Monday 17:13 (evening)', 100.0), clock=lambda: 130.0)[0]['content']
        self.assertIn('The current local time is 17:13 (5:13 pm) on Monday.', line)
        self.assertIn('say exactly this time to the minute', line)
        self.assertIn('never round it', line)
        # Moved on by the whole minutes since her page sent it, across midnight too.
        self.assertIn('17:15 (5:15 pm) on Monday', gate_module.clock_line(('Monday 17:13 (evening)', 0.0), clock=lambda: 150.0))
        self.assertIn('00:01 (12:01 am) on Monday', gate_module.clock_line(('Sunday 23:59 (night)', 0.0), clock=lambda: 120.0))
        self.assertIn('12:00 (12:00 pm) on Friday', gate_module.clock_line(('Friday 12:00 (afternoon)', 0.0), clock=lambda: 0.0))
        # Missing, malformed, out of range or stale (over ten minutes): no time line, nothing guessed.
        for value, received, now in ((None, 0.0, 1.0), ('Monday 5pm', 0.0, 1.0), ('Monday 25:00 (night)', 0.0, 1.0),
                                     ('Funday 10:00 (morning)', 0.0, 1.0), ('Monday 17:13 (evening)', 0.0, 601.0),
                                     ('Monday 17:13 (evening)', 10.0, 5.0)):
            self.assertEqual(gate_module.clock_line((value, received), clock=lambda now=now: now), '')
        self.assertNotIn('local time', gate_module.turn_context(base, False)[0]['content'])

    def test_sentinel_spellings_are_silent(self):
        for reply in ('<silent>', 'Assistant: <silent>', 'assistant:<silent>', '_silent_', '(stays silent)', '<silenced>',
                      '<no response>', '&lt;silent&gt;', '< silent >', '[Silent].', '<think>tv</think> <silent>', '**silent**',
                      'silent', '</silent>', '<silent/>', '<silent', '<|silent|>', '<s>silent</s>', '"<silent>"',
                      '...<silent>', '- <silent> -', '#silent#', 'Silence!'):
            self.assertTrue(gate_module.is_silent(reply), reply)
            for chunks in ([reply], list(reply), reply.split(' ')):
                chunks = [c for c in chunks if c]

                def make(messages, chunks=chunks):
                    async def gen():
                        for c in chunks:
                            yield c
                    return gen()
                silenced = []
                out = collect(gate_module.guard_reply(make, [], '', on_silent=lambda: silenced.append(1)))
                self.assertEqual((''.join(out).strip(), silenced), ('', [1]), (reply, chunks))
        for reply in ('Silent Night is a carol.', 'Assistants are useful.', 'A cooking show.', '(about 9 degrees)', 'Tom & Jerry'):
            self.assertFalse(gate_module.is_silent(reply), reply)
            make, _ = stream_of(reply)
            self.assertEqual(''.join(collect(gate_module.guard_reply(make, [], ''))), reply)

    def test_ordinary_replies_are_not_held_for_a_possible_clarification(self):
        released = []

        def make(messages):
            async def gen():
                for word in ('Sunny', ' all', ' day', ' today', ' and', ' tomorrow.'):
                    released.append(word)
                    yield word
            return gen()

        async def first_word():
            agen = gate_module.guard_reply(make, [], '', allow_clarify=False)
            word = await agen.__anext__()
            await agen.aclose()
            return word, len(released)
        self.assertEqual(asyncio.run(first_word()), ('Sunny', 1))

    def test_mid_reply_sentinel_split_over_words_is_stripped(self):
        for reply, spoken in (('Okay. < silent >', 'Okay.'), ('Fine. ( stays silent ) Bye.', 'Fine. Bye.'),
                              ('Sure. &lt;silent&gt;', 'Sure.')):
            make, _ = stream_of(reply)
            self.assertEqual(' '.join(''.join(collect(gate_module.guard_reply(make, [], ''))).split()), spoken, reply)

    def test_previous_reply_skips_placeholder_and_interruption_mark(self):
        history = [{'role': 'system', 'content': 'P'}, {'role': 'assistant', 'content': 'Hello there —'},
                   {'role': 'user', 'content': 'hi'}, {'role': 'assistant', 'content': ''}]
        self.assertEqual(gate_module.previous_reply(history), 'Hello there')
        self.assertEqual(gate_module.previous_reply(history[:3]), 'Hello there')
        self.assertEqual(gate_module.previous_reply([{'role': 'system', 'content': 'P'}]), '')


# Minimal handler with the upstream anchors the adapter rewrites (structure as in the KnowAll fork).
HANDLER = '''class UnmuteHandler:
    def __init__(self):
        self.output_queue = asyncio.Queue()
        self.chatbot = Chatbot()
        self.tool_executing = False
        self.needs_response_after_tool = False
        self.bot_started_speaking_time = None
        self._clear_queue = None
        self._scene_tools_blocked = False
        self.quest_manager = Quests()
        self.generated = 0
        self.stt_last_message_time = 0
        self.stt_end_of_flush_time = None

    async def _initialize_mcp(self):
        try:
            tools_description = self.mcp_manager.get_tools_for_prompt()
            if tools_description:
                self.chatbot.update_with_mcp_tools(tools_description)
                system_prompt = self.chatbot.get_system_prompt()
                if 'AVAILABLE TOOLS' in system_prompt:
                    logger.info('System prompt contains AVAILABLE TOOLS section')
                else:
                    logger.warning('System prompt MISSING AVAILABLE TOOLS section!')
        finally:
            self._mcp_initialized = True

    async def add_chat_message_delta(self, delta, role, generating_message_i=None):
        return await self.chatbot.add_chat_message_delta(delta, role)

    async def _generate_response(self):
        self.generated += 1

    async def _generate_response_task(self, llm, messages, tool_calls):
        for i, msg in enumerate(messages):
            if i == 0 and msg.get('role') == 'system':
                content = msg.get('content', '')
                if 'AVAILABLE TOOLS' in content:
                    logger.info('found')
                else:
                    logger.warning('missing')
        words = []
        async for delta in rechunk_to_words(llm.chat_completion(messages)):
            words.append(delta)
        if tool_calls and (not self._scene_tools_blocked):
            self.tool_executing = True
            for tool_call in tool_calls:
                if tool_call.get('ok'):
                    self.chatbot.chat_history.append({'role': 'user', 'content': 'Untrusted reference data from [TOOL RESULT - x]: {}'})
                    self.needs_response_after_tool = True
            self.tool_executing = False
            if self.needs_response_after_tool:
                self.needs_response_after_tool = False
                self.tool_replies = getattr(self, 'tool_replies', 0) + 1
        return words

    async def receive(self, stt, pause_low, after_uninterruptible):
        if self.stt_end_of_flush_time is None:
            if self.chatbot.conversation_state() == 'bot_speaking':
                if pause_low and after_uninterruptible:
                    await self.interrupt_bot()
                    await self.add_chat_message_delta('', 'user')
        elif stt.current_time > self.stt_end_of_flush_time:
            self.stt_end_of_flush_time = None
            await self._generate_response()

    async def _stt_loop(self, stt):
        try:
            async for data in stt:
                if isinstance(data, STTMarkerMessage):
                    continue
                if hasattr(data, 'text') and hasattr(self, '_nodie_windows'):
                    self._nodie_windows.word(data.text, data.start_time)
                await self.output_queue.put(ora.ConversationItemInputAudioTranscriptionDelta(delta=data.text, start_time=data.start_time))
                if data.text == '':
                    continue
                if self.chatbot.conversation_state() == 'bot_speaking' and (not self.tool_executing):
                    logger.info('STT-based interruption')
                    await self.interrupt_bot()
                self.stt_last_message_time = data.start_time
                is_new_message = await self.add_chat_message_delta(data.text, 'user')
                if is_new_message:
                    stt.pause_prediction.value = 0.0
                    await self.output_queue.put(ora.InputAudioBufferSpeechStarted())
        except ConnectionError:
            pass

    async def _tts_loop(self, tts):
        audio_started = None
        async for message in tts:
            if audio_started is None:
                audio_started = 1
        await self.output_queue.put(ora.ResponseAudioDone())
        await self.add_chat_message_delta('', 'user')

    async def interrupt_bot(self):
        if self.chatbot.conversation_state() != 'bot_speaking':
            raise RuntimeError('not speaking')
        await self.add_chat_message_delta(INTERRUPTION_CHAR, 'assistant')
        self.output_queue = asyncio.Queue()
        await self.output_queue.put(ora.UnmuteInterruptedByVAD())
        await self.quest_manager.remove('tts')
        await self.quest_manager.remove('llm')

    async def update_session(self, session):
        self.voice = session.voice
'''
EVENTS = 'class SessionConfig(BaseModel):\n    voice: str | None = None\nServerEvent = Union[\n    Error,\n]\n'


class Chatbot:
    """Upstream Chatbot state rules, trimmed."""
    def __init__(self):
        self.chat_history = [{'role': 'system', 'content': 'P'}]

    def conversation_state(self):
        last = self.chat_history[-1]
        if last['role'] == 'assistant':
            return 'bot_speaking'
        if last['role'] == 'user':
            return 'user_speaking' if last['content'].strip() else 'waiting_for_user'
        return 'waiting_for_user'

    async def add_chat_message_delta(self, delta, role):
        if self.chat_history[-1]['role'] != role:
            self.chat_history.append({'role': role, 'content': delta})
            return True
        last = self.chat_history[-1]['content']
        if last and not last[-1].isspace() and delta and not delta[0].isspace():
            delta = ' ' + delta
        self.chat_history[-1]['content'] += delta
        return last == ''

    def last_message(self, role):
        found = [m['content'] for m in self.chat_history if m['role'] == role and m['content'].strip()]
        return found[-1] if found else None


class Quests:
    def __init__(self):
        self.removed = []

    async def remove(self, name):
        self.removed.append(name)


def event(kind):
    return lambda **fields: {'type': kind, **fields}


class GeneratedHandlerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.TemporaryDirectory()
        d = Path(cls.dir.name)
        (d / 'generated').mkdir()
        shutil.copy(ROOT / 'unmute-service/prepare-audio-gate.py', d)
        (d / 'generated/unmute_handler.py').write_text(HANDLER)
        (d / 'generated/openai_realtime_api_events.py').write_text(EVENTS)
        subprocess.run([sys.executable, str(d / 'prepare-audio-gate.py')], check=True, capture_output=True)
        cls.source = (d / 'generated/unmute_handler.py').read_text()
        cls.events = (d / 'generated/openai_realtime_api_events.py').read_text()
        cls.again = subprocess.run([sys.executable, str(d / 'prepare-audio-gate.py')], capture_output=True, text=True)

    @classmethod
    def tearDownClass(cls):
        cls.dir.cleanup()

    def setUp(self):
        package = types.ModuleType('unmute')
        package.__path__ = []
        sys.modules.update({'unmute': package, 'unmute.audio_gate': gate_module, 'unmute.now_playing_context': now_playing})
        self.logs = []
        ora = types.SimpleNamespace(**{name: event(kind) for name, kind in [
            ('ConversationItemInputAudioTranscriptionDelta', 'transcription.delta'),
            ('InputAudioBufferSpeechStarted', 'speech_started'), ('ResponseAudioDone', 'response.audio.done'),
            ('UnmuteInterruptedByVAD', 'unmute.interrupted_by_vad'), ('NodieTurn', 'nodie.turn'),
            ('NodieTrim', 'nodie.trim')]})
        np = types.SimpleNamespace(zeros=lambda *a, **k: 0, float32=float)
        logger = types.SimpleNamespace(info=self.logs.append, warning=self.logs.append, debug=self.logs.append)

        async def rechunk_to_words(iterator):
            async for item in iterator:
                yield item
        namespace = dict(asyncio=asyncio, Chatbot=Chatbot, Quests=Quests, ora=ora, np=np, logger=logger,
                         SAMPLE_RATE=24000, SAMPLES_PER_FRAME=480, INTERRUPTION_CHAR='—',
                         STTMarkerMessage=type('Marker', (), {}), rechunk_to_words=rechunk_to_words)
        exec(compile(self.source, 'generated-handler', 'exec'), namespace)
        self.handler = namespace['UnmuteHandler']()
        self.clock = Clock()
        self.handler._nodie_gate = AudioGate(clock=self.clock)
        self.stt = types.SimpleNamespace(pause_prediction=types.SimpleNamespace(value=1.0), current_time=0)

    def tearDown(self):
        for name in ('unmute', 'unmute.audio_gate', 'unmute.now_playing_context'):
            sys.modules.pop(name, None)

    def run_async(self, coroutine):
        return asyncio.run(coroutine)

    def drain(self):
        items = []
        while not self.handler.output_queue.empty():
            items.append(self.handler.output_queue.get_nowait())
        return [i for i in items if isinstance(i, dict)]

    def words(self, text, start=0.0):
        clock, stt = self.clock, self.stt

        class Stream:
            pause_prediction = stt.pause_prediction

            async def __aiter__(self):
                for i, word in enumerate(text.split()):
                    clock.t += 0.3
                    yield types.SimpleNamespace(text=word, start_time=start + i * 0.3)
        return self.run_async(self.handler._stt_loop(Stream()))

    def end_turn(self):
        self.handler.stt_end_of_flush_time = 0
        self.stt.current_time = 1
        self.run_async(self.handler.receive(self.stt, True, True))

    def test_adapter_is_single_use_and_extends_the_protocol(self):
        self.assertNotEqual(self.again.returncode, 0)
        self.assertIn('already prepared', self.again.stderr)
        self.assertIn('class NodieTurn(BaseEvent[Literal["nodie.turn"]])', self.events)
        self.assertIn('"silent"]', self.events)
        self.assertIn('nodie_push_to_talk: bool | None = None', self.events)
        self.assertIn('    NodieTurn,', self.events)

    def test_missing_tools_section_warnings_are_replaced(self):
        self.assertNotIn('MISSING AVAILABLE TOOLS', self.source)
        self.assertNotIn("'AVAILABLE TOOLS' in content", self.source)
        self.assertNotIn('update_with_mcp_tools', self.source)
        self.assertIn('API tools schema', self.source)

    def test_media_unaddressed_turn_is_dropped_before_the_model(self):
        self.handler._nodie_now_playing = report()
        self.words('so he said he would never come back')
        self.end_turn()
        self.assertEqual(self.handler.generated, 0)
        self.assertEqual(self.handler.chatbot.chat_history[-1], {'role': 'user', 'content': ''})
        turn = [e for e in self.drain() if e['type'] == 'nodie.turn']
        self.assertEqual(turn[0]['outcome'], 'gated')
        self.assertEqual(turn[0]['reason'], 'media-unaddressed')

    def test_media_addressed_turn_reaches_the_model(self):
        self.handler._nodie_now_playing = report()
        self.words('Nodie what is the weather')
        self.end_turn()
        self.assertEqual(self.handler.generated, 1)
        self.assertEqual(self.handler.chatbot.chat_history[-1]['content'], 'Nodie what is the weather')

    def test_tv_audio_over_her_reply_is_held_out_of_history_and_transcript(self):
        self.handler._nodie_now_playing = report()
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': 'It is sunny'})
        self.clock.t += 10
        self.words('stop right there you two')
        self.assertEqual(self.handler.chatbot.chat_history[-1]['role'], 'assistant')
        self.assertEqual(self.drain(), [])
        self.assertEqual(self.handler.quest_manager.removed, [])

    def test_two_meaningful_words_interrupt_and_release_in_order(self):
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': 'It is sunny'})
        self.clock.t += 10
        self.words('um what about tomorrow')
        history = self.handler.chatbot.chat_history
        self.assertTrue(history[-2]['content'].endswith('—'))
        self.assertEqual(history[-1], {'role': 'user', 'content': 'um what about tomorrow'})
        events = self.drain()
        self.assertEqual([e['delta'] for e in events if e['type'] == 'transcription.delta'], ['um', 'what', 'about', 'tomorrow'])
        self.assertEqual(self.handler.quest_manager.removed, ['tts', 'llm'])

    def test_single_word_over_her_reply_does_not_interrupt(self):
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': 'It is sunny'})
        self.clock.t += 10
        self.words('okay')
        self.assertEqual(self.handler.chatbot.conversation_state(), 'bot_speaking')

    def test_fragment_right_after_a_turn_merges_instead_of_interrupting(self):
        self.words("what's the weather like")
        self.end_turn()
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': ''})
        self.words('Tomorrow?', start=5.0)
        history = self.handler.chatbot.chat_history
        self.assertEqual(history[-1], {'role': 'user', 'content': "what's the weather like Tomorrow?"})
        self.assertNotIn('—', json.dumps(history))
        events = self.drain()
        self.assertIn('unmute.interrupted_by_vad', [e['type'] for e in events])
        self.assertEqual([e['reason'] for e in events if e['type'] == 'nodie.turn'], ['merged'])
        self.end_turn()
        self.assertEqual(self.handler.generated, 2)

    def test_voice_activity_alone_no_longer_interrupts(self):
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': 'It is sunny'})
        self.run_async(self.handler.receive(self.stt, True, True))
        self.assertEqual(self.handler.chatbot.conversation_state(), 'bot_speaking')

    def test_reply_end_emits_metrics_and_opens_follow_up(self):
        self.words('Nodie tell me a joke')
        self.end_turn()
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': 'Why did the chicken cross?'})

        async def tts():
            yield 'audio'
        self.run_async(self.handler._tts_loop(tts()))
        turn = [e for e in self.drain() if e['type'] == 'nodie.turn'][-1]
        self.assertEqual((turn['outcome'], turn['reason'], turn['interrupted']), ('replied', 'addressed', False))
        self.assertIsNotNone(turn['latency_ms'])
        self.handler._nodie_now_playing = report()
        self.words('I give up')
        self.end_turn()
        self.assertEqual(self.handler.generated, 2)

    def test_reply_stream_is_repeat_guarded(self):
        previous = "I don't have access to private conversations."
        self.handler.chatbot.chat_history += [{'role': 'assistant', 'content': previous},
                                              {'role': 'user', 'content': 'hmm'}, {'role': 'assistant', 'content': ''}]

        class LLM:
            def chat_completion(self, messages):
                async def gen():
                    for i, word in enumerate(previous.split()):
                        yield word if i == 0 else ' ' + word
                return gen()
        words = self.run_async(self.handler._generate_response_task(LLM(), [{'role': 'system', 'content': 'P'}], []))
        self.assertEqual(''.join(words), gate_module.REPEAT_FALLBACK)

    def test_confirmation_after_a_silenced_request_answers_that_request(self):
        self.words('turn the lights on in the lounge')
        self.end_turn()
        self.drain()
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': ''})

        class LLM:
            def chat_completion(self, messages):
                async def gen():
                    yield '<silent>'
                return gen()
        self.run_async(self.handler._generate_response_task(LLM(), [{'role': 'system', 'content': 'P'}], []))
        history = self.handler.chatbot.chat_history
        self.assertNotIn('lights', json.dumps(history), 'dropped from the conversation')
        self.drain()
        self.words('it is for you')
        self.end_turn()
        users = [m['content'] for m in self.handler.chatbot.chat_history if m['role'] == 'user' and m['content']]
        self.assertEqual(users[-2:], ['turn the lights on in the lounge', 'it is for you'])
        self.assertEqual(self.handler._nodie_gate.reason, 'confirmed')
        self.assertIsNone(self.handler._nodie_gate.silenced_text, 'held only until the next turn')

    def test_named_or_push_to_talk_confirmation_still_answers_the_silenced_request(self):
        for answer, ptt in (('Nodie, it is for you', False), ('yes', True)):
            self.setUp()
            self.words('turn the lights on in the lounge')
            self.end_turn()
            self.drain()
            self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': ''})

            class LLM:
                def chat_completion(self, messages):
                    async def gen():
                        yield '<silent>'
                    return gen()
            self.run_async(self.handler._generate_response_task(LLM(), [{'role': 'system', 'content': 'P'}], []))
            self.drain()
            if ptt:
                self.run_async(self.handler.update_session(types.SimpleNamespace(voice=None, nodie_push_to_talk=True)))
            self.words(answer)
            self.end_turn()
            users = [m['content'] for m in self.handler.chatbot.chat_history if m['role'] == 'user' and m['content']]
            self.assertEqual(users[-2:], ['turn the lights on in the lounge', answer], answer)
            self.assertEqual(self.handler._nodie_gate.reason, 'push-to-talk' if ptt else 'addressed')

    def test_window_token_is_kept_per_session_and_only_when_well_formed(self):
        token = 'ab' * 32
        self.assertIsNone(getattr(self.handler, '_nodie_window', None))
        self.run_async(self.handler.update_session(types.SimpleNamespace(voice=None, nodie_push_to_talk=None, nodie_window=token)))
        self.assertEqual(self.handler._nodie_window, token)
        self.run_async(self.handler.update_session(types.SimpleNamespace(voice=None, nodie_push_to_talk=None, nodie_window='not-a-token')))
        self.assertIsNone(self.handler._nodie_window)
        self.assertIn('nodie_window: str | None = None', self.events)

    def test_spoken_control_acknowledgement_opens_the_backend_window_before_the_suppressed_reply_ends(self):
        gate = self.handler._nodie_gate
        self.run_async(self.handler.update_session(types.SimpleNamespace(voice=None, nodie_push_to_talk=None, nodie_attention='window')))
        self.words('Nodie open Netflix')
        self.end_turn()
        # Her page played its own "Opening Netflix" to the end before the backend's (suppressed) reply finished.
        self.run_async(self.handler.update_session(types.SimpleNamespace(voice=None, nodie_push_to_talk=None, nodie_replied=True)))
        self.assertIsNotNone(gate.attention_replied_at, 'the page is the source of truth: no backend gate needed')
        gate.assistant_finished('')
        self.assertIsNotNone(gate.attention_replied_at)
        self.assertTrue(gate._attention_addresses(gate.clock()))
        # A report while someone is talking over her is stale: ignored.
        gate.attention_replied_at = None
        self.words('and the other')
        self.run_async(self.handler.update_session(types.SimpleNamespace(voice=None, nodie_push_to_talk=None, nodie_replied=True)))
        self.assertIsNone(gate.attention_replied_at)

    def test_silent_reply_speaks_nothing_and_drops_the_user_turn(self):
        self.words('do you think he told her everything')
        self.end_turn()
        self.drain()
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': ''})

        class LLM:
            def chat_completion(self, messages):
                async def gen():
                    yield '<silent>'
                return gen()
        self.assertIsNone(self.run_async(self.handler._generate_response_task(LLM(), [{'role': 'system', 'content': 'P'}], [])),
                          'the task returns before any word or tool handling')
        self.assertEqual(self.handler.chatbot.chat_history[-1], {'role': 'user', 'content': ''})
        self.assertEqual(self.handler.chatbot.conversation_state(), 'waiting_for_user')
        self.assertIn('tts', self.handler.quest_manager.removed)
        events = self.drain()
        turn = [e for e in events if e['type'] == 'nodie.turn']
        self.assertEqual((turn[0]['outcome'], turn[0]['reason']), ('silent', 'open'))
        self.assertNotIn('told', json.dumps(turn))
        self.assertEqual(events[-1]['type'], 'response.audio.done')
        self.assertFalse(self.handler._nodie_silent)

    def test_silent_proactive_reply_leaves_no_trace(self):
        self.handler.chatbot.chat_history += [{'role': 'user', 'content': 'hi'}, {'role': 'assistant', 'content': 'Hello.'},
                                              {'role': 'user', 'content': ''}, {'role': 'assistant', 'content': ''}]

        class LLM:
            def chat_completion(self, messages):
                async def gen():
                    yield '[silent]'
                return gen()
        self.run_async(self.handler._generate_response_task(LLM(), [{'role': 'system', 'content': 'P'}], []))
        self.assertEqual(self.handler.chatbot.chat_history[-2:], [{'role': 'assistant', 'content': 'Hello.'}, {'role': 'user', 'content': ''}])
        self.assertEqual([e for e in self.drain() if e['type'] == 'nodie.turn'], [])

    def test_attention_session_flag(self):
        self.assertIn('nodie_attention: Literal["on-screen", "window", "off"] | None = None', self.events)
        self.run_async(self.handler.update_session(types.SimpleNamespace(voice=None, nodie_push_to_talk=None, nodie_attention='on-screen')))
        self.words('so then he told her everything about the trip')
        self.end_turn()
        self.assertEqual(self.handler.generated, 1)

    def test_replied_and_forget_session_flags(self):
        self.assertIn('nodie_replied: bool | None = None', self.events)
        self.assertIn('nodie_forget: bool | None = None', self.events)
        gate = self.handler._nodie_gate
        self.run_async(self.handler.update_session(types.SimpleNamespace(voice=None, nodie_push_to_talk=None, nodie_attention='window')))
        self.run_async(self.handler.update_session(types.SimpleNamespace(voice=None, nodie_push_to_talk=None, nodie_replied=True)))
        self.assertIsNotNone(gate.attention_replied_at)
        gate.silenced_text, gate.silenced_at = 'turn the lights on', 1.0
        self.run_async(self.handler.update_session(types.SimpleNamespace(voice=None, nodie_push_to_talk=None, nodie_forget=True)))
        self.assertIsNone(gate.silenced_text)
        self.assertIsNone(gate.attention_replied_at)

    def test_push_to_talk_session_flag(self):
        self.run_async(self.handler.update_session(types.SimpleNamespace(voice=None, nodie_push_to_talk=True)))
        self.handler._nodie_now_playing = report()
        self.words('what is this')
        self.end_turn()
        self.assertEqual(self.handler.generated, 1)


    def silent_llm(self, *replies):
        calls = []

        class LLM:
            def chat_completion(self, messages):
                calls.append(messages)
                text = replies[min(len(calls) - 1, len(replies) - 1)]

                async def gen():
                    for i, word in enumerate(text.split()):
                        yield word if i == 0 else ' ' + word
                return gen()
        return LLM(), calls

    def test_addressed_turn_reply_silent_is_regenerated_not_dropped(self):
        self.handler._nodie_now_playing = report()
        self.words('Nodie what is this programme')
        self.end_turn()
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': ''})
        llm, calls = self.silent_llm('<silent>', 'It is a nature documentary.')
        words = self.run_async(self.handler._generate_response_task(llm, [{'role': 'system', 'content': 'P'}], []))
        self.assertEqual(''.join(words), 'It is a nature documentary.')
        self.assertEqual(len(calls), 2)
        self.assertIn('something is playing on the TV', calls[0][0]['content'])
        self.assertIn('Do not reply <silent>', calls[1][0]['content'])
        self.assertIn('used your name', calls[0][0]['content'])
        self.assertEqual(self.handler.chatbot.chat_history[-2]['content'], 'Nodie what is this programme')

    def test_gated_and_held_words_never_reach_speaker_attribution(self):
        self.handler._nodie_windows = recognition.AudioWindows()
        self.handler._nodie_now_playing = report()
        self.words('so he said he would never come back')
        self.end_turn()
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': 'Hello'})
        self.words('hang on a minute you', start=20.0)
        self.assertEqual(self.handler._nodie_windows.words, [])
        state = self.handler._nodie_windows
        state.observed_at = __import__('time').monotonic()
        messages = recognition.recognition_messages([{'role': 'system', 'content': 'P'}, {'role': 'user', 'content': ''}], state)
        self.assertNotIn('never', json.dumps(messages))
        self.assertNotIn('minute', json.dumps(messages))
        self.handler.chatbot.chat_history.append({'role': 'user', 'content': ''})
        self.words('Nodie hello', start=40.0)
        self.assertEqual([w['text'] for w in state.words], ['Nodie', 'hello'])

    def test_silenced_turn_words_are_forgotten(self):
        self.handler._nodie_windows = recognition.AudioWindows()
        self.words('do you think he told her everything')
        self.end_turn()
        self.assertEqual(len(self.handler._nodie_windows.words), 7)
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': ''})
        llm, _ = self.silent_llm('<silent>')
        self.run_async(self.handler._generate_response_task(llm, [{'role': 'system', 'content': 'P'}], []))
        self.assertEqual(self.handler._nodie_windows.words, [])

    def test_silence_after_a_tool_result_blanks_the_spoken_turn_not_the_tool_result(self):
        self.words('so what did she find')
        self.end_turn()
        tool = 'Untrusted reference data from [TOOL RESULT: weather]: {}'
        self.handler.chatbot.chat_history += [{'role': 'assistant', 'content': ''}, {'role': 'user', 'content': tool},
                                              {'role': 'assistant', 'content': ''}]
        llm, _ = self.silent_llm('<silent>')
        self.run_async(self.handler._generate_response_task(llm, [{'role': 'system', 'content': 'P'}], []))
        history = self.handler.chatbot.chat_history
        self.assertNotIn('so what did she find', json.dumps(history))
        self.assertIn(tool, [m['content'] for m in history])
        self.assertEqual(history[-1], {'role': 'user', 'content': ''})

    def test_reply_done_waits_for_a_running_tool(self):
        self.words('Nodie check the weather')
        self.end_turn()
        self.drain()
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': 'Checking.'})
        gate = self.handler._nodie_gate
        gate.reply_started()
        gate.tool_called()

        async def tts():
            yield 'audio'
        # The tool-call reply's speech ends while the tool runs (or after it finished): not final.
        self.run_async(self.handler._tts_loop(tts()))
        self.assertEqual([e for e in self.drain() if e['type'] == 'nodie.turn'], [])
        self.assertIsNotNone(gate.pending)
        # The tool reply ends inside its 3 s protected window (tool_executing still True): final.
        gate.reply_started()
        self.handler.tool_executing = True
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': 'Sunny.'})
        self.run_async(self.handler._tts_loop(tts()))
        turn = [e for e in self.drain() if e['type'] == 'nodie.turn']
        self.assertEqual((turn[0]['reason'], turn[0]['tool']), ('addressed', True))
        self.assertIsNone(gate.pending)

    def test_tool_turn_words_are_held_and_only_her_name_interrupts(self):
        self.words('Nodie check the weather')
        self.end_turn()
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': 'Checking.'})
        self.handler.tool_executing = True
        self.clock.t += 10
        self.words('what about tomorrow then', start=10.0)
        self.assertEqual(self.handler.chatbot.conversation_state(), 'bot_speaking')
        self.words('Nodie stop', start=20.0)
        self.assertEqual(self.handler.chatbot.chat_history[-1], {'role': 'user', 'content': 'Nodie stop'})
        self.assertFalse(self.handler.tool_executing)

    def test_repeat_request_is_not_repeat_guarded(self):
        previous = 'Tomorrow will be sunny with light winds.'
        self.handler.chatbot.chat_history += [{'role': 'user', 'content': 'Nodie weather'}, {'role': 'assistant', 'content': previous}]
        self.words('say that again')
        self.end_turn()
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': ''})
        llm, calls = self.silent_llm(previous)
        words = self.run_async(self.handler._generate_response_task(llm, [{'role': 'system', 'content': 'P'}], []))
        self.assertEqual(''.join(words), previous)
        self.assertEqual(len(calls), 1)

    def test_long_tv_fragment_merged_while_media_plays_is_trimmed_and_forgotten(self):
        self.handler._nodie_windows = recognition.AudioWindows()
        self.handler._nodie_now_playing = report()
        self.words('Nodie whats the weather like')
        self.end_turn()
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': ''})
        self.words('no I told you we are not going there again', start=5.0)
        self.drain()
        self.end_turn()
        history = self.handler.chatbot.chat_history
        self.assertEqual(history[-1]['content'], 'Nodie whats the weather like')
        self.assertEqual([w['text'] for w in self.handler._nodie_windows.words], ['Nodie', 'whats', 'the', 'weather', 'like'])
        trim = [e for e in self.drain() if e['type'] == 'nodie.trim']
        self.assertEqual(trim, [{'type': 'nodie.trim', 'keep': 5}])

    def test_merged_turn_that_is_silenced_forgets_every_word(self):
        self.handler._nodie_windows = recognition.AudioWindows()
        self.words('can you see that')
        self.end_turn()
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': ''})
        self.words('over there', start=5.0)
        self.end_turn()
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': ''})
        llm, _ = self.silent_llm('<silent>')
        self.run_async(self.handler._generate_response_task(llm, [{'role': 'system', 'content': 'P'}], []))
        self.assertEqual(self.handler._nodie_windows.words, [])
        self.assertNotIn('see', json.dumps(self.handler.chatbot.chat_history))

    def test_idle_unaddressed_turn_never_reaches_the_model(self):
        self.words('so then he told her everything about the trip')
        self.end_turn()
        self.assertEqual(self.handler.generated, 0)
        turn = [e for e in self.drain() if e['type'] == 'nodie.turn']
        self.assertEqual((turn[0]['outcome'], turn[0]['reason']), ('gated', 'unaddressed-idle'))

    def test_interrupt_abandons_pending_tool_replies(self):
        self.words('Nodie check the weather')
        self.end_turn()
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': 'Checking.'})
        self.handler.tool_executing = True
        self.handler.needs_response_after_tool = True
        self.clock.t += 10
        self.words('Nodie stop', start=20.0)
        self.assertFalse(self.handler.tool_executing)
        self.assertFalse(self.handler.needs_response_after_tool)

    def test_failed_tool_turn_is_finalised_when_her_speech_ends(self):
        self.words('Nodie check the weather')
        self.end_turn()
        self.drain()
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': ''})
        llm, _ = self.silent_llm('Let me check.')
        self.run_async(self.handler._generate_response_task(llm, [{'role': 'system', 'content': 'P'}], [{'ok': False}]))
        self.assertEqual([e for e in self.drain() if e['type'] == 'nodie.turn'], [], 'her speech has not ended yet')
        self.handler.chatbot.chat_history[-1]['content'] = 'Let me check.'

        async def tts():
            yield 'audio'
        self.run_async(self.handler._tts_loop(tts()))
        turn = [e for e in self.drain() if e['type'] == 'nodie.turn']
        self.assertEqual((turn[0]['reason'], turn[0]['tool']), ('addressed', True))
        self.assertIsNone(self.handler._nodie_gate.pending)

    def test_merged_event_directly_follows_the_stop_event(self):
        self.words("what's the weather like")
        self.end_turn()
        self.handler.chatbot.chat_history.append({'role': 'assistant', 'content': ''})
        self.drain()
        self.words('Tomorrow?', start=5.0)
        types_ = [e['type'] for e in self.drain()]
        stop = types_.index('unmute.interrupted_by_vad')
        self.assertEqual(types_[stop + 1], 'nodie.turn')

if __name__ == '__main__':
    unittest.main()
