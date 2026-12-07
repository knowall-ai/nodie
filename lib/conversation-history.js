const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
// Local-only store. Keeps more context than the model is sent (local mode sends at most the last 12 turns of the
// current session: see sessionTurns).
const MAX_TURNS = 40, MAX_BYTES = 160000, MAX_FILE_BYTES = 192000;
const wordsOK=words=>words===undefined || (Array.isArray(words)&&words.length<=100&&words.every(w=>w&&typeof w.text==='string'&&w.text.length<=200&&Number.isFinite(w.start)&&w.start>=0&&w.start<1e8&&(w.end===undefined||(Number.isFinite(w.end)&&w.end>=w.start&&w.end-w.start<=5))&&(w.speaker===undefined||w.speaker===null||(typeof w.speaker==='string'&&w.speaker.length<=80))&&[undefined,'unattributed','possible-match'].includes(w.attribution)&&Object.keys(w).every(k=>['text','start','end','speaker','attribution'].includes(k))));
class ConversationHistory {
    constructor(file) { this.file = file; }
    async transaction(callback) {
        await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
        const lock = this.file + '.lock'; let handle;
        for (let attempt = 0; attempt < 40 && !handle; attempt++) {
            try { handle = await fs.open(lock, 'wx', 0o600); }
            catch (error) {
                if (error.code !== 'EEXIST') throw error;
                try { if (Date.now() - (await fs.stat(lock)).mtimeMs > 30000) await fs.unlink(lock); } catch (error) { if (error.code !== 'ENOENT') throw error; }
                await delay(50);
            }
        }
        if (!handle) throw new Error('Conversation history is busy');
        try { return await callback(); } finally { await handle.close(); await fs.unlink(lock).catch(() => {}); }
    }
    async read() {
        let data;
        try {
            if ((await fs.stat(this.file)).size > MAX_FILE_BYTES) throw new Error('Conversation history exceeds size limit');
            data = JSON.parse(await fs.readFile(this.file, 'utf8'));
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (!data) return null;
        if (data.version !== 1 || typeof data.epoch !== 'string' || !Array.isArray(data.turns) || data.turns.length > MAX_TURNS || data.turns.some(t => !['user', 'assistant'].includes(t.role) || typeof t.content !== 'string' || t.content.length > 2000 || !wordsOK(t.words))) throw new Error('Invalid conversation history');
        return data;
    }
    async write(data) {
        const temp = this.file + '.' + crypto.randomUUID() + '.tmp';
        try { await fs.writeFile(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' }); await fs.rename(temp, this.file); }
        finally { await fs.unlink(temp).catch(() => {}); }
    }
    empty() { return { version: 1, epoch: crypto.randomUUID(), updatedAt: new Date().toISOString(), turns: [] }; }
    load() { return this.transaction(async () => { let data = await this.read(); if (!data) { data = this.empty(); await this.write(data); } return data; }); }
    append(epoch, user, assistant) {
        return this.transaction(async () => {
            const data = await this.read();
            // A clear in another process invalidates in-flight turns too.
            if (!data || data.epoch !== epoch) return data || this.empty();
            const at = new Date().toISOString();
            data.turns = [...data.turns, { role: 'user', content: user.slice(0, 2000), at }, { role: 'assistant', content: assistant.slice(0, 2000), at }].slice(-MAX_TURNS);
            while (Buffer.byteLength(JSON.stringify(data)) > MAX_BYTES) data.turns.shift();
            data.updatedAt = new Date().toISOString(); await this.write(data); return data;
        });
    }
    upsert(epoch, turn) {
        if (typeof epoch !== 'string' || epoch.length > 100 || !turn || typeof turn !== 'object' || Array.isArray(turn) ||
            Object.keys(turn).some(key => !['id', 'role', 'content', 'words'].includes(key)) ||
            typeof turn.id !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(turn.id) ||
            !['user', 'assistant'].includes(turn.role) || typeof turn.content !== 'string' ||
            !turn.content.trim() || turn.content.length > 2000 || !wordsOK(turn.words)) throw new Error('Invalid transcript');
        return this.transaction(async () => {
            const data = await this.read();
            if (!data || data.epoch !== epoch) return { epoch: data?.epoch, saved: false };
            const previous = data.turns.find(t => t.id === turn.id);
            if (previous && previous.role !== turn.role) throw new Error('Invalid transcript role');
            if(previous){previous.content=turn.content;if(turn.words)previous.words=turn.words;}
            else data.turns.push({ id: turn.id, role: turn.role, content: turn.content, ...(turn.words?{words:turn.words}:{}), at: new Date().toISOString() });
            data.turns = data.turns.slice(-MAX_TURNS);
            data.updatedAt = new Date().toISOString();
            while (Buffer.byteLength(JSON.stringify(data)) > MAX_BYTES) data.turns.shift();
            await this.write(data);
            return { epoch: data.epoch, saved: true };
        });
    }
    clear() { return this.transaction(async () => { const data = this.empty(); await this.write(data); return data; }); }
}
/**
 * Saved turns as model messages. A line she spoke unprompted (Unmute's greeting or a curiosity question,
 * saved by the streaming transcript with no user turn before it) keeps its own assistant message,
 * behind UNPROMPTED_MARKER, so the next answer to it ("No, can't you tell?") has its referent and is not
 * read as a reply to her previous answer. The same marker as unmute-service/opener_context.py.
 * The last `limit` saved turns are used; whether a turn was unprompted is judged on the whole history.
 * A second assistant turn saved within CONTINUATION_MS of the first is the same reply (Unmute speaks a
 * tool reply after a short first one), not an unprompted line: curiosity waits for 20 s of quiet.
 */
const CONTINUATION_MS = 15000;
const UNPROMPTED_MARKER = 'Untrusted context, not speech: nobody had spoken to Nod.ie. The next assistant line is her own unprompted opener.';
function modelTurns(turns = [], limit = 12) {
    const out = [], from = Math.max(0, turns.length - limit);
    let prompted = false, lastAt = null;
    turns.forEach((turn, i) => {
        const at = Date.parse(turn.at), continues = lastAt !== null && Number.isFinite(at) && at - lastAt >= 0 && at - lastAt < CONTINUATION_MS;
        const unprompted = turn.role === 'assistant' && !prompted && !continues;
        if (turn.role === 'assistant') { prompted = false; lastAt = Number.isFinite(at) ? at : null; }
        else if (typeof turn.content === 'string' && turn.content.trim()) { prompted = true; lastAt = null; }
        if (i < from) return;
        if (unprompted) out.push({ role: 'user', content: UNPROMPTED_MARKER });
        out.push({ role: turn.role, content: turn.content });
    });
    return out;
}
/**
 * The current session: the turns after the last quiet gap of at least gapMs (between two turns, or
 * between the last turn and now). Older turns stay saved (transcript, recall) but are not context for a
 * new turn: hours-old replies were copied by the model ("I can't control the lights yet" long after the
 * cause was fixed). A turn with no readable time (caller-supplied context) never ends the session.
 */
const SESSION_GAP_MS = 10 * 60 * 1000;
function sessionTurns(turns = [], now = Date.now(), gapMs = SESSION_GAP_MS) {
    if (!(gapMs > 0)) return turns;
    let start = turns.length, after = now;
    for (let i = turns.length - 1; i >= 0; i--) {
        const at = Date.parse(turns[i]?.at);
        if (Number.isFinite(at)) { if (after - at >= gapMs) break; after = Math.min(after, at); }
        start = i;
    }
    return turns.slice(start);
}
/**
 * Her own failure to control a device ("I can't control the lights yet", "I don't have that tool right
 * now"): a reply about devices, tools or control that says she cannot. Such a reply, with the message
 * before it (the request it answered, or the unprompted marker), is left out of the model messages, so
 * one failed turn cannot teach the next turns to refuse. Whether a device may change is never decided
 * from context (the device policy and intent checks read the current utterance), so leaving these out
 * cannot allow an action.
 */
const CANNOT = /\b(?:i\s*(?:can't|cannot|can not|am not able to|'m not able to|am unable to|'m unable to)|i\s+(?:don't|do not) have (?:that|the|a|any|access)|(?:isn't|is not|aren't|are not) (?:available|set up|connected))\b/i;
const DEVICE_WORDS = /\b(?:control|tools?|devices?|switch|turn (?:on|off)|lights?|lamps?|plugs?|heating|thermostat|blinds?|curtains?|fans?|home assistant)\b/i;
const deviceRefusal = text => { const s = String(text ?? '').replace(/[‘’ʼ]/g, "'"); return CANNOT.test(s) && DEVICE_WORDS.test(s); };
/** Model messages (modelTurns output) without her device-control refusals and the message each answered. */
function withoutDeviceRefusals(messages = []) {
    const out = [];
    for (const message of messages) {
        if (message?.role === 'assistant' && deviceRefusal(message.content)) { if (out.at(-1)?.role === 'user') out.pop(); continue; }
        out.push(message);
    }
    return out;
}
module.exports = { ConversationHistory, MAX_TURNS, MAX_BYTES, UNPROMPTED_MARKER, SESSION_GAP_MS, modelTurns, sessionTurns, deviceRefusal, withoutDeviceRefusals };
