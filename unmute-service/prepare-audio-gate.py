#!/usr/bin/env python3
"""Wire the audio gate (audio_gate.py) into the generated Unmute handler using checked AST anchors.

Where user speech becomes a language-model turn in Unmute:
  _stt_loop   every STT word is appended to the open user message; upstream interrupts Nodie on
              the first word heard while she speaks ("STT-based interruption").
  receive     voice activity alone can interrupt her after 3 s; a detected pause flushes STT and
              then calls _generate_response(), which sends the user message to the model.
This adapter routes each word through _nodie_stt_word (hold, merge or interrupt while she speaks),
replaces the post-flush _generate_response() with _nodie_end_turn (addressing gate), turns off
voice-activity-only interruption, suppresses <silent> replies, guards the reply stream against repeats and emits a per-turn
nodie.turn metrics event (no text) that Nod.ie writes to its local diagnostic log.
It also replaces the misleading "System prompt MISSING AVAILABLE TOOLS section" checks: Nod.ie's
constant prompt has no upstream "# TRANSCRIPTION ERRORS" anchor for a tools section, and tool
schemas are offered through the model API on every turn instead.
"""
import ast
from pathlib import Path

root = Path(__import__('os').environ.get('NODIE_GENERATED_DIR') or Path(__file__).resolve().parent / 'generated')
tree = ast.parse((root / 'unmute_handler.py').read_text(encoding='utf-8'))
if any(isinstance(n, ast.Attribute) and n.attr == '_nodie_gate' for n in ast.walk(tree)):
    raise SystemExit('Audio gate already prepared; rerun prepare-backend.py instead')

# --- Protocol: a text-free per-turn event and a push-to-talk session flag ----------------------
events = (root / 'openai_realtime_api_events.py').read_text(encoding='utf-8')
for anchor in ('class SessionConfig(BaseModel):', 'ServerEvent = Union['):
    if events.count(anchor) != 1:
        raise SystemExit('Unsupported Unmute session schema')
events = events.replace('class SessionConfig(BaseModel):', '''class NodieTurn(BaseEvent[Literal["nodie.turn"]]):
    outcome: Literal["replied", "gated", "merged", "silent"]
    reason: Literal["addressed", "follow-up", "push-to-talk", "on-screen", "confirmed", "interruption", "merged", "open", "media-unaddressed", "monologue", "unaddressed-idle"]
    interrupted: bool = False
    tool: bool = False
    latency_ms: int | None = None
    words: int = 0
    duration_ms: int = 0
    thought: Literal["none", "auto", "retry", "always"] | None = None
    think_code: Literal["never", "unsupported", "follow-up", "empty", "not-aimed", "negated", "skill", "reasoning", "small-talk", "always", "budget", "error"] | None = None


class NodieTrim(BaseEvent[Literal["nodie.trim"]]):
    """Only the first `keep` transcribed words of the open user turn are answered (and kept)."""
    keep: int


class SessionConfig(BaseModel):
    nodie_push_to_talk: bool | None = None
    nodie_attention: Literal["on-screen", "window", "off"] | None = None
    nodie_replied: bool | None = None
    nodie_forget: bool | None = None
    nodie_window: str | None = None''')
events = events.replace('ServerEvent = Union[', 'ServerEvent = Union[\n    NodieTurn,\n    NodieTrim,')
ast.parse(events)

classes = [c for c in tree.body if isinstance(c, ast.ClassDef) and c.name == 'UnmuteHandler']
if len(classes) != 1:
    raise SystemExit('Unsupported Unmute handler class')
cls = classes[0]


def method(name):
    found = [n for n in cls.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name == name]
    if len(found) != 1:
        raise SystemExit('Unsupported Unmute method: ' + name)
    return found[0]


def one(nodes, what):
    nodes = list(nodes)
    if len(nodes) != 1:
        raise SystemExit('Unsupported Unmute anchor: ' + what)
    return nodes[0]


def statements(source):
    return ast.parse(source).body


method('__init__').body[:0] = statements('''
from unmute.audio_gate import AudioGate
self._nodie_gate = AudioGate()
self._nodie_silent = False
''')

# --- Words: hold, merge or interrupt while she speaks ------------------------------------------
stt_loop = method('_stt_loop')
loop = one((n for n in ast.walk(stt_loop) if isinstance(n, ast.AsyncFor) and ast.unparse(n.iter) == 'stt'), 'STT loop')
body = [ast.unparse(n) for n in loop.body]
start = one((i for i, s in enumerate(body) if s.startswith('await self.output_queue.put(ora.ConversationItemInputAudioTranscriptionDelta(')), 'transcription delta')
end = one((i for i, s in enumerate(body) if s.startswith('if is_new_message:')), 'new user message')
segment = '\n'.join(body[start:end + 1])
for needle in ("if data.text == '':", 'await self.interrupt_bot()', "await self.add_chat_message_delta(data.text, 'user')",
               'self.stt_last_message_time = data.start_time', 'ora.InputAudioBufferSpeechStarted()'):
    if segment.count(needle) != 1 or end <= start:
        raise SystemExit('Unsupported STT word handling; inspect upstream')
loop.body[start:end + 1] = statements('await self._nodie_stt_word(stt, data)')
# Speaker attribution records words only once they join a user turn (_nodie_user_word), so words
# held over her reply, gated or silenced never reach recent_words or nodie.attributed_words.
loop.body[:] = [n for n in loop.body if not (isinstance(n, ast.If) and 'self._nodie_windows.word(data.text, data.start_time)' in ast.unparse(n))]
if '_nodie_windows.word(data.text' in ast.unparse(stt_loop):
    raise SystemExit('Unsupported speaker-attribution word recording; inspect prepare-recognition.py')

# --- Voice activity alone no longer interrupts -------------------------------------------------
receive = method('receive')
vad = one((n for n in ast.walk(receive) if isinstance(n, ast.If) and ast.unparse(n.test) == 'pause_low and after_uninterruptible'), 'VAD interruption')
vad.test = ast.parse('pause_low and after_uninterruptible and self._nodie_gate.allow_vad_interrupt()', mode='eval').body

# --- End of the user's turn: the addressing gate -----------------------------------------------
flush = one((n for n in ast.walk(receive) if isinstance(n, ast.If) and ast.unparse(n.test) == 'stt.current_time > self.stt_end_of_flush_time'), 'flush end')
index = one((i for i, n in enumerate(flush.body) if ast.unparse(n) == 'await self._generate_response()'), 'turn response')
flush.body[index:index + 1] = statements('await self._nodie_end_turn()')

# --- Reply progress for the follow-up window and metrics ---------------------------------------
tts_loop = method('_tts_loop')
first_audio = one((n for n in ast.walk(tts_loop) if isinstance(n, ast.If) and ast.unparse(n.test) == 'audio_started is None'), 'first reply audio')
first_audio.body += statements('self._nodie_gate.reply_audio_started()')
index = one((i for i, n in enumerate(tts_loop.body) if ast.unparse(n) == 'await self.output_queue.put(ora.ResponseAudioDone())'), 'reply audio done')
tts_loop.body[index + 1:index + 1] = statements('await self._nodie_reply_done()')

interrupt = method('interrupt_bot')
if not any(ast.unparse(n) == 'self.output_queue = asyncio.Queue()' for n in interrupt.body):
    raise SystemExit('Unsupported interruption queue reset')
# The cancelled reply's tool work is abandoned too, so no extra tool reply follows the next turn.
interrupt.body += statements('self.tool_executing = False\nself.needs_response_after_tool = False\nawait self._nodie_emit_turn(self._nodie_gate.interrupted())')

response = method('_generate_response_task')
response.body[:0] = statements('self._nodie_gate.reply_started()')
tools = one((n for n in ast.walk(response) if isinstance(n, ast.If) and ast.unparse(n.test).startswith('tool_calls')), 'tool execution')
tools.body[:0] = statements('self._nodie_gate.tool_called()')
# After the tools ran: if no tool reply follows (a tool failed or the reply was already spoken), the
# turn is final once her speech has ended.
done_hook = statements('await self._nodie_emit_turn(self._nodie_gate.tools_finished(bool(self.needs_response_after_tool)))')
follow = [i for i, n in enumerate(tools.body) if isinstance(n, ast.If) and ast.unparse(n.test) == 'self.needs_response_after_tool']
if len(follow) > 1:
    raise SystemExit('Unsupported tool reply anchor')
tools.body[follow[0] if follow else len(tools.body):follow[0] if follow else len(tools.body)] = done_hook
stream = one((n for n in ast.walk(response) if isinstance(n, ast.AsyncFor) and ast.unparse(n.iter) == 'rechunk_to_words(llm.chat_completion(messages))'), 'reply stream')
stream.iter = ast.parse('self._nodie_reply_words(llm, messages)', mode='eval').body
# A <silent> reply (speech clearly not for her) stops here: nothing spoken, the user turn dropped.
parent = one((n for n in ast.walk(response) if isinstance(getattr(n, 'body', None), list) and any(m is stream for m in n.body)), 'reply stream block')
index = next(i for i, m in enumerate(parent.body) if m is stream)
parent.body[index + 1:index + 1] = statements("if self._nodie_silent:\n    await self._nodie_silence()\n    return")

# --- Tools travel through the model API, not the prompt ----------------------------------------
init_mcp = method('_initialize_mcp')
check = one((n for n in ast.walk(init_mcp) if isinstance(n, ast.If) and ast.unparse(n.test) == 'tools_description'), 'MCP prompt section')
check.body = statements("logger.info('MCP tools are offered to the model through the API tools schema on each turn')")
for parent in [response] + [n for n in ast.walk(response) if hasattr(n, 'body') and isinstance(n.body, list)]:
    parent.body = [n for n in parent.body if not (isinstance(n, ast.For) and "'AVAILABLE TOOLS' in content" in ast.unparse(n))]
if "'AVAILABLE TOOLS'" in ast.unparse(response):
    raise SystemExit('Unsupported per-turn tool prompt check')

method('update_session').body += statements('if session.nodie_push_to_talk:\n    self._nodie_gate.push_to_talk()')
# Her window says whether she is on screen (lib/attention.js): then speech needs no name (audio_gate.py ATTENTION).
method('update_session').body += statements("if getattr(session, 'nodie_attention', None) is not None:\n    self._nodie_gate.set_attention(session.nodie_attention)")
# Her page finished playing a spoken reply (the follow-up window starts then); and history cleared, presence
# away or the setting off: forget silenced words and the windows (audio_gate.py reply_played, forget).
method('update_session').body += statements("if getattr(session, 'nodie_replied', None):\n    self._nodie_gate.reply_played()")
method('update_session').body += statements("if getattr(session, 'nodie_forget', None):\n    self._nodie_gate.forget()")
# Nodie's own window, this connection only: its per-connection token (lib/lightning-window.js), kept per
# websocket session and published with this session's turn (home_assistant_context.py). Never logged.
method('update_session').body += statements("if getattr(session, 'nodie_window', None) is not None:\n    self._nodie_window = session.nodie_window if __import__('re').fullmatch('[0-9a-f]{64}', session.nodie_window) else None")

cls.body += statements('''
async def _nodie_emit_turn(self, metrics):
    if metrics and self.output_queue.qsize() < 256:
        await self.output_queue.put(ora.NodieTurn(**metrics))

def _nodie_media_playing(self):
    from unmute.audio_gate import media_playing
    return media_playing(getattr(self, '_nodie_now_playing', None))

def _nodie_forget_words(self, starts):
    """Held, gated and silenced words never reach speaker attribution or the model context."""
    windows = getattr(self, '_nodie_windows', None)
    if windows is not None and starts:
        drop = set(starts)
        windows.words = [w for w in windows.words if w.get('start') not in drop]

def _nodie_remember_word(self, text, start_time):
    windows = getattr(self, '_nodie_windows', None)
    if windows is not None:
        windows.word(text, start_time)

def _nodie_last_spoken(self):
    """Index of the user's last spoken message (not a tool result), or None."""
    for i in range(len(self.chatbot.chat_history) - 1, 0, -1):
        message = self.chatbot.chat_history[i]
        content = message.get('content')
        if message.get('role') == 'user' and isinstance(content, str) and content.strip() and not content.startswith('Untrusted reference data from [TOOL RESULT'):
            return i
    return None

async def _nodie_user_word(self, stt, text, start_time):
    await self.output_queue.put(ora.ConversationItemInputAudioTranscriptionDelta(delta=text, start_time=start_time))
    self.stt_last_message_time = start_time
    is_new_message = await self.add_chat_message_delta(text, 'user')
    self._nodie_gate.user_word(text, start_time)
    self._nodie_remember_word(text, start_time)
    if is_new_message:
        stt.pause_prediction.value = 0.0
        await self.output_queue.put(ora.InputAudioBufferSpeechStarted())

async def _nodie_stt_word(self, stt, data):
    if data.text == '':
        await self.output_queue.put(ora.ConversationItemInputAudioTranscriptionDelta(delta=data.text, start_time=data.start_time))
        return
    gate = self._nodie_gate
    if self.chatbot.conversation_state() == 'bot_speaking':
        # Words over her reply (tool replies included) stay out of the transcript, history and
        # speaker attribution until they qualify.
        self._nodie_forget_words([data.start_time])
        tool = self.tool_executing
        decision = gate.hold(data.text, data.start_time, self._nodie_media_playing(), tool=tool)
        if decision == 'hold':
            return
        if decision == 'merge':
            spoken = self._nodie_last_spoken()
            await self._nodie_merge(self.chatbot.chat_history[spoken]['content'] if spoken is not None else '')
        else:
            logger.info('STT-based interruption')
            await self.interrupt_bot()
        for text, start_time in gate.release():
            await self._nodie_user_word(stt, text, start_time)
        return
    gate.release()  # words held over a reply that ended without them qualifying are dropped
    await self._nodie_user_word(stt, data.text, data.start_time)

async def _nodie_end_turn(self):
    message = self.chatbot.chat_history[-1] if self.chatbot.chat_history else None
    if not message or message.get('role') != 'user' or not isinstance(message.get('content'), str):
        await self._generate_response()
        return
    gate = self._nodie_gate
    accept, metrics = gate.end_turn(message['content'], self._nodie_media_playing())
    if accept:
        if gate.confirmed_text:
            # "It is for you" just after she kept silent: answer the request she dropped (held in memory only).
            history = self.chatbot.chat_history
            history.insert(len(history) - 1, {'role': 'user', 'content': gate.confirmed_text})
            gate.confirmed_text = None
        if gate.answer_text is not None:
            # A long merged "fragment" was TV: answer the original only, forget the fragment's words
            # for speaker attribution, and tell the client to keep only the original's words.
            message['content'] = gate.answer_text
            self._nodie_forget_words(gate.dropped)
            await self.output_queue.put(ora.NodieTrim(keep=gate.answer_keep))
        await self._generate_response()
        return
    # Dropped silently: never sent to the model, and the open user message is emptied.
    logger.info('Unaddressed speech dropped by the audio gate')
    message['content'] = ''
    self._nodie_forget_words(gate.dropped_starts())
    await self._nodie_emit_turn(metrics)

async def _nodie_merge(self, base_text):
    """Abandon the reply that has only just started and continue the user's previous turn."""
    logger.info('Merging follow-on speech into the previous turn')
    if self._clear_queue is not None:
        self._clear_queue()
    self.output_queue = asyncio.Queue()
    await self.output_queue.put((SAMPLE_RATE, np.zeros(SAMPLES_PER_FRAME, dtype=np.float32)))
    await self.output_queue.put(ora.UnmuteInterruptedByVAD())
    # The client keeps the user turn open only if "merged" directly follows the stop event.
    await self._nodie_emit_turn(self._nodie_gate.merged(base_text))
    await self.quest_manager.remove('tts')
    await self.quest_manager.remove('llm')
    self.bot_started_speaking_time = None
    self.tool_executing = False
    self.needs_response_after_tool = False
    history = self.chatbot.chat_history
    if history and history[-1].get('role') == 'assistant':
        history.pop()

async def _nodie_reply_done(self):
    text = self.chatbot.last_message('assistant') or ''
    # The gate also counts replies started vs finished and knows when a tool reply is still due.
    await self._nodie_emit_turn(self._nodie_gate.assistant_finished(text, more_coming=self.needs_response_after_tool))

def _nodie_reply_words(self, llm, messages):
    from unmute.audio_gate import asks_repeat, guard_reply, previous_reply, turn_context
    gate = self._nodie_gate
    self._nodie_silent = False
    spoken = self._nodie_last_spoken()
    spoken_text = self.chatbot.chat_history[spoken]['content'] if spoken is not None else ''
    if gate.pending is not None:
        messages = turn_context(messages, self._nodie_media_playing(), gate.address_kind(), getattr(self, '_nodie_local_time', None))
    def repeated(attempt):
        logger.info('Repeated reply suppressed before speech')
    def silent():
        self._nodie_silent = True
    return guard_reply(lambda m: rechunk_to_words(llm.chat_completion(m)), messages,
                       previous_reply(self.chatbot.chat_history, INTERRUPTION_CHAR), repeated, silent,
                       allow_silence=gate.silence_allowed(),
                       allow_clarify=gate.may_clarify(),
                       allow_repeat=asks_repeat(spoken_text))

async def _nodie_silence(self):
    """The model replied <silent>: speak nothing, keep no reply, and drop the user's words."""
    self._nodie_silent = False
    logger.info('Reply suppressed: speech was not for Nodie')
    await self.quest_manager.remove('tts')
    history = self.chatbot.chat_history
    if history and history[-1].get('role') == 'assistant':
        history.pop()
    metrics = self._nodie_gate.silenced()
    if metrics is not None:
        spoken = self._nodie_last_spoken()
        if spoken is not None:
            self._nodie_gate.remember_silenced(history[spoken]['content'])
            history[spoken]['content'] = ''
        self._nodie_forget_words(self._nodie_gate.dropped_starts())
    # Leave the conversation waiting for the user (an empty user message ends the history).
    if not history or history[-1].get('role') != 'user' or history[-1].get('content') != '':
        history.append({'role': 'user', 'content': ''})
    await self._nodie_emit_turn(metrics)
    await self.output_queue.put(ora.ResponseAudioDone())
''')

ast.fix_missing_locations(tree)
(root / 'openai_realtime_api_events.py').write_text(events, encoding='utf-8')
(root / 'unmute_handler.py').write_text(ast.unparse(tree) + '\n', encoding='utf-8')
print('Prepared the audio gate: addressed turns, hardened interruption, turn merging and repeat guard.')
