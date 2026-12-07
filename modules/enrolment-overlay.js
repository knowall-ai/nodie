/**
 * Guided face + voice enrolment, full screen over the avatar and driven by the remote
 * (arrows, OK, Back). The steps and words come from modules/enrolment-flow.js; the main process
 * (lib/enrolment.js) analyses frames and clips and keeps the samples, so this window only ever
 * receives guidance ("move closer", 2 of 4). Back at any step closes the guide and discards
 * everything; nothing is saved before the final OK on the name.
 *
 * While the guide is open the conversation is paused: Nodie's replies are dropped (renderer.js
 * and local-voice-session.js ask `active`) and, on the name step, the microphone transcript is
 * read here as the answer to "What should I call you?".
 *
 * A redo (Settings → People → "Redo face" / "Redo voice") opens with `{ person }`: the same consent
 * and capture screens for that one half, then the new samples replace the person's old ones. Back
 * before the save keeps the old ones.
 *
 * Left alone, the guide closes itself: 90 seconds with no key press, no face in view and no
 * speech heard discards everything and gives the screen back (the main process has its own timer).
 */
class EnrolmentOverlay {
    constructor(renderer, { api = window.nodie, flow = window.NodieEnrolmentFlow } = {}) {
        Object.assign(this, { renderer, api, flow });
        this.state = null; this.generation = 0;
        this.onKey = event => this.key(event);
    }
    /** Someone is here (a key, a face in view, speech): restart the 90-second walk-away clock. */
    touch() {
        clearTimeout(this.idleTimer);
        if (!this.active) return;
        this.idleTimer = setTimeout(() => {
            // A save in flight finishes first; the done screen has its own, shorter timer.
            if (this.state?.step === 'saving') this.touch(); else this.close();
        }, EnrolmentOverlay.IDLE_MS);
        this.idleTimer?.unref?.(); // Node (tests) only: never hold the process open
    }
    get active() { return Boolean(this.state); }
    get available() { return typeof this.api?.enrolBegin === 'function'; }

    // ---- small DOM helpers -------------------------------------------------------------
    el(tag, props = {}, ...children) {
        const node = document.createElement(tag);
        for (const [key, value] of Object.entries(props)) {
            if (key === 'class') node.className = value;
            else if (key === 'text') node.textContent = value;
            else if (key === 'onclick') node.addEventListener('click', value);
            else if (value !== null && value !== undefined && value !== false) node.setAttribute(key, value === true ? '' : value);
        }
        node.append(...children.flat().filter(Boolean));
        return node;
    }
    /** Static, trusted markup only (icons and rings); names and transcripts always use textContent. */
    svg(markup, className) { const box = this.el('span', { class: className, 'aria-hidden': 'true' }); box.innerHTML = markup; return box; }
    button(text, onclick, primary = false) { return this.el('button', { type: 'button', class: primary ? 'enrol-button enrol-primary' : 'enrol-button', text, onclick }); }
    /** A progress ring of `count` arcs; arcs before `filled` are lit and the next one pulses. */
    ring(count) {
        const gap = count > 1 ? 2.2 : 0, arc = 100 / count - gap;
        const arcs = Array.from({ length: count }, (_, i) => `<circle class="enrol-arc" cx="100" cy="100" r="95" pathLength="100" stroke-dasharray="${arc} ${100 - arc}" stroke-dashoffset="${-(i * 100 / count + gap / 2)}"/>`).join('');
        return this.svg(`<svg viewBox="0 0 200 200"><circle class="enrol-track" cx="100" cy="100" r="95"/>${arcs}</svg><svg class="enrol-sweep" viewBox="0 0 200 200"><circle cx="100" cy="100" r="95" pathLength="100" stroke-dasharray="9 91"/></svg><svg class="enrol-tick" viewBox="0 0 200 200"><path d="M62 104l26 26 52-56" pathLength="100"/></svg>`, 'enrol-ring');
    }
    setRing(filled) {
        const arcs = this.root?.querySelectorAll('.enrol-arc, .enrol-pip') || [];
        arcs.forEach((arc, i) => { arc.classList.toggle('on', i < filled); arc.classList.toggle('next', i === filled); });
    }

    // ---- lifecycle ----------------------------------------------------------------------
    /** The presence gate (renderer.js): false while Nodie is off screen. */
    mayCapture(kind) { return this.renderer?.mayCapture?.(kind, 'enrolment') !== false; }
    /** @param options.person  a person-link id: learn `mode` ('face' or 'voice') again for them */
    async open(mode = 'both', { person = null } = {}) {
        if (this.active || !this.available) return false;
        if (!this.mayCapture('camera') || !this.mayCapture('mic')) return false;
        const generation = ++this.generation;
        this.state = this.flow.create(mode, { redo: typeof person === 'string' }); this.session = null; this.saved = false;
        this.returnFocus = document.activeElement;
        this.root = this.el('div', { id: 'enrolment', tabindex: '-1', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Learn a face and voice' });
        this.trailNode = this.el('ol', { class: 'enrol-trail' });
        this.stage = this.el('div', { class: 'enrol-stage' });
        this.hints = this.el('p', { class: 'enrol-hints' });
        this.root.append(this.trailNode, this.stage, this.hints);
        document.body.append(this.root);
        // The remote reaches only the guide: everything behind it is inert until it closes.
        this.inerted = [...document.body.children].filter(node => node !== this.root && node.tagName !== 'SCRIPT' && !node.inert);
        for (const node of this.inerted) node.inert = true;
        document.addEventListener('keydown', this.onKey, true);
        document.body.classList.add('enrolling');
        this.stopWindowWatch = this.api.onWindowMode?.(mode => { if (this.forcedFullscreen && this.active && !mode.fullscreen && !mode.tv) { this.forcedFullscreen = false; this.close(); } });
        this.stopExpiry = this.api.onEnrolmentExpired?.(() => this.close());
        // Nodie stops talking: a reply must not carry on over the consent screen.
        try {
            void this.renderer?.stopPlayback?.();
            const local = this.renderer?.localVoice;
            // Local voice mode: end the reply as if it had finished, so listening resumes.
            if (local?.player) { local.releasePlayback(); local.state = 'idle'; local.status(''); local.resumeListening(); }
        } catch { /* nothing was playing */ }
        this.render();
        // The floating avatar is far too small for the guide: borrow the screen, then give it back.
        if (!document.body.classList.contains('fullscreen') && this.api.windowAction) {
            let borrowed = false;
            try { await this.api.windowAction('fullscreen'); borrowed = true; } catch { /* stay as we are */ }
            // Back was pressed while the window was growing: close() has run, so undo the borrow here.
            if (generation !== this.generation) { if (borrowed && !this.active) this.api.windowAction('restore').catch(() => {}); return false; }
            this.forcedFullscreen = borrowed;
        }
        try {
            const session = await (this.state.redo ? this.api.enrolBegin(mode, person) : this.api.enrolBegin(mode));
            // Closed while this was in flight: close()'s cancel ran first, so drop the session it missed.
            if (generation !== this.generation) { if (!this.active) this.api.enrolCancel?.().catch(() => {}); return false; }
            this.session = session;
            // A redo already knows who this is: the stored name, from main.
            if (this.state.redo) this.state = { ...this.state, name: session?.redo?.name || null };
            this.render();
        } catch {
            if (generation !== this.generation) return false;
            this.problem('Nodie can’t learn faces or voices on this computer right now.', []);
        }
        return true;
    }
    close() {
        if (!this.active) return;
        const finished = this.saved;
        ++this.generation; this.leaveStep(); clearTimeout(this.closeTimer); clearTimeout(this.idleTimer);
        this.stopExpiry?.(); this.stopExpiry = null;
        this.stopPrivateCamera(); this.privateStarting = null;
        this.state = null; this.session = null;
        document.removeEventListener('keydown', this.onKey, true);
        this.stopWindowWatch?.(); this.stopWindowWatch = null;
        for (const node of this.inerted || []) node.inert = false;
        this.root?.remove(); this.root = null;
        document.body.classList.remove('enrolling');
        this.api.enrolCancel?.().catch(() => {});
        if (this.forcedFullscreen) { this.forcedFullscreen = false; this.api.windowAction?.('restore').catch(() => {}); }
        if (this.returnFocus?.isConnected) this.returnFocus.focus({ preventScroll: true });
        if (!finished) this.renderer?.showNotification?.('Stopped. Nothing was saved.', 'info');
    }
    go(event, detail) {
        if (!this.active) return;
        const next = this.flow.transition(this.state, event, detail);
        if (next === this.state) return;
        this.leaveStep();
        this.state = next;
        if (next.step === 'closed') this.close(); else this.render();
    }
    leaveStep() {
        clearInterval(this.frameTimer); this.frameTimer = null;
        clearTimeout(this.clipTimer); clearTimeout(this.advanceTimer);
        cancelAnimationFrame(this.levelFrame);
        if (this.recorder && this.recorder.state !== 'inactive') { this.recorder.onstop = null; try { this.recorder.stop(); } catch {} }
        this.recorder = null;
        this.micStream?.getTracks().forEach(track => track.stop()); this.micStream = null;
        this.audioContext?.close().catch(() => {}); this.audioContext = null;
        if (this.video) { this.video.pause(); this.video.srcObject = null; this.video = null; }
        if (this.state?.step === 'face') this.stopPrivateCamera();
        this.heardText = '';
    }
    stopPrivateCamera() { this.privateCamera?.getTracks().forEach(track => track.stop()); this.privateCamera = null; }
    key(event) {
        if (!this.active || event.ctrlKey || event.altKey || event.metaKey) return;
        this.touch();
        const typing = event.target?.matches?.('input');
        if (event.key === 'Escape' || event.key === 'BrowserBack') {
            event.preventDefault(); event.stopPropagation();
            if (!event.repeat) this.go('back');
        } else if (typing && event.key === 'Enter') {
            event.preventDefault(); event.stopPropagation();
            if (!event.repeat) this.submitTyped();
        } else if (typing && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            // A text box must not trap the remote: Up goes to the name choices, Down to the buttons.
            event.preventDefault(); event.stopPropagation();
            (event.key === 'ArrowUp' && this.chips?.querySelector('button') || this.root.querySelector('.enrol-actions:not(.enrol-chips) button:not([hidden])'))?.focus();
        } else if (event.key === 'ArrowUp' && this.typed && !this.typed.hidden && this.typed.isConnected && event.target?.closest?.('.enrol-actions:not(.enrol-chips)')) {
            // ...and Up from the buttons returns to it (the shared remote navigation only knows buttons).
            event.preventDefault(); event.stopPropagation();
            this.typed.focus();
        }
    }
    /**
     * Focus the step's safe choice. A step with none (looking, listening) focuses the guide itself,
     * so a reflex OK does nothing and Stop takes a deliberate arrow press first.
     */
    focusFirst() { (this.stage.querySelector('.enrol-primary') || (this.capturing ? this.root : this.stage.querySelector('button:not([hidden])')) || this.root).focus({ preventScroll: true }); }

    // ---- rendering ----------------------------------------------------------------------
    render() {
        const { step } = this.state, order = this.flow.trail(this.state);
        // Steps after the last one in the trail (a redo has no name step) show the whole trail done.
        const found = order.findIndex(([id]) => id === (['confirm', 'replace', 'saving', 'done'].includes(step) ? 'name' : step));
        const index = found >= 0 ? found : ['saving', 'done'].includes(step) ? order.length : 0;
        this.capturing = false; this.touch(); delete this.root.dataset.view;
        this.root.dataset.step = step;
        this.trailNode.replaceChildren(...order.map(([id, label], i) => this.el('li', { class: step === 'done' || i < index ? 'done' : i === index ? 'current' : '', 'aria-current': i === index && step !== 'done' ? 'step' : null }, this.el('span', { class: 'enrol-trail-dot', text: step === 'done' || i < index ? '✓' : String(i + 1) }), label)));
        this.hints.replaceChildren(...(step === 'saving' ? [] : [this.el('span', { class: 'enrol-key', text: 'OK' }), 'Choose', this.el('span', { class: 'enrol-key', text: '◀ ▶' }), 'Move', this.el('span', { class: 'enrol-key', text: 'Back' }), step === 'done' ? 'Close' : 'Stop — nothing is saved']));
        this.stage.replaceChildren();
        this[`show${step[0].toUpperCase()}${step.slice(1)}`]();
        this.focusFirst();
    }
    layout(visual, ...content) { this.stage.append(this.el('div', { class: 'enrol-visual' }, visual), this.el('div', { class: 'enrol-copy' }, ...content)); }
    actions(...buttons) { return this.el('div', { class: 'enrol-actions' }, ...buttons); }
    /** A plain message with a way on (skip, when something else can still be learned) and a way out. */
    problem(message, extra = []) {
        this.leaveStep(); this.capturing = false; delete this.root.dataset.view;
        const skippable = this.session && this.flow.canSkip(this.state), kind = this.state.step;
        this.stage.replaceChildren();
        this.layout(this.el('div', { class: 'enrol-disc enrol-disc-off' }, this.svg(EnrolmentOverlay.ICONS.alert, 'enrol-glyph')),
            this.el('h1', { text: 'That didn’t work' }), this.el('p', { class: 'enrol-lead', text: message }),
            this.actions(...extra, skippable ? this.button(kind === 'face' ? 'Skip my face' : 'Skip my voice', () => this.skip(kind), !extra.length) : null, this.button('Close', () => this.go('back'), !extra.length && !skippable)));
        this.focusFirst();
    }
    async skip(kind) {
        try { await this.api.enrolSkip(this.session.token, kind); this.go('skip'); }
        catch { this.go('back'); }
    }

    showConsent() {
        if (this.state.redo) return this.showRedoConsent();
        const { want } = this.state, s = this.session;
        const what = want.face && want.voice ? 'your face and your voice' : want.face ? 'your face' : 'your voice';
        const off = s ? [want.face && !s.faceEnabled ? 'face' : null, want.voice && !s.voiceEnabled ? 'voice' : null].filter(Boolean) : [];
        const row = (icon, title, text) => this.el('li', {}, this.svg(EnrolmentOverlay.ICONS[icon], 'enrol-row-icon'), this.el('div', {}, this.el('strong', { text: title }), this.el('span', { text })));
        this.layout(
            this.el('div', { class: 'enrol-disc enrol-disc-hello' }, this.svg(EnrolmentOverlay.ICONS.shield, 'enrol-glyph'), this.ring(1)),
            this.el('h1', { text: 'Shall I learn who you are?' }),
            this.el('p', { class: 'enrol-lead', text: `I’ll learn ${what}, so I know who I’m talking to. It takes about a minute.` }),
            this.el('ul', { class: 'enrol-rows' },
                row('numbers', 'What I keep', 'A few numbers that describe you. No photos, no recordings.'),
                row('home', 'Where it stays', 'Only on this computer. Nothing is sent anywhere.'),
                row('undo', 'Changing your mind', 'Press Back any time and nothing is kept. Forget someone later in Settings.')),
            off.length ? this.el('p', { class: 'enrol-note', text: `${off.join(' and ')[0].toUpperCase()}${off.join(' and ').slice(1)} recognition is off just now. Finishing switches it on.` }) : null,
            this.actions(this.el('button', { type: 'button', class: 'enrol-button enrol-primary', text: s ? 'Yes, start' : 'Getting ready…', disabled: !s, onclick: () => this.consent() }), this.button('Not now', () => this.go('back'))));
        this.setRing(0);
    }
    /** Redo: the same privacy promises, and plainly what changes: the old face (or voice) is replaced. */
    showRedoConsent() {
        const s = this.session, kind = this.redoKind(), name = this.state.name;
        const row = (icon, title, text) => this.el('li', {}, this.svg(EnrolmentOverlay.ICONS[icon], 'enrol-row-icon'), this.el('div', {}, this.el('strong', { text: title }), this.el('span', { text })));
        const off = s && !(kind === 'face' ? s.faceEnabled : s.voiceEnabled);
        this.layout(
            this.el('div', { class: 'enrol-disc enrol-disc-hello' }, this.svg(EnrolmentOverlay.ICONS.shield, 'enrol-glyph'), this.ring(1)),
            name ? this.el('h1', {}, `Learn `, this.el('em', { text: name }), `’s ${kind} again?`) : this.el('h1', { text: `Learn this ${kind} again?` }),
            this.el('p', { class: 'enrol-lead', text: `I’ll learn ${name ? `${name}’s` : 'the'} ${kind} afresh and replace the one I have. It takes about a minute.` }),
            this.el('ul', { class: 'enrol-rows' },
                row('numbers', 'What I keep', 'A few numbers that describe you. No photos, no recordings.'),
                row('home', 'Where it stays', 'Only on this computer. Nothing is sent anywhere.'),
                row('undo', 'Changing your mind', `Press Back any time and the ${kind} I have now is kept.`)),
            off ? this.el('p', { class: 'enrol-note', text: `${kind === 'face' ? 'Face' : 'Voice'} recognition is off just now. Finishing switches it on.` }) : null,
            this.actions(this.el('button', { type: 'button', class: 'enrol-button enrol-primary', text: s ? 'Yes, start' : 'Getting ready…', disabled: !s, onclick: () => this.consent() }), this.button('Not now', () => this.go('back'))));
        this.setRing(0);
    }
    redoKind() { return this.state?.want?.face ? 'face' : 'voice'; }
    async consent() {
        try { await this.api.enrolConsent(this.session.token); this.go('start'); }
        catch { this.problem('Nodie can’t learn faces or voices on this computer right now.'); }
    }

    // ---- face ---------------------------------------------------------------------------
    showFace() {
        const shared = this.renderer?.controls?.cameraSource;
        // An already-on camera is shared; otherwise ask before opening one just for this step.
        if (shared?.active && shared.stream) this.showFaceLive(shared.stream);
        else this.cameraOff();
    }
    cameraOff() {
        this.stage.replaceChildren();
        this.layout(this.el('div', { class: 'enrol-disc enrol-disc-off' }, this.svg(EnrolmentOverlay.ICONS.cameraOff, 'enrol-glyph')),
            this.el('h1', { text: 'The camera is off' }),
            this.el('p', { class: 'enrol-lead', text: 'I need the camera for a moment to learn your face. It switches off again when this step is finished.' }),
            this.actions(this.button('Turn the camera on', () => this.privateStart(), true), this.flow.canSkip(this.state) ? this.button('Skip my face', () => this.skip('face')) : null, this.button('Stop', () => this.go('back'))));
        this.focusFirst();
    }
    /**
     * A camera stream for this step only: it never feeds scene description or live recognition.
     * One start at a time (a double press or a held OK on the remote starts it once), and any
     * earlier stream and frame timer are stopped before a new one is kept, so close() stops all.
     */
    async privateStart() {
        if (this.privateStarting) return;
        const generation = this.generation;
        if (!this.mayCapture('camera')) { this.close(); return; }
        const starting = this.privateStarting = {};
        try {
            // Native 1080p where the camera offers it (some, like a Kinect v2, offer nothing smaller), so the
            // full-screen self-view is not a 720p picture stretched to the TV. Analysis frames stay small (frame()).
            const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 15, max: 30 } } });
            if (generation !== this.generation || this.state?.step !== 'face' || !this.mayCapture('camera')) { stream.getTracks().forEach(track => track.stop()); return; }
            clearInterval(this.frameTimer); this.frameTimer = null;
            this.stopPrivateCamera();
            this.privateCamera = stream;
            this.stage.replaceChildren(); this.showFaceLive(stream); this.focusFirst();
        } catch {
            if (generation === this.generation) this.problem('The camera could not be opened. Check it is plugged in and not in use by something else.', [this.button('Try again', () => { this.stage.replaceChildren(); this.cameraOff(); }, true)]);
        } finally { if (this.privateStarting === starting) this.privateStarting = null; }
    }
    showFaceLive(stream) {
        const target = this.session.faceTarget;
        this.video = this.el('video', { class: 'enrol-camera', muted: true, playsinline: true, 'aria-hidden': 'true' });
        this.video.muted = true;
        this.guidance = this.el('p', { class: 'enrol-guidance', role: 'status', 'aria-live': 'polite', text: this.flow.faceGuidance(null) });
        this.count = this.el('p', { class: 'enrol-count', text: `0 of ${target}` });
        // The camera takes the whole screen, where Nodie's own picture normally is, with a face-shaped
        // outline over it: white until a usable face is inside it, then green. (A status light, not focus.)
        // Only the <video> is mirrored (enrolment.css), like a mirror; the outline and the direction cue
        // are drawn in screen terms on top, so "your left" is the left of the screen, where the
        // mirrored picture turns. Frames for analysis are drawn from the unflipped video (frame()).
        const poses = Array.isArray(this.session.facePoses) && this.session.facePoses.length === target ? this.session.facePoses : Array.from({ length: target }, () => 'front');
        this.cue = this.svg(EnrolmentOverlay.CUE, 'enrol-cue');
        this.cue.dataset.arrow = 'none'; this.cue.style.setProperty('--reach', '0');
        this.disc = this.el('div', { class: 'enrol-view', 'data-outline': 'neutral' }, this.video, this.svg(EnrolmentOverlay.OUTLINE, 'enrol-outline'), this.cue);
        this.root.dataset.view = 'camera';
        this.lastCaptured = 0; this.holdUntil = 0;
        const tick = pose => { const { arrow, label } = this.flow.poseCue(pose); return this.el('span', { class: 'enrol-pip', 'data-pose': pose }, this.el('span', { class: 'enrol-pip-fill' }), this.el('span', { class: 'enrol-pip-label', text: `${arrow === 'left' ? '← ' : ''}${label}${arrow === 'right' ? ' →' : ''}` }), this.el('span', { class: 'enrol-pip-tick', text: '✓' })); };
        this.stage.append(this.disc, this.el('div', { class: 'enrol-under' },
            this.el('h1', { class: 'enrol-hidden', text: 'Let me see your face' }), this.guidance,
            this.el('div', { class: 'enrol-progress' }, this.el('div', { class: 'enrol-pips', 'aria-hidden': 'true' }, ...poses.map(tick)), this.count),
            this.el('p', { class: 'enrol-small', text: 'Come within about a metre and a half of the camera, with your face inside the outline. I only keep numbers, never the picture.' }),
            this.actions(this.button('Stop', () => this.go('back')))));
        this.setRing(0); this.capturing = true;
        this.startFace(stream);
    }
    startFace(stream) {
        this.video.srcObject = stream;
        this.video.play().catch(() => {});
        this.canvas ||= document.createElement('canvas');
        clearInterval(this.frameTimer);
        this.frameTimer = setInterval(() => { void this.frame(); }, 350);
    }
    async frame() {
        const video = this.video, generation = this.generation;
        if (this.framePending || !video || video.readyState < 2 || !video.videoWidth || this.state?.step !== 'face') return;
        this.framePending = true;
        try {
            // Up to 720p is plenty at enrolment's arm's length (lib/enrolment.js LIMITS are tuned for it).
            const scale = Math.min(1, 1280 / video.videoWidth, 720 / video.videoHeight);
            this.canvas.width = Math.max(1, Math.round(video.videoWidth * scale)); this.canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
            // The frame analysed is the camera's own picture, never the mirrored preview: drawImage reads
            // the video's pixels (CSS transforms on it do not apply) and the transform is reset to identity,
            // so left and right in the landmarks are the camera's (lib/enrolment.js POSE_SIGN relies on it).
            const context = this.canvas.getContext('2d');
            context.setTransform(1, 0, 0, 1, 0, 0);
            context.drawImage(video, 0, 0, this.canvas.width, this.canvas.height);
            let blob = await new Promise(resolve => this.canvas.toBlob(resolve, 'image/jpeg', .82));
            if (blob && blob.size > 500000) blob = await new Promise(resolve => this.canvas.toBlob(resolve, 'image/jpeg', .5));
            if (!blob || blob.size > 500000 || generation !== this.generation) return;
            const reply = await this.api.enrolFaceFrame(this.session.token, new Uint8Array(await blob.arrayBuffer()));
            if (generation === this.generation && this.state?.step === 'face') this.faceReply(reply);
        } catch {
            if (generation === this.generation && this.state?.step === 'face') this.problem('I lost track of this step. Please start again.');
        } finally { this.framePending = false; }
    }
    faceReply(reply) {
        if (reply.state === 'unavailable') return this.problem('Face learning isn’t set up on this computer yet. The installation guide explains how to add it.');
        // A reply still in flight when the step finished must not finish it twice.
        if (reply.state !== 'ready' || this.disc.dataset.state === 'done') return;
        // An empty room is not activity; a face in view is.
        if (reply.code !== 'no-face') this.touch();
        this.setRing(reply.captured);
        this.count.textContent = `${reply.captured} of ${reply.target}`;
        // A new sample: "Got it" stays up for a moment before the next pose is asked for.
        const now = Date.now(), got = reply.captured > (this.lastCaptured ?? 0);
        this.lastCaptured = reply.captured;
        if (got) this.holdUntil = now + EnrolmentOverlay.GOT_IT_MS;
        if (got || now >= (this.holdUntil ?? 0)) this.guidance.textContent = got && !reply.done ? this.flow.FACE_GUIDANCE.captured : this.flow.faceGuidance(reply);
        this.showCue(reply);
        this.disc.dataset.outline = this.flow.outlineState(reply);
        this.disc.dataset.state = ['captured', 'done'].includes(reply.code) ? 'good' : ['no-face', 'multiple', 'different'].includes(reply.code) ? 'wait' : 'look';
        if (reply.done) this.celebrate('That’s your face learned');
    }
    /**
     * The direction cue for the pose being asked for: an arrow and a target on that side of the screen
     * (the person's own left or right), whose ring fills as the head turns towards it (reply.reach).
     * Hidden while the face itself needs sorting out (no face, too far, someone else).
     */
    showCue(reply) {
        const { arrow, label } = this.flow.poseCue(reply.pose);
        const reach = Number.isFinite(reply.reach) ? Math.min(1, Math.max(0, reply.reach)) : 0;
        this.cue.dataset.arrow = arrow || 'none';
        // While "Got it" is up the next pose's cue waits, so the two are never on screen together.
        this.cue.dataset.active = String(Boolean(reply.usable) && !reply.done && Date.now() >= (this.holdUntil ?? 0));
        this.cue.dataset.wrong = String(reply.code === 'wrong-way');
        this.cue.style.setProperty('--reach', reach.toFixed(2));
        for (const text of this.cue.querySelectorAll('.enrol-cue-label')) text.textContent = label;
        // The tick for the pose being asked for fills the same way.
        const current = this.root?.querySelector('.enrol-pip.next');
        this.root?.querySelectorAll('.enrol-pip').forEach(pip => pip.style.setProperty('--reach', pip === current && reply.usable ? reach.toFixed(2) : '0'));
    }
    /** The ring closes and a tick draws itself, then the guide moves on. */
    celebrate(text) {
        clearInterval(this.frameTimer); this.frameTimer = null; clearTimeout(this.clipTimer); clearTimeout(this.advanceTimer);
        this.guidance.textContent = text;
        this.disc.dataset.state = 'done'; if (this.disc.dataset.outline) this.disc.dataset.outline = 'good';
        if (this.cue?.isConnected) this.cue.dataset.active = 'false';
        this.advanceTimer = setTimeout(() => {
            this.go('captured');
            // A redo goes straight from its one capture to the save (the flow is now on 'saving').
            if (this.state?.redo && this.state.step === 'saving') void this.saveRedo();
        }, 1500);
    }

    // ---- voice --------------------------------------------------------------------------
    showVoice() {
        // A muted microphone is opened only on request, like the camera.
        if (this.renderer?.controls?.microphoneOn?.()) this.showVoiceLive(); else this.microphoneOff();
    }
    microphoneOff() {
        this.stage.replaceChildren();
        this.layout(this.el('div', { class: 'enrol-disc enrol-disc-off' }, this.svg(EnrolmentOverlay.ICONS.micOff, 'enrol-glyph')),
            this.el('h1', { text: 'The microphone is off' }),
            this.el('p', { class: 'enrol-lead', text: 'I need the microphone for a moment to learn your voice. It switches off again when this step is finished.' }),
            this.actions(this.button('Turn the microphone on', () => { this.stage.replaceChildren(); this.showVoiceLive(); this.focusFirst(); }, true), this.flow.canSkip(this.state) ? this.button('Skip my voice', () => this.skip('voice')) : null, this.button('Stop', () => this.go('back'))));
        this.focusFirst();
    }
    showVoiceLive() {
        const target = this.session.voiceTarget;
        this.guidance = this.el('p', { class: 'enrol-guidance', role: 'status', 'aria-live': 'polite', text: this.flow.voiceGuidance(null) });
        this.count = this.el('p', { class: 'enrol-count', text: `0 of ${target}` });
        this.phrases = this.el('ol', { class: 'enrol-phrases' }, ...this.flow.PHRASES.map(text => this.el('li', { text })));
        this.disc = this.el('div', { class: 'enrol-disc enrol-disc-voice' }, this.el('span', { class: 'enrol-level', 'aria-hidden': 'true' }), this.el('span', { class: 'enrol-level enrol-level-outer', 'aria-hidden': 'true' }), this.svg(EnrolmentOverlay.ICONS.mic, 'enrol-glyph'), this.ring(target));
        this.layout(this.disc, this.el('h1', { text: 'Now read this aloud' }), this.phrases, this.guidance, this.count,
            this.actions(this.button('Stop', () => this.go('back'))));
        this.setRing(0); this.setPhrase(0); this.capturing = true;
        void this.startVoice();
    }
    setPhrase(index) { [...this.phrases.children].forEach((li, i) => { li.classList.toggle('current', i === index); li.classList.toggle('read', i < index); }); }
    async startVoice() {
        const generation = this.generation;
        if (!this.mayCapture('mic')) { this.close(); return; }
        try {
            // The same microphone and capture settings as conversation, so the learned voice matches what is heard later.
            const audio = { echoCancellation: true, noiseSuppression: false, autoGainControl: true, channelCount: 1 };
            const stream = await (globalThis.NodieMicrophone ? globalThis.NodieMicrophone.open(audio) : navigator.mediaDevices.getUserMedia({ audio, video: false }));
            if (generation !== this.generation || this.state?.step !== 'voice' || !this.mayCapture('mic')) { stream.getTracks().forEach(track => track.stop()); return; }
            // Never two: an earlier stream (a second start) is stopped before this one is kept.
            this.micStream?.getTracks().forEach(track => track.stop());
            this.micStream = stream;
            this.audioContext?.close().catch(() => {});
            this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
            const analyser = this.audioContext.createAnalyser(); analyser.fftSize = 1024;
            this.audioContext.createMediaStreamSource(stream).connect(analyser);
            const samples = new Uint8Array(analyser.fftSize); let level = 0;
            const meter = () => {
                analyser.getByteTimeDomainData(samples);
                let sum = 0; for (const value of samples) sum += (value - 128) ** 2;
                level = Math.max(Math.min(1, Math.sqrt(sum / samples.length) / 40), level * .86);
                this.disc?.style.setProperty('--level', level.toFixed(3));
                this.levelFrame = requestAnimationFrame(meter);
            };
            meter();
            this.record();
        } catch {
            if (generation === this.generation) this.problem('The microphone could not be opened. Check it is plugged in and allowed.');
        }
    }
    /** Back-to-back five-second clips; each is analysed and then dropped. */
    record() {
        if (this.state?.step !== 'voice' || !this.micStream) return;
        const type = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/ogg;codecs=opus';
        const recorder = this.recorder = new MediaRecorder(this.micStream, { mimeType: type, audioBitsPerSecond: 64000 }), chunks = [];
        recorder.ondataavailable = event => { if (event.data?.size) chunks.push(event.data); };
        recorder.onstop = () => { void this.clip(new Blob(chunks, { type })); };
        recorder.start();
        this.clipTimer = setTimeout(() => { if (recorder.state !== 'inactive') recorder.stop(); this.record(); }, 5000);
    }
    async clip(blob) {
        const generation = this.generation;
        if (this.clipPending || this.state?.step !== 'voice' || blob.size < 100 || blob.size > 500000) return;
        this.clipPending = true;
        try {
            const reply = await this.api.enrolVoiceClip(this.session.token, new Uint8Array(await blob.arrayBuffer()));
            if (generation !== this.generation || this.state?.step !== 'voice') return;
            if (reply.state === 'unavailable') return this.problem('Voice learning isn’t running on this computer. The installation guide explains how to start it.');
            if (reply.state !== 'ready' || this.disc.dataset.state === 'done') return;
            // Silence is not activity; a voice is.
            if (reply.code !== 'quiet') this.touch();
            this.setRing(reply.captured); this.setPhrase(Math.min(reply.captured, this.flow.PHRASES.length - 1));
            this.count.textContent = `${reply.captured} of ${reply.target}`;
            this.guidance.textContent = this.flow.voiceGuidance(reply);
            if (reply.done) { cancelAnimationFrame(this.levelFrame); this.disc.style.setProperty('--level', '0'); this.celebrate('That’s your voice learned'); }
        } catch {
            if (generation === this.generation && this.state?.step === 'voice') this.problem('I lost track of this step. Please start again.');
        } finally { this.clipPending = false; }
    }

    // ---- name ---------------------------------------------------------------------------
    showName() {
        const micOn = Boolean(this.renderer?.controls?.microphoneOn?.());
        this.heardText = '';
        this.heard = this.el('p', { class: 'enrol-heard', role: 'status', 'aria-live': 'polite', text: micOn ? 'Say your name' : 'Choose your name' });
        this.chips = this.el('div', { class: 'enrol-actions enrol-chips' });
        this.typed = this.el('input', { type: 'text', class: 'enrol-input', maxlength: '40', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Your name', hidden: true });
        this.typeHint = this.el('p', { class: 'enrol-small', hidden: true, text: 'Type your name, then press OK. With no keyboard to hand, open Sofa’s menu and choose Keyboard while this box is selected.' });
        this.nameNote = this.el('p', { class: 'enrol-small', text: micOn ? 'Just your name is enough, like “Ben”.' : 'The microphone is off, so type your name.' });
        this.layout(this.el('div', { class: 'enrol-disc enrol-disc-name', 'data-listening': String(micOn) }, this.svg(EnrolmentOverlay.ICONS.person, 'enrol-glyph'), this.ring(1)),
            this.el('h1', { text: 'What should I call you?' }), this.heard, this.nameNote, this.chips, this.typed, this.typeHint,
            this.actions(this.typeButton = this.button('Type it instead', () => this.showTyping()), this.button('Stop', () => this.go('back'))));
        this.setRing(0);
        const generation = this.generation;
        this.api.enrolSuggest(this.session.token).then(({ match, names }) => {
            if (generation !== this.generation || this.state?.step !== 'name') return;
            this.knownNames = names;
            const hadFocus = this.stage.contains(document.activeElement) && !this.typed.contains(document.activeElement);
            this.chips.replaceChildren(...names.map(name => this.button(name === match ? `I’m ${name}` : name, () => this.choose(name), name === match)));
            if (match) this.nameNote.textContent = `You look or sound like ${match} to me. Choose a name, or ${micOn ? 'say' : 'type'} a different one.`;
            else if (names.length) this.nameNote.textContent = micOn ? 'Just your name is enough, like “Ben”. Or choose below.' : 'The microphone is off, so pick a name below or type it.';
            // Nothing to say it with and nobody to pick: go straight to typing.
            else if (!micOn) this.showTyping();
            // Only a name these samples match is ever focused for you: OK must never pick someone else's.
            if (hadFocus && match) this.chips.querySelector('.enrol-primary')?.focus({ preventScroll: true });
        }).catch(() => { if (generation === this.generation && this.state?.step === 'name' && !micOn) this.showTyping(); });
    }
    showTyping() { this.typed.hidden = this.typeHint.hidden = false; this.typeButton.hidden = true; if (!this.chips.childElementCount && !this.heardText) this.heard.textContent = 'Type your name'; this.typed.focus(); }
    submitTyped() {
        const name = this.typed?.value.trim();
        if (this.flow.nameOK(name)) void this.choose(name);
        else if (this.heard) this.heard.textContent = 'Type a name first';
    }
    /** A name was given: ask main whether it is already someone, and whether these samples resemble them. */
    async choose(name) {
        if (this.choosing || this.state?.step !== 'name') return;
        const generation = this.generation;
        this.choosing = true;
        try {
            const found = await this.api.enrolCheck(this.session.token, name);
            if (generation === this.generation && this.state?.step === 'name') this.go('name', { name: found.name, known: found.known, mismatch: found.mismatch });
        } catch {
            if (generation === this.generation && this.state?.step === 'name') this.heard.textContent = 'I can’t use that name. Try another';
        } finally { this.choosing = false; }
    }
    /** Microphone transcript while the guide is open (Unmute events); only the name step listens. */
    voiceEvent(data) {
        if (this.state?.step !== 'name') { this.heardText = ''; return; }
        if (data.type === 'conversation.item.input_audio_transcription.delta' && typeof data.delta === 'string') {
            this.touch();
            this.heardText = ((this.heardText || '') + ' ' + data.delta).trim().slice(-200);
            this.heard.textContent = `“${this.heardText}”`;
        } else if (data.type === 'conversation.item.input_audio_transcription.completed') this.hear(data.transcript || this.heardText);
        else if (data.type === 'response.created' && this.heardText) this.hear(this.heardText);
    }
    /** A finished utterance (also called directly by local voice mode). */
    hear(text) {
        if (this.state?.step !== 'name') return;
        this.heardText = '';
        const name = this.flow.nameFromSpeech(text);
        this.touch();
        if (name) void this.choose(name);
        else this.heard.textContent = 'I didn’t catch a name. Say just your name';
    }

    showConfirm() {
        const { name, got, error, known } = this.state;
        const learned = [got.face ? 'face' : null, got.voice ? 'voice' : null].filter(Boolean).join(' and ');
        this.layout(this.el('div', { class: 'enrol-disc enrol-disc-name' }, this.el('span', { class: 'enrol-initial', text: [...name][0].toLocaleUpperCase() }), this.ring(1)),
            this.el('h1', {}, 'Shall I call you ', this.el('em', { text: name }), '?'),
            this.el('p', { class: 'enrol-lead', text: known ? `I already know ${name}, and this matches. I’ll add your ${learned} to what I have for ${name}; nothing is replaced.` : `I’ll remember your ${learned} as ${name}.` }),
            error ? this.el('p', { class: 'enrol-error', role: 'alert', text: error }) : null,
            this.actions(this.button('Yes, save', () => this.save(), true), this.button('Change the name', () => this.go('rename')), this.button('Stop', () => this.go('back'))));
        this.setRing(1);
    }
    /** The name belongs to someone these samples do not resemble. The safe answer has the focus. */
    showReplace() {
        const { name, mismatch, error } = this.state, what = mismatch.join(' and ');
        const verb = mismatch.length === 2 ? 'look or sound' : mismatch[0] === 'face' ? 'look' : 'sound';
        this.layout(this.el('div', { class: 'enrol-disc enrol-disc-off' }, this.svg(EnrolmentOverlay.ICONS.alert, 'enrol-glyph')),
            this.el('h1', {}, 'That doesn’t ', verb, ' like the ', this.el('em', { text: name }), ' I know'),
            this.el('p', { class: 'enrol-lead', text: `If you are someone else, choose a different name. Replacing throws away the ${what} I have for ${name} and keeps yours instead.` }),
            error ? this.el('p', { class: 'enrol-error', role: 'alert', text: error }) : null,
            this.actions(this.button('Change the name', () => this.go('rename'), true), this.button(`Replace ${name}’s ${what}`, () => this.save()), this.button('Stop', () => this.go('back'))));
    }
    async save() {
        const { name } = this.state, token = this.session.token, generation = this.generation;
        this.go('save');
        const replace = this.state?.replace === true;
        try {
            const result = await this.api.enrolCommit(token, name, replace);
            if (generation !== this.generation) return;
            if (result.status === 'mismatch') return this.go('mismatch', result);
            this.saved = true; this.go('saved', result);
        } catch (error) {
            if (generation === this.generation) this.go('failed', String(error?.message || '').replace(/^.*?Error: /, '') || 'That could not be saved.');
        }
    }
    /** Redo: replace the person's samples with the ones just captured. A failure keeps the old ones. */
    async saveRedo() {
        const token = this.session.token, generation = this.generation;
        try {
            const result = await this.api.enrolRedo(token);
            if (generation !== this.generation) return;
            this.saved = true; this.go('saved', result);
        } catch (error) {
            if (generation === this.generation) this.go('failed', String(error?.message || '').replace(/^.*?Error: /, '') || 'That could not be saved.');
        }
    }
    showSaving() {
        this.layout(this.el('div', { class: 'enrol-disc enrol-disc-name', 'data-state': 'saving' }, this.svg(EnrolmentOverlay.ICONS.person, 'enrol-glyph'), this.ring(1)),
            this.el('h1', { text: 'Saving…' }), this.el('p', { class: 'enrol-lead', text: 'One moment.' }));
    }
    showDone() {
        if (this.state.redo) return this.showRedoDone();
        const { result } = this.state, learned = [result.face ? 'face' : null, result.voice ? 'voice' : null].filter(Boolean).join(' and ');
        this.memoryNote = this.el('p', { class: 'enrol-small', text: result.memory ? `I also have memories about someone called ${result.memory}. Is that you?` : '' , hidden: !result.memory });
        this.disc = this.el('div', { class: 'enrol-disc enrol-disc-name', 'data-state': 'done' }, this.ring(1));
        this.layout(this.disc,
            this.el('h1', {}, 'Nice to meet you, ', this.el('em', { text: result.name })),
            this.el('p', { class: 'enrol-lead', text: `I’ll look and listen out for your ${learned}. I can still get it wrong sometimes, so I’ll treat a match as a good guess.` }),
            result.problem ? this.el('p', { class: 'enrol-error', role: 'alert', text: result.problem }) : null,
            this.el('p', { class: 'enrol-small', text: 'To make me forget, open Settings, then Voices or Faces.' }), this.memoryNote,
            this.actions(this.button('Done', () => this.go('back'), true), result.memory ? this.button(`Yes, link my memories`, event => this.linkMemory(event.currentTarget)) : null));
        this.setRing(1);
        this.closeTimer = setTimeout(() => this.close(), 45000);
    }
    /** "Ben's voice updated", or plainly that nothing changed. */
    showRedoDone() {
        const { result, error } = this.state, kind = this.redoKind(), name = result?.name || this.state.name;
        const whose = name ? `${name}’s` : 'The';
        this.disc = this.el('div', { class: result ? 'enrol-disc enrol-disc-name' : 'enrol-disc enrol-disc-off', 'data-state': result ? 'done' : null }, result ? this.ring(1) : this.svg(EnrolmentOverlay.ICONS.alert, 'enrol-glyph'));
        this.layout(this.disc,
            this.el('h1', { text: result ? `${whose} ${kind} updated` : 'Nothing was changed' }),
            this.el('p', { class: 'enrol-lead', text: result ? `I’ll use the new ${kind} from now on; the old one is gone.` : `${whose} ${kind} I had before is kept.` }),
            error ? this.el('p', { class: 'enrol-error', role: 'alert', text: error }) : null,
            result?.problem ? this.el('p', { class: 'enrol-error', role: 'alert', text: result.problem }) : null,
            this.actions(this.button('Done', () => this.go('back'), true)));
        if (result) { this.setRing(1); this.renderer?.showNotification?.(`${whose} ${kind} updated`, 'info'); }
        this.closeTimer = setTimeout(() => this.close(), 45000);
    }
    async linkMemory(button) {
        button.disabled = true;
        try { await this.api.enrolLinkMemory(this.session.token); this.memoryNote.textContent = 'Linked. I’ll use those memories when I think it’s you.'; }
        catch { this.memoryNote.textContent = 'That link could not be made. You can do it in Settings, under People.'; }
        button.remove(); this.focusFirst();
    }
}
EnrolmentOverlay.ICONS = {
    shield: '<svg viewBox="0 0 24 24"><path d="M12 3l7 3v5.5c0 4.4-2.9 7.9-7 9.5-4.1-1.6-7-5.1-7-9.5V6l7-3z"/><path d="M9 12l2.2 2.2L15.2 10"/></svg>',
    numbers: '<svg viewBox="0 0 24 24"><path d="M9 4L7 20M17 4l-2 16M4 9h17M3 15h17"/></svg>',
    home: '<svg viewBox="0 0 24 24"><path d="M4 11l8-7 8 7v8a1 1 0 0 1-1 1h-4v-6h-6v6H5a1 1 0 0 1-1-1v-8z"/></svg>',
    undo: '<svg viewBox="0 0 24 24"><path d="M9 7L4 12l5 5"/><path d="M4 12h10a5 5 0 0 1 0 10h-2"/></svg>',
    micOff: '<svg viewBox="0 0 24 24"><path d="M3 3l18 18M9 9v2a3 3 0 0 0 5 2.2M15 9.500V6a3 3 0 0 0-5.800-1"/><path d="M5.500 11a6.500 6.500 0 0 0 10.500 5M18.500 11c0 .8-.1 1.500-.4 2.200M12 17.500V21"/></svg>',
    mic: '<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>',
    person: '<svg viewBox="0 0 24 24"><circle cx="12" cy="8.5" r="4"/><path d="M4.5 20.5c1-4 4-6 7.5-6s6.500 2 7.500 6"/></svg>',
    cameraOff: '<svg viewBox="0 0 24 24"><path d="M3 3l18 18M10 6h4l1.500 2H19a2 2 0 0 1 2 2v8M17 19H5a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2h1"/><path d="M9.500 12.500a3 3 0 0 0 4 4"/></svg>',
    alert: '<svg viewBox="0 0 24 24"><path d="M12 4l9 16H3L12 4z"/><path d="M12 10v4.500M12 17.500v.01"/></svg>'
};
EnrolmentOverlay.IDLE_MS = 90000;
/** How long "Got it" stays up after a face sample before the next pose is asked for. */
EnrolmentOverlay.GOT_IT_MS = 1100;
// A face shape (wider at the brow, narrower at the chin) in a 1600 by 900 picture, the shade around
// it, and the tick drawn when the step is finished.
EnrolmentOverlay.FACE = 'M800 110C908 110 965 200 965 315C965 455 887 560 800 560C713 560 635 455 635 315C635 200 692 110 800 110Z';
EnrolmentOverlay.OUTLINE = `<svg viewBox="0 0 1600 900" preserveAspectRatio="xMidYMid slice"><path class="enrol-shade" fill-rule="evenodd" d="M-800 -450H2400V1350H-800Z${EnrolmentOverlay.FACE}"/><path class="enrol-face-line" d="${EnrolmentOverlay.FACE}"/><path class="enrol-face-tick" pathLength="100" d="M738 340l46 46 84-92"/></svg>`;
/**
 * The direction cue, in the outline's own 1600x900 frame so it lines up with it: for each side an
 * arrow from beside the face outline out towards a target, the target's progress ring (filled by
 * --reach) and the label under it. Only the side asked for is shown (data-arrow). Screen-left is the
 * person's left as they face the screen; the cue is never mirrored, so the text stays readable.
 */
EnrolmentOverlay.CUE = (() => {
    const side = (name, x, dir) => `<g class="enrol-cue-side enrol-cue-${name}">`
        + `<path class="enrol-cue-arrow" d="M${800 + dir * 210} 335H${x - dir * 150}M${x - dir * 225} 255L${x - dir * 145} 335L${x - dir * 225} 415"/>`
        + `<circle class="enrol-cue-track" cx="${x}" cy="335" r="78"/><circle class="enrol-cue-fill" cx="${x}" cy="335" r="78" pathLength="100" transform="rotate(-90 ${x} 335)"/>`
        + `<circle class="enrol-cue-dot" cx="${x}" cy="335" r="22"/>`
        + `<text class="enrol-cue-label" x="${x}" y="485" text-anchor="middle"></text></g>`;
    return `<svg viewBox="0 0 1600 900" preserveAspectRatio="xMidYMid slice">${side('left', 255, -1)}${side('right', 1345, 1)}</svg>`;
})();
if (typeof window !== 'undefined') {
    window.EnrolmentOverlay = EnrolmentOverlay;
    window.addEventListener('DOMContentLoaded', () => {
        const renderer = window.NodieRenderer;
        if (!renderer || !window.nodie?.enrolBegin) return;
        renderer.enrolment ||= new EnrolmentOverlay(renderer);
        // Settings' "Add a person" button asks the avatar window to start the guide; "Redo face" /
        // "Redo voice" sends { mode, person } for that person only.
        window.nodie.onEnrolmentOpen?.(detail => {
            if (detail && typeof detail === 'object') { if (['face', 'voice'].includes(detail.mode) && typeof detail.person === 'string') void renderer.enrolment.open(detail.mode, { person: detail.person }); return; }
            void renderer.enrolment.open(['face', 'voice', 'both'].includes(detail) ? detail : 'both');
        });
    });
}
if (typeof module !== 'undefined') module.exports = { EnrolmentOverlay };
