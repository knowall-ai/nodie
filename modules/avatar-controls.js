/**
 * Visible device controls, including the camera preview.
 * The camera runs in one of two ways (cameraAuto):
 *  - switched on by the person (button, remote, shortcut): full vision, as before. Selected frames
 *    go to the conversation model as a scene snapshot, the activity log and curiosity.
 *  - switched on by Nod.ie because she is on screen (modules/camera-default.js): recognition only.
 *    Selected frames go to local face recognition and nowhere else, so her tools stay available.
 */
class AvatarControls {
    static speakerStorageKey = 'nodie.speaker-muted';
    constructor(renderer) {
        this.renderer = renderer;
        this.mic = document.getElementById('control-mic');
        this.speaker = document.getElementById('control-speaker');
        this.camera = document.getElementById('control-camera');
        this.settings = document.getElementById('control-settings');
        if (this.settings && typeof window.nodie?.openSettings === 'function') {
            this.settings.hidden = false;
            this.settings.addEventListener('click', () => window.nodie.openSettings().catch(() => renderer.showNotification('Could not open Settings.', 'error')));
        }
        try { renderer.state.speakerMuted = localStorage.getItem(AvatarControls.speakerStorageKey) === 'true'; } catch { renderer.state.speakerMuted = false; }
        window.nodie?.reportSpeakerMuted?.(renderer.state.speakerMuted);
        this.mic?.addEventListener('click', () => {
            if (renderer.state.isLoading && !this.microphoneOn()) return;
            if (renderer.presenceUserToggle?.('mic')) return;
            const voice = renderer.localVoice;
            if (voice) voice.toggleListening();
            else renderer.toggleMute();
            this.update();
        });
        this.speaker?.addEventListener('click', () => this.setSpeakerMuted(!renderer.state.speakerMuted));
        this.preview = this.camera?.querySelector('video');
        this.cameraAuto = false;
        if (window.VisionCamera && this.preview) {
            if(window.CuriositySession && window.nodie?.claimCuriosity)renderer.curiosity ||= new window.CuriositySession(renderer);
            renderer.visionContext = new window.VisionContext(renderer, window.nodie);
            this.cameraSource = new window.VisionCamera({
                preview: this.preview,
                canAnalyse: () => renderer.visionContext.canAnalyse(),
                wantsFaces: () => typeof window.nodie?.analyseFaces === 'function',
                // Her own camera (recognition only) never builds a scene frame; only the face frame exists.
                wantsScene: () => !this.cameraAuto,
                mayStart: () => renderer.mayCapture?.('camera', 'camera') ?? true,
                onFrame: async frame => {
                    // Recognition only: the frame goes to face recognition alone. No scene snapshot,
                    // no activity-log note and no curiosity, so tools are never paused by it.
                    if (this.cameraAuto && !renderer.visionContext.recognitionFrame()) return;
                    const analysis = this.cameraAuto || !frame.image ? undefined : renderer.visionContext.analyse(frame);
                    if(!this.cameraAuto && frame.image && window.nodie?.journalFrame && !renderer.streamingLips?.sources.size && Date.now()-(renderer.lastUserSpeech||0)>5000){
                        void frame.image.arrayBuffer().then(buffer=>{if(!frame.signal.aborted)return window.nodie.journalFrame(new Uint8Array(buffer),frame.capturedAt);}).then(candidate=>{if(!frame.signal.aborted)return renderer.curiosity?.consider(candidate,frame);}).catch(()=>{});
                    }
                    if (typeof window.nodie?.analyseFaces !== 'function') return analysis;
                    void (async () => {
                    const image = new Uint8Array(await (frame.faceImage || frame.image).arrayBuffer());
                    if (frame.signal.aborted) return;
                    const cancel = () => window.nodie.cancelFaces().catch(() => {});
                    frame.signal.addEventListener('abort', cancel, { once: true });
                    // Recognition shares selected frames but never delays scene description.
                    void window.nodie.analyseFaces(image).then(result=>{if(!frame.signal.aborted)renderer.recognition?.faces(result);}).catch(() => {}).finally(() => frame.signal.removeEventListener('abort', cancel));
                    })().catch(() => {});
                    return analysis;
                },
                onError: message => {
                    // A camera Nod.ie opened by herself that cannot open (none plugged in, in use) is
                    // not retried this visit and does not interrupt with an error; the button shows off.
                    if (this.cameraAuto && !this.cameraSource?.active) { console.warn('📷 Camera on screen: could not be opened'); renderer.cameraDefault?.startFailed(); return; }
                    renderer.showNotification(message, 'error');
                },
                onState: () => { renderer.curiosity?.reset();if(!this.cameraSource?.active){window.nodie?.cancelJournal?.(true).catch(()=>{});renderer.recognition?.faces(null);window.nodie?.cancelFaces?.().catch(()=>{});} renderer.visionContext.setActive(Boolean(this.cameraSource?.active), this.cameraAuto); this.updateCamera(); }
            });
            window.addEventListener('pagehide', () => this.cameraSource.stop());
        }
        this.camera?.addEventListener('click', () => {
            if (!this.cameraSource) return renderer.showNotification('Camera is off. Preview is unavailable.', 'info');
            if (renderer.presenceUserToggle?.('camera')) return;
            const on = !(this.cameraSource.active || this.cameraSource.starting);
            // The person's choice: off stays off until she next comes on screen; on is full vision.
            renderer.cameraDefault?.userSwitched(on);
            if (on) this.startCamera(false);
            else this.cameraSource.stop();
        });
        this.update();
    }
    /** auto: Nod.ie's own on-screen camera (recognition only); otherwise the person's (full vision). */
    startCamera(auto) {
        if (!this.cameraSource || this.cameraSource.active || this.cameraSource.starting) return;
        this.cameraAuto = Boolean(auto);
        void this.cameraSource.start();
    }
    updateCamera() {
        if (!this.camera || !this.preview) return;
        const active = Boolean(this.cameraSource?.active), starting = Boolean(this.cameraSource?.starting);
        this.camera.dataset.on = String(active);
        // The live dot (renderer.css) shows while the camera is open, whichever way it was turned on.
        this.camera.dataset.mode = active || starting ? (this.cameraAuto ? 'faces' : 'vision') : 'off';
        this.camera.setAttribute('aria-pressed', String(active));
        this.camera.setAttribute('aria-busy', String(starting));
        this.camera.setAttribute('aria-label', active ? (this.cameraAuto ? 'Camera on, recognising faces only. Turn camera off' : 'Turn camera preview off') : starting ? 'Cancel opening camera' : 'Turn camera preview on');
        this.camera.title = active && this.cameraAuto ? 'Camera on — recognising faces only (no pictures go to the conversation). Click to turn it off' : active ? (this.renderer.localVoice ? 'Camera preview on — scene analysis requires Unmute voice mode' : (this.renderer.visionContext?.status === 'snapshot' ? 'Camera on — a recent snapshot is available' : 'Camera on — awaiting a camera image')) : starting ? 'Opening camera — click to cancel' : 'Camera off';
        this.preview.hidden = !active;
        this.camera.querySelector('img').src = this.icon(active ? 'camera' : 'camera-off');
        this.camera.querySelector('img').hidden = active;
    }
    setSpeakerMuted(muted) {
        if (typeof muted !== 'boolean') throw new Error('Invalid speaker state');
        const renderer = this.renderer;
        renderer.state.speakerMuted = muted;
        if (renderer.announcements?.player) renderer.announcements.player.muted = muted;
        if (renderer.localVoice?.player) renderer.localVoice.player.muted = muted;
        renderer.state.audioPlayback?.setMuted(muted);
        renderer.streamingLips?.setMuted(muted);
        try { localStorage.setItem(AvatarControls.speakerStorageKey, String(muted)); } catch { /* Still works without persistence. */ }
        window.nodie?.reportSpeakerMuted?.(muted);
        this.update();
    }
    applyVoiceControls(controls) {
        if (!controls || typeof controls !== 'object' || Array.isArray(controls) || Object.keys(controls).some(key => !['microphoneEnabled', 'speakerEnabled'].includes(key)) || (Object.hasOwn(controls, 'microphoneEnabled') && controls.microphoneEnabled !== false) || (Object.hasOwn(controls, 'speakerEnabled') && typeof controls.speakerEnabled !== 'boolean')) throw new Error('Invalid voice controls');
        if (controls.microphoneEnabled === false && this.renderer.localVoice) {
            this.renderer.localVoice.listeningEnabled = false;
            this.renderer.localVoice.releaseMicrophone();
        }
        if (Object.hasOwn(controls, 'speakerEnabled')) this.setSpeakerMuted(!controls.speakerEnabled);
        this.update();
    }
    update() {
        this.updateCamera();
        const state = this.renderer.state;
        const local = this.renderer.localVoice;
        const micOn = this.microphoneOn();
        if (this.mic) {
            this.mic.disabled = state.isLoading && !micOn;
            this.mic.setAttribute('aria-pressed', String(micOn));
            this.mic.dataset.on = String(micOn);
            this.mic.setAttribute('aria-busy', String(local?.state === 'starting'));
            this.mic.setAttribute('aria-label', local?.state === 'starting' ? 'Opening microphone' : micOn ? 'Turn microphone off' : 'Turn microphone on');
            this.mic.title = local?.state === 'starting' ? 'Opening microphone' : micOn ? (local && local.state !== 'recording' ? 'Listening enabled; microphone paused during reply' : 'Listening enabled') : 'Microphone off';
            this.mic.querySelector('img').src = this.icon(micOn ? 'mic' : 'mic-off');
        }
        if (this.speaker) {
            const on = !state.speakerMuted;
            this.speaker.setAttribute('aria-pressed', String(on));
            this.speaker.setAttribute('aria-label', on ? 'Mute Nodie voice' : 'Unmute Nodie voice');
            this.speaker.dataset.on = String(on);
            this.speaker.title = on ? 'Speaker on' : 'Speaker off';
            this.speaker.querySelector('img').src = this.icon(on ? 'volume-2' : 'volume-x');
        }
    }
    microphoneOn() {
        const { localVoice, state } = this.renderer;
        return localVoice ? Boolean(localVoice.listeningEnabled) : Boolean(state.audioCapture && !state.isMuted);
    }
    icon(name) { return `${window.location.pathname.includes('/tests/') ? '../' : './'}assets/icons/lucide/${name}.svg`; }
}
window.AvatarControls = AvatarControls;
