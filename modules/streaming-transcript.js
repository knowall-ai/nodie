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
        if (data.type === 'nodie.turn' && ['gated', 'silent'].includes(data.outcome)) { this.awaitingMerge = false; this.discard(); return; }
        // A reply that has only just started can be abandoned so that more speech joins the same user
        // turn (merge): the stop event is followed by nodie.turn "merged". Until then the unsaved user
        // turn stays open, so a later gate or silence discards all of it.
        if (this.awaitingMerge) {
            this.awaitingMerge = false;
            if (data.type === 'nodie.turn' && data.outcome === 'merged') return;
            this.finish();
        }
        // A merge after her first spoken word: the original user turn is already saved, so the speech
        // that follows is only the fragment; a nodie.trim for this turn discards all of it.
        if (data.type === 'nodie.turn' && data.outcome === 'merged') { this.fragmentNext = this.turn?.role !== 'user'; return; }
        if (data.type === 'response.text.delta') this.fragmentNext = false;
        if (data.type === 'unmute.interrupted_by_vad' && this.turn?.role === 'user') { this.awaitingMerge = true; return; }
        // The backend answers only the first `keep` words of a merged turn (the rest was TV audio).
        if (data.type === 'nodie.trim') { this.trim(data.keep); return; }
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
        if(!this.turn){this.turn={id:crypto.randomUUID(),role,content:''};if(role==='user'&&this.fragmentNext){this.turn.fragment=true;this.fragmentNext=false;}this.recentTurns.push(this.turn);this.recentTurns=this.recentTurns.slice(-12);}
        if(role==='user'&&Number.isFinite(data.start_time)&&data.start_time>=0){this.turn.words ||= [];if(this.turn.words.length<100)this.turn.words.push({text:data.delta.slice(0,200),start:data.start_time,attribution:'unattributed'});}
        // Unmute emits words; generic streams emit literal fragments.
        // Match upstream Chatbot.add_chat_message_delta only for word events.
        const separator = this.wordDeltas && /\S$/.test(this.turn.content) && /^\S/.test(data.delta) ? ' ' : '';
        this.turn.content = (this.turn.content + separator + data.delta).slice(0, 2000);
        if (role === 'user') { this.turn.cuts ||= []; if (this.turn.cuts.length < 400) this.turn.cuts.push(this.turn.content.length); }
        // Spoken replies are checkpointed as they stream; user speech is saved only once she starts
        // answering it (or the response ends), so gated or silenced speech never reaches disk.
        if (role === 'assistant' && !this.timer) this.timer = setTimeout(() => { this.timer = null; this.save(); }, 500);
    }
    save(target=this.turn) {
        if (!target || !this.epoch) return this.queue;
        const { cuts, fragment, ...kept } = target;
        const turn = { ...kept, ...(target.words?{words:target.words.map(w=>({...w}))}:{}) }, epoch = this.epoch, revision = this.revision;
        this.queue = this.queue.then(async () => {
            if (revision !== this.revision) return;
            const result = await this.api.saveTranscript(epoch, turn);
            if (!result.saved && revision === this.revision) this.reset({ epoch: result.epoch });
        }).catch(() => { if (revision === this.revision) this.onError(); });
        return this.queue;
    }
    trim(keep) {
        if (this.turn?.role !== 'user' || !Number.isInteger(keep) || keep < 0) return;
        // Only the fragment of a merged turn is open here (the original was saved): drop all of it.
        if (this.turn.fragment) { this.discard(); return; }
        const cuts = this.turn.cuts || [];
        if (keep >= cuts.length) return;
        if (keep === 0) { this.discard(); return; }
        this.turn.content = this.turn.content.slice(0, cuts[keep - 1]);
        this.turn.cuts = cuts.slice(0, keep);
        if (this.turn.words) this.turn.words = this.turn.words.slice(0, keep);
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
