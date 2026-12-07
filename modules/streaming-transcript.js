/** Bounded text-only transcript of received STT and spoken-text events. */
class StreamingTranscript {
    constructor(api, onError = () => {}, { wordDeltas = false } = {}) {
        this.wordDeltas = wordDeltas;this.recentTurns=[];
        this.api = api; this.onError = onError; this.queue = Promise.resolve(); this.revision = 0;
    }
    async start() {
        await this.finish();
        try { this.reset(await this.api.transcriptSession()); }
        catch { this.epoch = null; this.onError(); }
    }
    reset({ epoch }) {
        clearTimeout(this.timer); this.turn = null; this.recentTurns=[]; this.epoch = epoch; ++this.revision;
    }
    attribute(words){
        if(!Array.isArray(words))return;
        for(const turn of this.recentTurns){let changed=false;for(const word of turn.words||[]){const match=words.find(w=>w.start===word.start&&w.text===word.text);if(!match||!Number.isFinite(match.end)||match.end<word.start||match.end-word.start>5)continue;word.end=match.end;const possible=match.attribution==='possible-match';word.speaker=possible?match.name||null:null;word.attribution=possible?'possible-match':'unattributed';changed=true;}if(changed&&!(turn===this.turn&&turn.role==='user'))this.save(turn);}
    }
    event(data) {
        // The backend dropped this speech (gate: e.g. TV audio; silent: the model judged it not for
        // her): it is never saved.
        if (data.type === 'nodie.turn' && ['gated', 'silent'].includes(data.outcome)) { this.discard(); return; }
        // A started response may still turn out silent, so the user's words wait for the first
        // spoken word (role change below) or for the response to end.
        if (data.type === 'response.created' && this.turn?.role === 'user') return;
        if (['response.created', 'response.audio.done', 'response.done', 'unmute.interrupted_by_vad'].includes(data.type)) this.finish();
        const role = data.type === 'conversation.item.input_audio_transcription.delta' ? 'user'
            : data.type === 'response.text.delta' ? 'assistant' : null;
        // Ignore internal LLM-ready events: they may never have been spoken.
        if (!role || typeof data.delta !== 'string' || !data.delta || !this.epoch) return;
        if (this.turn?.role !== role) this.finish();
        if (!this.turn && !data.delta.trim()) return;
        if(!this.turn){this.turn={id:crypto.randomUUID(),role,content:''};this.recentTurns.push(this.turn);this.recentTurns=this.recentTurns.slice(-12);}
        if(role==='user'&&Number.isFinite(data.start_time)&&data.start_time>=0){this.turn.words ||= [];if(this.turn.words.length<100)this.turn.words.push({text:data.delta.slice(0,200),start:data.start_time,attribution:'unattributed'});}
        // Unmute emits words; generic streams emit literal fragments.
        // Match upstream Chatbot.add_chat_message_delta only for word events.
        const separator = this.wordDeltas && /\S$/.test(this.turn.content) && /^\S/.test(data.delta) ? ' ' : '';
        this.turn.content = (this.turn.content + separator + data.delta).slice(0, 2000);
        // Spoken replies are checkpointed as they stream; user speech is saved only once she starts
        // answering it (or the response ends), so gated or silenced speech never reaches disk.
        if (role === 'assistant' && !this.timer) this.timer = setTimeout(() => { this.timer = null; this.save(); }, 500);
    }
    save(target=this.turn) {
        if (!target || !this.epoch) return this.queue;
        const turn = { ...target, ...(target.words?{words:target.words.map(w=>({...w}))}:{}) }, epoch = this.epoch, revision = this.revision;
        this.queue = this.queue.then(async () => {
            if (revision !== this.revision) return;
            const result = await this.api.saveTranscript(epoch, turn);
            if (!result.saved && revision === this.revision) this.reset({ epoch: result.epoch });
        }).catch(() => { if (revision === this.revision) this.onError(); });
        return this.queue;
    }
    discard() {
        if (this.turn?.role !== 'user') return;
        clearTimeout(this.timer); this.timer = null;
        const turn = this.turn; this.turn = null; this.recentTurns = this.recentTurns.filter(t => t !== turn);
    }
    finish() {
        clearTimeout(this.timer); this.timer = null;
        const pending = this.save(); this.turn = null; return pending;
    }
}
if (typeof window !== 'undefined') window.StreamingTranscript = StreamingTranscript;
if (typeof module !== 'undefined') module.exports = StreamingTranscript;
