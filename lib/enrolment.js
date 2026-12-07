/**
 * Guided face + voice enrolment (main process).
 *
 * One session at a time, bound to an unguessable token. Camera frames and audio clips are analysed
 * in memory only; samples (the face/voice numbers) stay in this process and are never returned to
 * the renderer. Nothing is written, and recognition is not switched on, until commit() after the
 * person has consented on screen, finished at least one capture step and confirmed a name.
 * Cancelling, a new session or three minutes without progress discards every partial sample: a
 * real timer does this even if the window never calls again, and frames of an empty room or
 * clips of silence do not count as progress.
 *
 * A redo (Settings → People → "Redo face" / "Redo voice") is the same session for one capture step
 * and one person already in the person links: no name step, and redo() REPLACES that person's
 * samples instead of commit() adding to them. Until redo() succeeds their old samples are untouched,
 * so Back, a timeout or a failed save keeps what was there.
 */
const crypto = require('node:crypto');
const { MODEL: FACE_MODEL } = require('./face-recognition');
const { MODEL: VOICE_MODEL } = require('./speaker-recognition');

const FACE_TARGET = 4, VOICE_TARGET = 3;
/**
 * Head pose asked for at each face sample, relative to the first ("look at the screen") sample.
 * 'left' and 'right' are always the person's own left and right (the way they turn), never the
 * camera's or the picture's: the on-screen arrow, the words and this check all use the same side.
 */
const POSES = ['front', 'left', 'right', 'front'];
/**
 * Which sign of the measured turn (see headTurn) each pose wants, for a camera that sends a normal
 * (unmirrored) picture, as webcams do. The camera faces the person, so their left is the camera's
 * right: turning to their own left moves the nose towards the right of the raw picture, so the
 * nose-minus-eyes offset grows (+). Their right is the opposite (-). A camera that already sends a
 * mirror image (CAMERA_MIRRORED) flips the picture and so this sign. Pinned by a unit test.
 */
const POSE_SIGN = Object.freeze({ left: 1, right: -1 });
const LIMITS = { minFace: 80, sharpness: 60, sameFace: .35, turnMin: .12, turnMax: .45, frontMax: .1, firstMax: .3, poseWaitMs: 10000, spacingMs: 700, cleanSeconds: 2, audible: .8, sameVoice: .5, idleMs: 180000, failures: 3, starting: 8, dark: 55, flat: 12 };

const unit = (v, length) => Array.isArray(v) && v.length === length && v.every(Number.isFinite) && Math.abs(Math.hypot(...v) - 1) < .02;
const cosine = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
const boxOK = b => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[2] > 0 && b[3] > 0;
const area = f => f.box[2] * f.box[3];
const nameOK = n => typeof n === 'string' && n.trim().length > 0 && n.length <= 80 && !/[\p{Cc}\p{Cf}]/u.test(n);

/**
 * Sideways head turn from YuNet landmarks: nose offset from the eye midpoint, in eye distances, in
 * the picture's own coordinates (x grows to the right of the frame as the camera sent it).
 */
function headTurn(face) {
    const l = face.landmarks;
    if (!Array.isArray(l) || l.length < 6 || !l.slice(0, 6).every(Number.isFinite)) return null;
    const eyes = Math.hypot(l[2] - l[0], l[3] - l[1]);
    return eyes > 1 ? (l[4] - (l[0] + l[2]) / 2) / eyes : null;
}

/**
 * Decide what one analysed frame means for enrolment. Pure: `progress` is the session's face state
 * ({ samples, turn0, steady, poseSince, capturedAt }) and is returned updated, never mutated.
 * @param options.mirrored  the camera itself sends a mirror image, so the turn's sign is flipped
 * @returns {{ code: string, usable?: boolean, reach?: number, progress: object }} code is a guidance
 * key; 'captured' added a sample; usable means a good face is in the outline (only its pose or timing
 * is waited for); reach (0 to 1) is how far the head has come towards the pose asked for, for the
 * on-screen fill. 'wrong-way' means the head turned to the opposite side from the one asked for.
 */
function assessFace(result, progress, now = Date.now(), { mirrored = false } = {}) {
    const keep = extra => ({ ...progress, steady: null, ...extra });
    const faces = (result.faces || []).filter(f => boxOK(f.box)), skipped = (result.skipped || []).filter(f => boxOK(f.box));
    const all = [...faces, ...skipped];
    if (!all.length) return { code: 'no-face', progress: keep() };
    const main = all.reduce((a, b) => area(b) > area(a) ? b : a);
    // People far behind the person enrolling do not block; anyone of comparable size does.
    if (all.some(f => f !== main && area(f) >= .35 * area(main))) return { code: 'multiple', progress: keep() };
    // A badly lit face (dark, or flat with no detail) also looks soft: ask for light, not stillness.
    const dim = (Number.isFinite(main.brightness) && main.brightness < LIMITS.dark) || (Number.isFinite(main.contrast) && main.contrast < LIMITS.flat);
    if (!faces.includes(main)) return { code: main.reason === 'blurry' ? (dim ? 'dark' : 'hold-still') : 'closer', progress: keep() };
    const [x, y, w, h] = main.box, [width, height] = result.size || [];
    if (Math.min(w, h) < LIMITS.minFace) return { code: 'closer', progress: keep() };
    if (width > 0 && height > 0) {
        // The preview circle shows the middle of the picture; the face has to be inside it.
        const cx = (x + w / 2) / width, cy = (y + h / 2) / height;
        if (cx < .3 || cx > .7 || cy < .18 || cy > .82) return { code: 'centre', progress: keep() };
    }
    if (dim) return { code: 'dark', progress: keep() };
    if (Number.isFinite(main.sharpness) && main.sharpness < LIMITS.sharpness) return { code: 'hold-still', progress: keep() };
    const samples = progress.samples;
    if (samples.length && Math.max(...samples.map(s => cosine(s, main.vector))) < LIMITS.sameFace) return { code: 'different', progress: keep() };
    const raw = headTurn(main), want = POSES[samples.length];
    // The turn in the person's own terms: + is towards their left (POSE_SIGN), whatever the camera does.
    const turn = raw === null ? null : mirrored ? -raw : raw;
    let pose = null, reach = null;
    if (turn !== null) {
        const delta = turn - (progress.turn0 ?? 0);
        // How far from "straight" counts as off: the first sample is relative to the screen, later ones to the first.
        const straight = (off, max) => off <= max ? 1 : Math.max(0, 1 - (off - max) / LIMITS.turnMin);
        if (!samples.length) { reach = straight(Math.abs(turn), LIMITS.firstMax); if (Math.abs(turn) > LIMITS.firstMax) pose = 'look-straight'; }
        else if (want === 'front') { reach = straight(Math.abs(delta), LIMITS.frontMax); if (Math.abs(delta) > LIMITS.frontMax) pose = 'look-straight'; }
        else {
            const toward = delta * POSE_SIGN[want];
            reach = Math.min(1, Math.max(0, toward / LIMITS.turnMin));
            if (Math.abs(delta) > LIMITS.turnMax) pose = 'too-far';
            else if (toward <= -LIMITS.turnMin) pose = 'wrong-way';
            else if (toward < LIMITS.turnMin) pose = 'turn';
        }
        reach = Math.round(reach * 100) / 100;
    }
    if (pose) {
        // A camera off to one side, or a stiff neck, must never trap someone on a pose step.
        const poseSince = progress.poseSince ?? now;
        if (now - poseSince < LIMITS.poseWaitMs) return { code: pose, usable: true, reach, progress: keep({ poseSince }) };
    }
    // From here on the face itself is good (one person, close, centred, lit, sharp): `usable`.
    if (now - (progress.capturedAt ?? 0) < LIMITS.spacingMs) return { code: 'hold-still', usable: true, reach, progress: keep() };
    const centre = [x + w / 2, y + h / 2];
    if (!progress.steady || Math.hypot(centre[0] - progress.steady[0], centre[1] - progress.steady[1]) > .2 * w) return { code: 'hold-still', usable: true, reach, progress: { ...progress, steady: centre } };
    return { code: 'captured', usable: true, reach, progress: { ...progress, samples: [...samples, main.vector], turn0: samples.length ? progress.turn0 : turn ?? 0, steady: null, poseSince: null, capturedAt: now } };
}

/** Decide what one diarised clip means for enrolment. Pure, like assessFace. */
function assessVoice(result, progress) {
    const talkers = (result.speakers || []).filter(s => s.cleanSeconds >= LIMITS.audible);
    if (!talkers.length) return { code: 'quiet', progress };
    if (talkers.length > 1) return { code: 'multiple', progress };
    const [speaker] = talkers;
    if (!speaker.embedding || speaker.cleanSeconds < LIMITS.cleanSeconds) return { code: 'short', progress };
    if (progress.samples.length && Math.max(...progress.samples.map(s => cosine(s, speaker.embedding))) < LIMITS.sameVoice) return { code: 'different', progress };
    return { code: 'captured', progress: { ...progress, samples: [...progress.samples, speaker.embedding], seconds: (progress.seconds || 0) + speaker.cleanSeconds } };
}

class Enrolment {
    /**
     * @param faceStore/speakerStore  the recognition stores (identify, enrol, status)
     * @param analyseFace  (jpeg: Uint8Array, signal) => worker result; closeFace() releases the worker
     * @param diarize      (audio: Buffer, signal) => speaker service result
     * @param people       PersonRegistry; memoryOptions() lists Reverie people (may reject)
     * @param serial       runs identity writes one at a time with Settings edits
     * @param lights       optional RoomLights (lib/enrolment-lights.js): turned up for a dark face
     *                     and always put back when the face step ends, however it ends
     * @param cameraMirrored () => true when the camera itself sends a mirror image (CAMERA_MIRRORED):
     *                     the turn's sign is flipped so 'your left' still means the person's left
     * @param log          (event, fields) for the app log: never a name, an id or samples
     */
    constructor({ faceStore, speakerStore, people, analyseFace, closeFace = () => {}, diarize, memoryOptions = async () => [], serial = operation => operation(), record = () => {}, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout, onExpire = () => {}, lights = null, cameraMirrored = () => false, log = () => {} }) {
        Object.assign(this, { faceStore, speakerStore, people, analyseFace, closeFace, diarize, memoryOptions, serial, record, now, setTimer, clearTimer, onExpire, lights, cameraMirrored, log });
        this.session = null;
    }
    /** `progress: false` for calls that prove nothing about a person being there (frames, clips). */
    current(token, { consented = true, progress = true } = {}) {
        const s = this.session;
        if (!s || typeof token !== 'string' || token !== s.token) throw new Error('Enrolment is not active');
        if (this.now() - s.touched > LIMITS.idleMs) { this.expire(); throw new Error('Enrolment timed out'); }
        if (consented && !s.consented) throw new Error('Enrolment needs consent first');
        if (progress) this.touch(s);
        return s;
    }
    /** Someone is still there: restart the idle clock and its timer. */
    touch(s) {
        s.touched = this.now();
        this.clearTimer(this.timer);
        this.timer = this.setTimer(() => { if (this.session === s) this.expire(); }, LIMITS.idleMs);
        this.timer?.unref?.();
    }
    expire() { if (this.cancel().cancelled) { try { this.onExpire(); } catch {} } }
    /**
     * Open a session. Reports whether recognition is already on, for the consent screen.
     * @param options.person  a person-link id: redo `mode` ('face' or 'voice') for that person only.
     *   They must already have that half saved (otherwise Settings offers "Add their …").
     */
    async begin(mode, { person = null } = {}) {
        if (!['face', 'voice', 'both'].includes(mode)) throw new Error('Invalid enrolment mode');
        if (person !== null && (typeof person !== 'string' || mode === 'both')) throw new Error('Invalid enrolment mode');
        this.cancel();
        const [face, voice] = await Promise.all([this.faceStore.status(), this.speakerStore.status()]);
        let redo = null;
        if (person !== null) {
            const found = (await this.people.read()).people.find(p => p.id === person);
            if (!found) throw new Error('That person is no longer saved');
            const saved = (mode === 'face' ? face : voice).profiles, linked = found[mode === 'face' ? 'faces' : 'voices'];
            if (!linked.some(id => saved.some(p => p.id === id))) throw new Error(`${found.name} has no ${mode} saved yet`);
            redo = { person: found.id, kind: mode, name: found.name };
        }
        const session = this.session = { token: crypto.randomUUID(), want: { face: mode !== 'voice', voice: mode !== 'face' }, redo, consented: false, touched: this.now(), controller: new AbortController(), face: { samples: [] }, voice: { samples: [] }, failures: { face: 0, voice: 0, starting: 0 }, busy: {} };
        this.touch(session);
        if (redo) this.log('enrolment.redo-started', { kind: redo.kind });
        // The stored name is shown on the redo screens ("Learn Ben's face again?"); never an id.
        return { token: session.token, want: session.want, redo: redo ? { kind: redo.kind, name: redo.name } : null, faceEnabled: face.enabled, voiceEnabled: voice.enabled, faceTarget: FACE_TARGET, facePoses: [...POSES], voiceTarget: VOICE_TARGET };
    }
    consent(token) { this.current(token, { consented: false }).consented = true; return { consented: true }; }
    cancel() {
        const s = this.session; this.session = null;
        this.clearTimer(this.timer); this.timer = null;
        if (!s) return { cancelled: false };
        s.controller.abort(); s.face.samples = []; s.voice.samples = []; this.endFace(s);
        return { cancelled: true };
    }
    /** The face step is over, however it ended: stop the worker and put the room lights back. */
    endFace(s) {
        this.closeFace();
        if (!s.lit) return;
        s.lit = null;
        // Queued behind any brighten still in flight; restore() never rejects.
        try { void this.lights.restore(); } catch { /* the saved file is put right at the next start */ }
    }
    /** A dark face: turn the room's lights up once, if a room is set up; otherwise just say so. */
    light(s) {
        if (s.lit) return s.lit;
        let available = false;
        try { available = Boolean(this.lights?.available()); } catch { /* treated as not set up */ }
        if (!available) return s.lit = 'none';
        s.lit = 'brightening';
        Promise.resolve().then(() => this.lights.brighten()).then(result => result === 'brightened' ? 'brightened' : 'none', () => 'none').then(result => {
            // The step ended while Home Assistant was answering: endFace() has already queued the restore.
            if (s.lit === 'brightening') s.lit = result;
        });
        return s.lit;
    }
    /** One camera frame. Returns guidance only: never the picture, a box or the face numbers. */
    async faceFrame(token, image) {
        const s = this.current(token, { progress: false });
        if (!s.want.face) throw new Error('Face enrolment was not requested');
        if (!(image instanceof Uint8Array) || image.length < 100 || image.length > 512000) throw new Error('Invalid face frame');
        // usable: a good face is in the outline. reach: 0-1 towards the pose asked for (null: not measured). lights: 'brightening' | 'brightened' | 'none' once a dark face was seen.
        const reply = (state, code, usable = false, reach = null) => ({ state, code, usable, reach, lights: s.lit ?? null, captured: s.face.samples.length, target: FACE_TARGET, pose: POSES[Math.min(s.face.samples.length, FACE_TARGET - 1)], done: s.face.samples.length >= FACE_TARGET });
        if (s.face.samples.length >= FACE_TARGET) return reply('ready', 'done');
        if (s.busy.face) return reply('busy', null);
        s.busy.face = true;
        try {
            const result = await this.analyseFace(image, s.controller.signal);
            if (this.session !== s) throw new Error('Enrolment is not active');
            if (result?.model !== FACE_MODEL || !Array.isArray(result.faces) || result.faces.length > 8 || result.faces.some(f => !unit(f.vector, 128)) || (result.skipped !== undefined && (!Array.isArray(result.skipped) || result.skipped.length > 8))) throw new Error('Invalid face result');
            s.failures.face = 0;
            const { code, usable, reach, progress } = assessFace(result, s.face, this.now(), { mirrored: this.cameraMirrored() === true });
            s.face = progress;
            if (code === 'dark') this.light(s);
            // An empty room is not activity; a face in view is.
            if (code !== 'no-face') this.touch(s);
            if (s.face.samples.length >= FACE_TARGET) this.endFace(s);
            return reply('ready', code, Boolean(usable), Number.isFinite(reach) ? reach : null);
        } catch (error) {
            if (this.session !== s) throw error;
            if (++s.failures.face < LIMITS.failures) return reply('busy', null);
            this.endFace(s);
            return reply('unavailable', null);
        } finally { s.busy.face = false; }
    }
    /** One short microphone clip (Ogg/WebM/WAV). Returns guidance only. */
    async voiceClip(token, audio) {
        const s = this.current(token, { progress: false });
        if (!s.want.voice) throw new Error('Voice enrolment was not requested');
        if (!(audio instanceof Uint8Array) || audio.byteLength < 100 || audio.byteLength > 512000) throw new Error('Invalid voice clip');
        const reply = (state, code) => ({ state, code, captured: s.voice.samples.length, target: VOICE_TARGET, done: s.voice.samples.length >= VOICE_TARGET });
        if (s.voice.samples.length >= VOICE_TARGET) return reply('ready', 'done');
        if (s.busy.voice) return reply('busy', null);
        s.busy.voice = true;
        try {
            let result;
            try { result = await this.diarize(Buffer.from(audio), s.controller.signal); }
            catch (error) {
                if (this.session !== s) throw error;
                // 422: the service could not use this recording (silence, too short): keep going.
                if (error.status === 422) { s.failures.voice = 0; return reply('ready', 'quiet'); }
                throw error;
            }
            if (this.session !== s) throw new Error('Enrolment is not active');
            if (result?.model !== VOICE_MODEL || !Array.isArray(result.speakers) || result.speakers.length > 8 || result.speakers.some(p => !Number.isFinite(p.cleanSeconds) || p.cleanSeconds < 0 || p.cleanSeconds > 30 || (p.embedding !== null && !unit(p.embedding, 512)))) throw new Error('Invalid diarisation result');
            s.failures.voice = 0;
            const { code, progress } = assessVoice(result, s.voice);
            s.voice = progress; s.failures.starting = 0;
            if (code !== 'quiet') this.touch(s);
            return reply('ready', code);
        } catch (error) {
            if (this.session !== s) throw error;
            // A refused loopback connection means the service is not running: say so at once.
            // Busy replies and timeouts get a few more clips first.
            // 503 is "busy or still warming up" (the service restarts its worker after a timeout):
            // that gets far more patience than timeouts and bad replies.
            if (error.status === 503) return reply(++s.failures.starting >= LIMITS.starting ? 'unavailable' : 'busy', null);
            const transient = Number.isInteger(error.status) || ['TimeoutError', 'AbortError'].includes(error.name) || error.message === 'Invalid diarisation result';
            return reply(!transient || ++s.failures.voice >= LIMITS.failures ? 'unavailable' : 'busy', null);
        } finally { s.busy.voice = false; }
    }
    /** Leave a capture step out (camera or helper unavailable). Its partial samples are discarded. */
    skip(token, kind) {
        const s = this.current(token);
        if (!['face', 'voice'].includes(kind)) throw new Error('Invalid enrolment step');
        s.want[kind] = false; s[kind] = { samples: [] };
        if (kind === 'face') this.endFace(s);
        if (!s.want.face && !s.want.voice) throw new Error('Nothing left to learn');
        return { want: s.want };
    }
    complete(s) { return { face: s.want.face && s.face.samples.length >= FACE_TARGET, voice: s.want.voice && s.voice.samples.length >= VOICE_TARGET }; }
    /** Names for the "What should I call you?" step: a likely match first, then people already known. */
    async suggest(token) {
        const s = this.current(token), done = this.complete(s);
        const [byFace, byVoice, faces, voices, registry] = await Promise.all([
            done.face ? this.faceStore.identify(s.face.samples).catch(() => null) : null,
            done.voice ? this.speakerStore.identify(s.voice.samples).catch(() => null) : null,
            this.faceStore.status(), this.speakerStore.status(), this.people.read().catch(() => ({ people: [] }))]);
        const names = new Map();
        for (const name of [byFace, byVoice, ...registry.people.map(p => p.name), ...faces.profiles.map(p => p.name), ...voices.profiles.map(p => p.name)])
            if (nameOK(name) && !names.has(name.trim().toLocaleLowerCase())) names.set(name.trim().toLocaleLowerCase(), name.trim());
        return { match: byFace || byVoice || null, names: [...names.values()].slice(0, 8) };
    }
    /**
     * What saving under this name would do: `known` if a profile already carries it, and `mismatch`
     * listing the halves ('face', 'voice') whose new samples do not resemble that profile. Reads only.
     */
    async check(token, name) {
        const s = this.current(token);
        if (!nameOK(name)) throw new Error('Invalid name');
        return this.compare(s, name);
    }
    async compare(s, name) {
        const done = this.complete(s);
        const [face, voice] = await Promise.all([done.face ? this.faceStore.check(s.face.samples, name) : null, done.voice ? this.speakerStore.check(s.voice.samples, name) : null]);
        const mismatch = [face?.known && !face.resembles ? 'face' : null, voice?.known && !voice.resembles ? 'voice' : null].filter(Boolean);
        // The spelling already stored wins: "ben" never renames Ben.
        return { name: face?.known ? face.name : voice?.known ? voice.name : name.trim(), known: Boolean(face?.known || voice?.known), mismatch };
    }
    /**
     * Save what was captured under the confirmed name, switch recognition on and link the person.
     * If the name belongs to someone the samples do not resemble, nothing is written and
     * `{ status: 'mismatch' }` is returned, unless `replace` is true: the person was shown
     * "Replace …?" and chose it.
     */
    async commit(token, name, replace = false) {
        const s = this.current(token);
        if (!nameOK(name) || typeof replace !== 'boolean') throw new Error('Invalid name');
        if (s.redo) throw new Error('A redo is saved with redo()');
        const done = this.complete(s);
        if ((s.want.face && !done.face) || (s.want.voice && !done.voice) || (!done.face && !done.voice)) throw new Error('Enrolment is not finished');
        if (s.committing || s.committed) throw new Error('Enrolment is already being saved');
        s.committing = true;
        try {
            return await this.serial(async () => {
                const compared = await this.compare(s, name);
                if (compared.mismatch.length && !replace) return { status: 'mismatch', name: compared.name, mismatch: compared.mismatch };
                const label = compared.name, key = label.toLocaleLowerCase();
                const result = { status: 'saved', name: label, face: null, voice: null, linked: false, memory: null, problem: null };
                const outcome = saved => saved.created ? 'created' : saved.replaced ? 'replaced' : 'updated';
                let faceId = null, voiceId = null;
                if (done.face) { const saved = await this.faceStore.enrol(s.face.samples, label, { replace }); faceId = saved.id; result.face = outcome(saved); this.note('face', label); }
                s.face = { samples: [] };
                if (done.voice) {
                    // The face is already saved if this fails: say so plainly instead of losing both.
                    try { const saved = await this.speakerStore.enrol(s.voice.samples, label, { replace }); voiceId = saved.id; result.voice = outcome(saved); this.note('voice', label); }
                    catch (error) { if (!faceId) throw error; result.problem = `Your voice could not be saved: ${error.message}.`; }
                }
                s.voice = { samples: [] }; s.committed = true;
                try {
                    const [faces, voices] = await Promise.all([this.faceStore.status(), this.speakerStore.status()]);
                    // Learning the other half later under the same confirmed name joins the same person.
                    const sameName = profiles => { const found = profiles.filter(p => p.name && p.name.toLocaleLowerCase() === key); return found.length === 1 ? found[0].id : null; };
                    faceId ??= sameName(faces.profiles); voiceId ??= sameName(voices.profiles);
                    const registry = await this.people.read();
                    const owner = (kind, id) => id ? registry.people.find(p => p[kind].includes(id)) : null;
                    const byFace = owner('faces', faceId), byVoice = owner('voices', voiceId);
                    if (byFace && byVoice && byFace !== byVoice) {
                        // Settings already ties this face and this voice to two different people. Moving
                        // one would silently drop a link (and perhaps a memory), so leave both as they are.
                        result.problem ??= 'Your face and voice are linked to two different people. Put that right in Settings, under People.';
                        return result;
                    }
                    const existing = byFace || byVoice || null;
                    const person = await this.people.save({ id: existing?.id ?? null, name: existing?.name ?? label, faceId, voiceId, memory: existing?.memory ?? null }, { faces: faces.profiles, voices: voices.profiles });
                    result.linked = Boolean(faceId && voiceId);
                    if (!person.memory) {
                        const memories = (await this.memoryOptions().catch(() => [])).filter(m => typeof m?.name === 'string' && m.name.trim().toLocaleLowerCase() === key);
                        // Offered, never applied: equal names alone do not link a memory.
                        if (memories.length === 1) { s.memory = { person: person.id, name: person.name, memory: memories[0] }; result.memory = memories[0].name; }
                    }
                } catch (error) { result.problem ??= 'Saved, but the person link could not be updated; put it right in Settings, under People.'; }
                return result;
            });
        } finally { s.committing = false; }
    }
    /**
     * Save a redo: the person's face (or voice) samples are REPLACED by the ones just captured.
     * Only after a full capture; before this, and if this fails, their old samples are untouched.
     * Profiles of that kind the person no longer needs (they had several) are removed and unlinked.
     */
    async redo(token) {
        const s = this.current(token);
        if (!s.redo) throw new Error('This is not a redo');
        const { kind } = s.redo;
        if (!this.complete(s)[kind]) throw new Error('Enrolment is not finished');
        if (s.committing || s.committed) throw new Error('Enrolment is already being saved');
        s.committing = true;
        try {
            return await this.serial(async () => {
                const person = (await this.people.read()).people.find(p => p.id === s.redo.person);
                if (!person) throw new Error('That person is no longer saved');
                const store = kind === 'face' ? this.faceStore : this.speakerStore, links = kind === 'face' ? 'faces' : 'voices';
                const saved = await store.redo(person[links], s[kind].samples);
                s[kind] = { samples: [] }; s.committed = true;
                // A profile the replace removed must not stay linked; the kept one stays this person's.
                let problem = null;
                for (const id of saved.dropped) { try { await this.people.unlink(links, id); } catch { problem = 'Saved, but an old link could not be tidied; check Settings, under People.'; } }
                this.log('enrolment.redo-saved', { kind, removed: saved.dropped.length });
                return { status: 'saved', kind, name: person.name, problem };
            });
        } catch (error) {
            this.log('enrolment.redo-failed', { kind });
            throw error;
        } finally { s.committing = false; }
    }
    note(source, subject) { try { this.record({ source, kind: 'name-confirmed', subject, uncertain: false }); } catch {} }
    /** The explicit "also link the memory called …" confirmation offered after commit. */
    async linkMemory(token) {
        const s = this.current(token), offer = s.memory;
        if (!offer) throw new Error('No memory link was offered');
        s.memory = null;
        return this.serial(async () => {
            const [faces, voices] = await Promise.all([this.faceStore.status(), this.speakerStore.status()]);
            await this.people.save({ id: offer.person, name: offer.name, faceId: null, voiceId: null, memory: offer.memory }, { faces: faces.profiles, voices: voices.profiles });
            return { linked: true, memory: offer.memory.name };
        });
    }
}
module.exports = { Enrolment, assessFace, assessVoice, headTurn, FACE_TARGET, VOICE_TARGET, POSES, POSE_SIGN, LIMITS };
