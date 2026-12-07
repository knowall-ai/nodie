/** Bounded neural video segments with synchronized audio and interruption cancellation. */
class StreamingLipSync {
    /** Initialize bounded audio and video queues for one renderer. */
    constructor(renderer) { this.renderer = renderer; this.generation = 0; this.samples = []; this.length = 0; this.jobs = []; this.ready = []; this.failed = false; this.sources = new Set(); this.firstSegment=true; this.available=true; }
    /**
     * MuseTalk loaded or not (main loads it on demand, lib/lip-sync-residency.js). Not loaded: speech is
     * still scheduled here, at once and without the video buffer, no video is requested and her face
     * keeps its idle animation. Once loaded, the next segments of the same reply get video.
     */
    setAvailable(available) { this.available=available!==false; }
    /** Report whether avatar rendering is enabled and a transport is available. */
    enabled() { return this.renderer.state.avatarEnabled && Boolean(window.nodie?.renderLipSegment); }
    /** Collect decoded speech into short neural-rendering segments. */
    push(frame, rate) {
        if (!this.enabled()) return;
        if (!Number.isInteger(rate) || rate < 8000 || rate > 96000 || !(frame instanceof Float32Array) || !frame.length) return;
        if (this.closing) {
            const generation = this.generation;
            this.closing.then(() => { if (generation === this.generation) this.push(frame, rate); });
            return;
        }
        if (this.rate !== rate) { if(this.length)this.flush(); this.pastPCM=null; }
        this.rate = rate;
        if(this.available)this.renderer.state.avatarManager?.idle?.prepareSpeech();
        clearTimeout(this.flushTimer);
        const generation = this.generation, limit = Math.floor(rate * .64);
        this.collecting=true;
        for (let offset = 0; offset < frame.length && generation === this.generation;) {
            const count = Math.min(limit - this.length, frame.length - offset);
            this.samples.push(frame.slice(offset, offset + count)); this.length += count; offset += count;
            if (this.length === limit) this.flush();
        }
        this.collecting=false;this.renderNext();
        if (this.length) this.flushTimer = setTimeout(() => this.flush(), 150);
    }
    /** Queue PCM immediately and prepare the corresponding video job. */
    flush() {
        clearTimeout(this.flushTimer);
        if (!this.length) return;
        const rate = this.rate, length = this.length;
        const frames = this.samples; this.samples = []; this.length = 0;
        const count = Math.ceil(Math.max(length / rate, .12) * 25) * rate / 25;
        const audio = new Uint8Array(44 + Math.ceil(count) * 2), view = new DataView(audio.buffer);
        const text = (at, value) => { for (let i=0;i<value.length;i++) audio[at+i]=value.charCodeAt(i); };
        text(0,'RIFF'); view.setUint32(4,audio.length-8,true); text(8,'WAVE'); text(12,'fmt '); view.setUint32(16,16,true); view.setUint16(20,1,true); view.setUint16(22,1,true); view.setUint32(24,rate,true); view.setUint32(28,rate*2,true); view.setUint16(32,2,true); view.setUint16(34,16,true); text(36,'data'); view.setUint32(40,audio.length-44,true);
        let at=44; for(const frame of frames) for(const sample of frame) { view.setInt16(at, Math.round(Math.max(-1,Math.min(1,Number.isFinite(sample)?sample:0))*32767), true); at+=2; }
        if (this.jobs.length + this.ready.length > 48) { this.cancel(); this.renderer.showNotification('Speech buffer limit reached. Please try a shorter reply.', 'error'); return; }
        const past=this.pastPCM || new Uint8Array();
        const job = {audio, samplesLength: length, past};
        const history=new Uint8Array(past.length+length*2);
        history.set(past);history.set(audio.subarray(44,44+length*2),past.length);
        // Keep eight complete video frames of past speech, never another response.
        const frameBytes=rate/25*2;
        const keep=rate%25===0?Math.floor(Math.min(history.length,rate*.32*2)/frameBytes)*frameBytes:0;
        this.pastPCM=history.slice(history.length-keep);
        try { this.scheduleAudio(job, this.generation); }
        catch { this.cancel(); this.renderer.showNotification('Speech playback failed.', 'error'); return; }
        this.jobs.push(job); if(!this.collecting)this.renderNext();
    }
    /** Dispose a preloaded/active clip exactly once, including cancelled queues. */
    disposeVideo(job) {
        if(!job)return;
        if(job.player){job.player.onerror=null;job.player.pause();job.player.removeAttribute('src');job.player.load();job.player=null;}
        if(job.url){URL.revokeObjectURL(job.url);job.url=null;}
    }
    /** Render video serially without blocking audio scheduling. */
    async renderNext() {
        if(this.rendering || !this.jobs.length || this.ready.length >= 2) return;
        if(this.retryAt>Date.now()) {
            if(!this.retryTimer)this.retryTimer=setTimeout(()=>{this.retryTimer=null;this.renderNext();},this.retryAt-Date.now());
            return;
        }
        // Do not spend GPU time on frames that cannot arrive before their audio ends.
        let job;
        while(this.jobs.length){
            const candidate=this.jobs.shift();
            if(!candidate.ended && this.context && candidate.until-this.context.currentTime>(this.renderSeconds || .45)+.04){job=candidate;break;}
            this.disposeVideo(candidate);this.renderSeconds=Math.max(.05,(this.renderSeconds||.45)*.85);
        }
        if(!job)return;
        const generation=this.generation, token=this.rendering={},started=Date.now();
        try {
            if(this.enabled() && this.available) {
                const {audio,trim}=this.contextAudio(job);
                job.video=await window.nodie.renderLipSegment(audio,trim);
            }
        } catch {
            if(generation===this.generation) {
                this.retryAt=Date.now()+500;
                if(!this.failureReported){this.failureReported=true;this.renderer.showNotification('Lip sync is catching up; audio continues.','info');}
            }
        }
        if(generation!==this.generation || this.rendering!==token)return;
        this.rendering=null;
        if(job.video){this.renderSeconds=Math.max(.05,Math.min(2.5,Math.max((this.renderSeconds||0)*.8,(Date.now()-started)/1000)));this.failureReported=false;}
        if(job.video && !job.ended && this.context && this.context.currentTime<job.until){this.ready.push(job);}
        this.playNext();this.renderNext();
    }
    /** Preserve neighbouring phonemes while rendering only this clip's frames. */
    contextAudio(job) {
        const rate=new DataView(job.audio.buffer).getUint32(24,true);
        if (rate % 25 !== 0) return {audio:job.audio};
        const next=this.jobs[0];
        let future;
        if(next) future=new DataView(next.audio.buffer).getUint32(24,true)===rate ? next.audio.subarray(44,44+rate*.16*2) : new Uint8Array();
        else if(this.rate!==rate) future=new Uint8Array();
        else {
            const length=Math.min(this.length,Math.floor(rate*.16));
            future=new Uint8Array(length*2);const view=new DataView(future.buffer);let at=0;
            for(const frame of this.samples) for(const sample of frame){
                if(at>=length)break;
                view.setInt16(at++*2,Math.round(Math.max(-1,Math.min(1,Number.isFinite(sample)?sample:0))*32767),true);
            }
        }
        const past=job.past || new Uint8Array();
        if(past.length+job.audio.length+future.length>44+rate*1.3*2)return {audio:job.audio};
        const audio=new Uint8Array(past.length+job.audio.length+future.length);
        audio.set(job.audio.subarray(0,44));audio.set(past,44);
        audio.set(job.audio.subarray(44),44+past.length);audio.set(future,44+past.length+job.audio.length-44);
        const view=new DataView(audio.buffer);view.setUint32(4,audio.length-8,true);view.setUint32(40,audio.length-44,true);
        return {audio,trim:{startFrame:past.length/(rate/25*2),frameCount:Math.round((job.audio.length-44)/(rate/25*2))}};
    }
    /** The first video needs 750 ms to render; audio alone needs only a short jitter buffer. */
    lead() { return this.available ? .75 : .25; }
    /** Schedule speech on a continuous clock with a fixed initial video buffer. */
    scheduleAudio(job, generation) {
        if (!this.context) {
            this.context = new AudioContext(); this.gain = this.context.createGain();
            this.gain.gain.value = this.renderer.state.speakerMuted ? 0 : 1;
            this.gain.connect(this.context.destination); this.nextStart = this.context.currentTime + this.lead();
            this.context.resume().catch(() => { if (generation === this.generation) this.cancel(); });
        }
        if(this.firstSegment) { this.nextStart=Math.max(this.nextStart,this.context.currentTime+this.lead());this.firstSegment=false; }
        const view = new DataView(job.audio.buffer), count=job.samplesLength ?? (job.audio.length-44)/2;
        const buffer=this.context.createBuffer(1,count,view.getUint32(24,true));
        const samples=buffer.getChannelData(0);
        for(let i=0;i<count;i++) samples[i]=view.getInt16(44+i*2,true)/32768;
        const source=job.source=this.context.createBufferSource(); source.buffer=buffer; source.connect(this.gain);
        job.at=Math.max(this.context.currentTime+.1,this.nextStart); this.nextStart=job.until=job.at+buffer.duration;
        this.sources.add(source);
        source.onended=()=>{
            job.ended=true;this.sources.delete(source);source.disconnect();
            if(generation!==this.generation) return;
            // The last audio may have no video (expired render or decoder failure).
            if(!this.sources.size) this.release(false);
            else if(this.activeJob===job) this.release();
            this.ready=this.ready.filter(item=>{if(item.ended){this.disposeVideo(item);return false;}return true;});this.playNext();this.renderNext();
        };
        source.start(job.at);
    }
    /** Present ready video against its existing audio playback deadline. */
    async playNext() {
        if(this.activeJob) return;
        this.ready=this.ready.filter(job=>{if(job.ended || !this.context || this.context.currentTime>=job.until){this.disposeVideo(job);return false;}return true;});
        if(!this.ready.length) return;
        clearTimeout(this.gapTimer);
        const generation=this.generation, job=this.activeJob=this.ready.shift(); this.renderNext();
        this.renderer.state.avatarManager?.idle?.prepareSpeech();
        const video=job.video && this.enabled() ? document.getElementById('avatar-video') : null;
        if(!video) return; // Audio is scheduled independently and never waits for video decoding.
        const player=this.player=job.player=video;
        job.url=URL.createObjectURL(new Blob([job.video],{type:'video/mp4'}));player.src=job.url;player.loop=false;player.muted=true;player.playbackRate=1;player.load();
        if(this.renderer.state.avatarManager?.idle) player.style.opacity='0';
        const fail=()=>{ if(generation===this.generation && this.player===player) this.renderer.state.avatarManager?.setSpeechVideo(false); };
        player.onerror=fail;
        this.videoTimer=setTimeout(async()=>{
            if(generation!==this.generation || this.player!==player || this.activeJob!==job || job.ended) return;
            if (this.context.currentTime >= job.until) { this.release(); this.playNext(); return; }
            // A late video catches up to the independent audio clock; it never delays speech.
            const offset=Math.max(0,this.context.currentTime-job.at);
            if(offset>=.04)player.currentTime=offset;
            this.renderer.state.avatarManager?.setSpeechVideo(true);
            try {
                await player.play();
                if(generation!==this.generation || this.player!==player || this.activeJob!==job || job.ended)return;
                // Decoder startup advances the audio clock after the initial seek.
                const elapsed=this.context.currentTime-job.at;
                if(elapsed>=job.until-job.at){this.release();this.playNext();return;}
                // Seeking again stalls decoding; gently catch up against the audio clock.
                const synchronize=()=>{
                    if(generation!==this.generation || this.player!==player || this.activeJob!==job || job.ended)return;
                    const drift=this.context.currentTime-job.at-player.currentTime;
                    player.playbackRate=Math.max(.9,Math.min(1.3,1+drift*4));
                    this.syncTimer=setTimeout(synchronize,40);
                };
                synchronize();
                this.renderer.state.avatarManager?.idle?.revealSpeech(player);
            } catch {fail();}
        },Math.max(0,(job.at-this.context.currentTime)*1000));
    }
    /** Release the active video and its object URL. */
    release(continuing = [...this.sources].some(source => source !== this.activeJob?.source)) {
        this.renderer.state.avatarManager?.idle?.holdSpeech(this.player, continuing);
        clearTimeout(this.videoTimer);clearTimeout(this.syncTimer);
        this.disposeVideo(this.activeJob);this.activeJob=null;this.player=null;
        this.renderer.state.avatarManager?.setSpeechVideo(false);
        clearTimeout(this.gapTimer);
        if(continuing)this.gapTimer=setTimeout(()=>{if(!this.player)this.renderer.state.avatarManager?.idle?.holdSpeech(null,false);},250);
    }
    /** Permit video rendering again after a previous response failed. */
    beginResponse() { this.renderSeconds=Math.min(this.renderSeconds||.45,.6);this.pastPCM=null; this.failureReported=false; this.firstSegment=true; }
    /** Apply the speaker preference to independently scheduled PCM. */
    setMuted(muted) { if(this.gain) this.gain.gain.value=muted?0:1; }
    /** Invalidate pending work and stop all audio and video immediately. */
    cancel() {
        ++this.generation;this.pastPCM=null;clearTimeout(this.flushTimer);clearTimeout(this.retryTimer);this.retryTimer=null;this.retryAt=0;
        for(const job of this.ready)this.disposeVideo(job);
        this.samples=[];this.length=0;this.jobs=[];this.ready=[];this.rendering=null;this.release(false);
        for(const source of this.sources) {source.onended=null;try{source.stop();}catch{}source.disconnect();}
        this.sources.clear();this.gain?.disconnect();this.gain=null;
        const context = this.context; this.nextStart=0;
        window.nodie?.cancelLipSync?.().catch(()=>{});
        if (this.closing) return this.closing;
        let timer;
        const close = Promise.resolve().then(() => context?.close()).catch(() => {});
        const closing = this.closing = Promise.race([close, new Promise(resolve => { timer = setTimeout(resolve, 500); })]).finally(() => {
            clearTimeout(timer);
            if (this.context === context) this.context = null;
            if (this.closing === closing) this.closing = null;
        });
        return closing;
    }
}
if(typeof window!=='undefined') window.StreamingLipSync=StreamingLipSync;
if(typeof module!=='undefined') module.exports={StreamingLipSync};
