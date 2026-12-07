/** Her name and how speech-to-text hears it: shared with lib/sofa-screen.js (modules/name-variants.js). */
const NodieNames = (typeof window !== 'undefined' && window.NodieName) || require('./name-variants');
/** Reversible local controls require direct address in the microphone transcript. */
function addressedIntent(text) {
    if(typeof text!=='string' || text.length>1000 || /["“”]/.test(text))return null;
    const address=text.trim().match(NodieNames.ADDRESS);
    if(!address)return null;
    let request=address[1].toLowerCase().replace(/[.!?,]+$/g,'').trim();
    if(/\b(if|when|unless|whether|said|says|say|means|meaning|phrase|command|explain|discuss|imagine)\b/.test(request))return null;
    request=request.replace(/^(?:(?:can|could|would|will) you(?: please)?|please)\s+/,'').replace(/\s+please$/,'');
    if(/^(?:don'?t|do not|never)\s+/.test(request) && !/^(?:don'?t|do not) listen(?: to me)?(?: anymore)?$/.test(request))return null;
    if(/^(?:stop listening|stop listining|(?:don'?t|do not) listen(?: to me)?(?: anymore)?|mute (?:the |your )?mic(?:rophone)?|(?:turn|switch) (?:the |your )?mic(?:rophone)? off|(?:turn|switch) off (?:the |your )?mic(?:rophone)?)$/.test(request))return 'mic-off';
    if(/^(?:mute (?:yourself|the speaker|your speaker)|stop (?:talking|speaking)|be quiet|(?:turn|switch) (?:the |your )?speaker off|(?:turn|switch) off (?:the |your )?speaker)$/.test(request))return 'speaker-off';
    if(/^(?:unmute (?:yourself|the speaker|your speaker)|(?:turn|switch) (?:the |your )?speaker on|(?:turn|switch) on (?:the |your )?speaker)$/.test(request))return 'speaker-on';
    if(/^(?:(?:exit|leave|close|come out of) full ?screen(?: mode)?|(?:go|switch|return) (?:back )?to (?:the )?(?:small|compact|floating|windowed)(?: mode| view| avatar)?|make yourself smaller|shrink yourself)$/.test(request))return 'restore';
    if(/^(?:(?:go|enter|switch to|open in) full ?screen(?: mode)?|(?:maximi[sz]e|expand)(?: yourself)?|fill (?:the |my )?screen|make yourself (?:bigger|full ?screen))$/.test(request))return 'fullscreen';
    if(/^(?:minimi[sz]e(?: yourself)?|hide(?: yourself)?|(?:go|move) (?:to|into) (?:the )?(?:system )?tray)$/.test(request))return 'tray';
    if(/^(?:open|show)(?: me)?(?: (?:your|the))? settings$/.test(request))return 'settings';
    // Guided enrolment: "learn my face", "learn my voice", "learn who I am".
    const learn='(?:add|create|set up|enrol+|register|learn|remember|recogni[sz]e)';
    if(new RegExp(`^(?:${learn} (?:who i am|me|my face and (?:my )?voice|my voice and (?:my )?face|(?:a|another) (?:new )?person|someone new)|get to know me|${learn} (?:what|how) i look and sound(?: like)?)$`).test(request))return 'enrol-both';
    if(new RegExp(`^(?:${learn}(?: (?:a|my|me a))? (?:voice(?: profile)?|speaker profile)|${learn} (?:what i sound like|how i sound))$`).test(request))return 'enrol-voice';
    if(new RegExp(`^(?:${learn}(?: (?:a|my|me a))? face(?: profile)?|${learn} what i look like)$`).test(request))return 'enrol-face';
    if(/^open (?:the )?(?:people|voice|voices)(?: settings)?$/.test(request))return 'settings-voices';
    if(/^open (?:the )?faces?(?: settings)?$/.test(request))return 'settings-faces';
    if(/^(?:open(?: yourself)?|show yourself|come back|reappear|bring yourself back)$/.test(request))return 'show';
    return null;
}
// A speech_started older than this before any words is VAD noise, not this turn's start.
const ONSET_MAX_MS=30000;
class SpokenControls {
    constructor(renderer){this.renderer=renderer;this.text='';this.pendingControl=false;}
    async event(data){
        if(data.type==='nodie.turn'&&['gated','silent'].includes(data.outcome)){this.text='';this.pendingControl=false;this.onsetAt=null;return false;}
        // When this turn's speech began (the one "user started speaking" time): the latest VAD speech_started
        // before its first words, else when the words arrived. Main judges the follow-up window from it.
        // The Unmute adapter can send speech_started after the first words: that turn already has its start
        // (the words' arrival, which is earlier), so a late one is dropped, never left for the next turn.
        if(data.type==='input_audio_buffer.speech_started')this.onsetAt=this.text?null:Date.now();
        if(data.type==='conversation.item.input_audio_transcription.delta'){if(!this.text&&String(data.delta||'').trim()){const onset=this.onsetAt;this.startedAt=Number.isFinite(onset)&&Date.now()-onset<=ONSET_MAX_MS?onset:Date.now();this.onsetAt=null;}this.text=(this.text+' '+(data.delta||'')).trim().slice(-1000);}
        if(data.type==='conversation.item.input_audio_transcription.completed'){const text=data.transcript||this.text;const heard=this.heard();this.text='';this.onsetAt=null;this.pendingControl=await this.accept(text,heard);return this.pendingControl;}
        if(data.type==='response.created'){const text=this.text;const heard=this.heard();this.text='';this.onsetAt=null;const handled=this.pendingControl;this.pendingControl=false;return handled || this.accept(text,heard);}
    }
    /** How long ago this turn's speech began ({ sinceMs }), or undefined if unknown. */
    heard(){const at=this.startedAt;this.startedAt=null;return Number.isFinite(at)?{sinceMs:Math.max(0,Date.now()-at)}:undefined;}
    async accept(text,heard){
        const intent=addressedIntent(text);if(!intent)return await this.settings(text)||await this.photos(text,heard)||this.sofa(text,heard);
        const r=this.renderer;
        if(intent==='speaker-off'||intent==='speaker-on')r.controls.setSpeakerMuted(intent==='speaker-off');
        else if(intent.startsWith('enrol-')){
            // The guide asks for consent on screen before anything is captured.
            if(!r.enrolment?.available)return false;
            void r.enrolment.open(intent.slice('enrol-'.length));
        }
        // Her whole Settings panel goes through main's runner (presence, bring-to-front, the real outcome spoken).
        // Local voice mode: main already ran it in the voice turn (lib/local-voice.js) and the reply is its outcome.
        else if(intent==='settings'&&r.localVoice)return false;
        else if(intent==='settings'&&window.nodie?.settingsVoiceCommand)return this.settings(text);
        else if(intent.startsWith('settings')){
            if(!window.nodie?.openSettings)return false;
            await window.nodie.openSettings(intent==='settings'?null:intent.slice('settings-'.length));
        }
        else if(intent==='mic-off'){
            if(r.localVoice){r.localVoice.listeningEnabled=false;r.localVoice.releaseMicrophone();}
            else {r.state.isMuted=true;r.stopMicrophone();}
            r.controls.update();
        }else if(window.nodie?.windowAction)await window.nodie.windowAction(intent);
        else return false;
        return true;
    }
    /** Both voice modes: "Nodie settings", "close your settings", "open Sofa's settings": main opens or closes the panel and returns the real outcome. */
    async settings(text){
        const parse=(typeof window!=='undefined'&&window.SettingsRequest?.parse)||require('./settings-request').parse;
        // Local voice mode: main's voice turn already ran it (lib/local-voice.js); never twice.
        if(this.renderer.localVoice||typeof window==='undefined'||!window.nodie?.settingsVoiceCommand||!parse(text))return false;
        let result;
        try{result=await window.nodie.settingsVoiceCommand(text);}catch{return false;}
        return this.speak(result);
    }
    /** Unmute mode: an addressed photo request ("Nodie, show photos from last Christmas") is found and shown by main (lib/immich.js). */
    async photos(text,heard){
        const r=this.renderer;
        if(r.localVoice||typeof window==='undefined'||!window.nodie?.photoVoiceCommand||typeof text!=='string'||!text.trim())return false;
        let result;
        try{result=await (heard?window.nodie.photoVoiceCommand(text,heard):window.nodie.photoVoiceCommand(text));}catch{return false;}
        return this.speak(result);
    }
    /** Unmute mode: main parses, gates and runs addressed Sofa screen commands from the real transcript. */
    // Unmute never sends input_audio_transcription.completed, so this runs on response.created: only after
    // #121's audio gate has accepted the turn. With media playing, a name with no pause after it may be gated first.
    async sofa(text,heard){
        const r=this.renderer;
        if(r.localVoice||typeof window==='undefined'||!window.nodie?.sofaVoiceCommand||typeof text!=='string'||!text.trim())return false;
        const result=await (heard?window.nodie.sofaVoiceCommand(text,heard):window.nodie.sofaVoiceCommand(text));
        return this.speak(result);
    }
    speak(result){
        const r=this.renderer;
        if(!result?.handled)return false;
        // The backend's own reply is suppressed (it never saw the result); speak the verified outcome instead.
        if(result.audio?.byteLength)void this.play(result.audio).catch(()=>r.showNotification?.(result.say,['done','ok'].includes(result.status)?'info':'error'));
        else if(result.say)r.showNotification?.(result.say,['done','ok'].includes(result.status)?'info':'error');
        return true;
    }
    play(audio){
        const url=URL.createObjectURL(new Blob([audio],{type:'audio/wav'}));const player=new Audio(url);
        player.muted=Boolean(this.renderer.state?.speakerMuted);
        const release=()=>URL.revokeObjectURL(url);player.onerror=release;
        // Heard to the end: she finished speaking (renderer.herSpeechEnded starts the follow-up window).
        player.onended=()=>{release();this.renderer.herSpeechEnded?.();};
        return Promise.resolve(player.play()).catch(error=>{release();throw error;});
    }
}
/** Unmute-mode prompt note when Sofa's screen can be controlled: the app, not the model, makes screen changes. */
/** Unmute-mode prompt note when photos are set up: the app, not the model, finds and shows them. */
const PHOTOS_NOTE="Photos in this session: you have no photo tool, but family photos can be shown on the TV. When someone addresses you by name and asks to see photos (\"Nodie, show photos from last Christmas\"), the app finds them in the family albums, shows them and speaks the result itself. If a request to show photos reaches you, it was not made: say briefly that you couldn't show them that time and, only if they did not use your name, suggest starting with your name. Never claim photos are showing and never describe photos you have not been given.";
const SOFA_SCREEN_NOTE="TV screen in this session: you have no sofa_screen tool, but screen control is available. When someone addresses you by name and asks to change what the TV shows (open an app or camera, search, picture-in-picture, home, the launcher background), the app makes the change for you from their words and speaks the result itself. If a request to change the screen reaches you, it was not made: say briefly that you couldn't change the screen that time and, only if they did not use your name, suggest \"Nodie, open YouTube\" or Sofa's mic button. Never claim the screen changed. The same goes for going home or back and any other TV or app command with no matching tool: if one reaches you, it was not done, so say so plainly in one short sentence and never add a follow-up question. Commands that do have a tool (such as home control) use it as usual.";
/** Unmute-mode prompt note: the app, not the model, changes the TV's volume (lib/volume.js). */
const VOLUME_NOTE="TV volume in this session: you have no volume tool, but the app changes the TV's volume for you. When someone addresses you by name and asks to turn it up or down, set a level, mute, unmute or check the volume (\"Nodie, turn it up\", \"Nodie, it's too loud\"), the app does it from their words and gives the result itself. If a volume request reaches you, it was not made: say briefly that you couldn't change the volume that time and, only if they did not use your name, suggest \"Nodie, turn it up\" or \"Nodie, set the volume to 30 percent\". Never claim the volume changed.";
if(typeof window!=='undefined'){window.SpokenControls=SpokenControls;window.SofaScreenNote=SOFA_SCREEN_NOTE;window.PhotosNote=PHOTOS_NOTE;window.VolumeNote=VOLUME_NOTE;}
if(typeof module!=='undefined')module.exports={addressedIntent,SpokenControls,SOFA_SCREEN_NOTE,PHOTOS_NOTE,VOLUME_NOTE};
