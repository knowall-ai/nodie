"""Lightning figures are for the person who asked, once: earlier answers are not re-sent to the model.

The backend keeps every tool result and spoken reply in its chat history and sends recent history
with each new turn. A lightning_summary answer was given only to someone allowed to hear it, so in
every later turn its tool result and the reply that followed are replaced by a placeholder, and a
rule says amounts from earlier turns must not be repeated without a fresh lightning_summary call
(which checks who is asking again). The current turn's own result is kept, so it can be answered.

It runs on the raw chat history, before Unmute's preprocessing merges neighbouring messages of the same
role (a tool call with no text leaves the question and its result side by side), via
opener_context.preprocessed; and again on the merged messages (prepare-backend.py), which then finds
nothing left to remove.
"""
import re

RESULT = 'Untrusted reference data from [TOOL RESULT - lightning.lightning_summary]'
OK = re.compile(r'"status"\s*:\s*"ok"')
RESULT_PLACEHOLDER = RESULT + ': [Lightning node figures from an earlier turn, removed. Call lightning_summary again for any amount.]'
REPLY_PLACEHOLDER = '[Lightning node figures were given here to someone allowed to hear them. They are not repeated: for any amount, call lightning_summary again.]'
RULE = '\nLightning amounts (balances, payments, channel figures) from earlier turns are not in this conversation and must never be repeated, summarised or guessed. For any amount, call lightning_summary again, even for "repeat that"; it decides who may hear it.'

def _genuine(message):
    content = message.get('content')
    return message.get('role') == 'user' and isinstance(content, str) and content.strip() and not content.startswith(('Untrusted ', '[TOOL RESULT'))

def _figures(message):
    content = message.get('content')
    return isinstance(content, str) and content.startswith(RESULT) and bool(OK.search(content))

def lightning_messages(messages):
    """Return messages with earlier Lightning figures replaced; the input list is not changed."""
    if not any(_figures(m) for m in messages):
        return messages
    last_user = max((i for i, m in enumerate(messages) if _genuine(m)), default=-1)
    result = [dict(m) for m in messages]
    redacting = False
    for i, message in enumerate(result):
        if _genuine(message):
            redacting = False
            continue
        if i >= last_user:
            continue
        if _figures(message):
            message['content'] = RESULT_PLACEHOLDER
            redacting = True
        elif redacting and message.get('role') == 'assistant' and isinstance(message.get('content'), str) and message['content'].strip():
            message['content'] = REPLY_PLACEHOLDER
    if result and result[0].get('role') == 'system' and isinstance(result[0].get('content'), str) and RULE not in result[0]['content']:
        result[0]['content'] += RULE
    return result
