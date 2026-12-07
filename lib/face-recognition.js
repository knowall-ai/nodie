const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {FaceWorker}=require('./face-worker');
const PRUNED=Symbol('pruned');
const { ConversationHistory } = require('./conversation-history');
const MODEL = require('../recognition/face-models.json').files['face_recognition_sface_2021dec.onnx'].sha256;
const vectorOK = v => Array.isArray(v) && v.length === 128 && v.every(Number.isFinite) && Math.abs(Math.hypot(...v) - 1) < .02;
const nameOK = n => n === null || (typeof n === 'string' && n.trim().length > 0 && n.length <= 80 && !/[\x00-\x1f\x7f]/.test(n));
const cosine = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
/** Keep `limit` samples that differ most: the first (newest), then whichever is least like those kept. */
function spread(vectors, limit, similarity = cosine) {
    const kept = vectors.slice(0, 1), rest = vectors.slice(1);
    while (kept.length < limit && rest.length) {
        let best = 0, bestScore = Infinity;
        rest.forEach((v, i) => { const score = Math.max(...kept.map(k => similarity(k, v))); if (score < bestScore) { bestScore = score; best = i; } });
        kept.push(...rest.splice(best, 1));
    }
    return kept;
}
/** recognition/face_frame.py's usable-face gate, mirrored here only to word the debug line. */
const GATE = { score: .9, minFace: 64, sharpness: 40, dark: 55, flat: 12 };
/**
 * Why a frame produced no usable face, for the debug line only: words and numbers, never a picture
 * or a vector. Looks at the largest rejected detection, else the count of low-score ones.
 */
function noFaceReason(raw) {
    const size = Array.isArray(raw?.size) && raw.size.length === 2 && raw.size.every(Number.isFinite) ? ` in ${raw.size[0]}x${raw.size[1]}` : '';
    const skipped = (Array.isArray(raw?.skipped) ? raw.skipped : []).filter(f => Array.isArray(f?.box) && f.box.length === 4 && f.box.every(Number.isFinite));
    if (skipped.length) {
        const main = skipped.reduce((a, b) => b.box[2] * b.box[3] > a.box[2] * a.box[3] ? b : a), px = Math.round(Math.min(main.box[2], main.box[3]));
        if (main.reason === 'small') return `too small (${px} px face, needs ${GATE.minFace}${size})`;
        if (main.reason === 'blurry') {
            if (main.brightness < GATE.dark || main.contrast < GATE.flat) return `too dark (${px} px face, brightness ${main.brightness ?? '?'}${size})`;
            return `blurry (${px} px face, sharpness ${main.sharpness ?? '?'} < ${GATE.sharpness}${size})`;
        }
        return `rejected (${px} px face${size})`;
    }
    if (Number.isInteger(raw?.weak) && raw.weak > 0) return `low detection score (${raw.weak} below ${GATE.score}${size})`;
    return `no face detected${size}`;
}
/**
 * The kind of a Face debug line, for repeat limiting: "No usable face: too small (31 px …)" and
 * "… (33 px …)" are the same kind (too small), so someone sitting near the limit is not logged every
 * frame. Recognition lines (names, Unknown person) and states are their own kind.
 */
const faceLineKind = text => String(text).replace(/ in \d+x\d+/, '').replace(/\s*\(.*\)\s*$/, '');
class FaceStore extends ConversationHistory {
    empty() { return { version: 1, model: MODEL, epoch: crypto.randomUUID(), enabled: false, profiles: [] }; }
    async read() {
        let d;
        try { if ((await fs.stat(this.file)).size > 512000) throw new Error('Face profiles exceed limit'); d = JSON.parse(await fs.readFile(this.file, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error;const d=this.empty();d[PRUNED]=true;return d; }
        if (d.version !== 1 || d.model !== MODEL || typeof d.epoch !== 'string' || typeof d.enabled !== 'boolean' || !Array.isArray(d.profiles) || d.profiles.length > 32 || d.profiles.some(p => typeof p.id !== 'string' || !/^[a-f0-9-]{36}$/.test(p.id) || !nameOK(p.name) || !Number.isFinite(p.lastSeen) || !Array.isArray(p.vectors) || !p.vectors.length || p.vectors.length > 4 || p.vectors.some(v => !vectorOK(v))) || new Set(d.profiles.map(p => p.id)).size !== d.profiles.length) throw new Error('Invalid face profiles');
        const count=d.profiles.length;d.profiles = d.profiles.filter(p => p.name || Date.now() - p.lastSeen < 7 * 86400000);
        if(count!==d.profiles.length)d[PRUNED]=true;return d;
    }
    async load() { return this.transaction(async () => { const d = await this.read(); if(d[PRUNED])await this.write(d); return d; }); }
    async status() { const d = await this.load(); return { enabled: d.enabled, profiles: d.profiles.map(({ id, name, lastSeen }) => ({ id, name, lastSeen })) }; }
    async configure(enabled) { if (typeof enabled !== 'boolean') throw new Error('Invalid face setting'); return this.mutate(d => { d.enabled = enabled; }); }
    mutate(action) { return this.transaction(async () => { const d = await this.read(); action(d); d.epoch = crypto.randomUUID(); await this.write(d); }); }
    edit(id, name) { if (!nameOK(name)) throw new Error('Invalid face name'); return this.mutate(d => { const p = d.profiles.find(p => p.id === id); if (!p) throw new Error('Face profile no longer exists'); if (name === null) d.profiles = d.profiles.filter(p => p.id !== id); else p.name = name.trim(); }); }
    merge(source, target) { return this.mutate(d => { const a = d.profiles.find(p => p.id === source), b = d.profiles.find(p => p.id === target); if (!a || !b || a === b) throw new Error('Choose two face profiles'); if (a.vectors.length + b.vectors.length > 4) throw new Error('At most four face samples per person'); b.vectors.push(...a.vectors); b.lastSeen = Math.max(a.lastSeen, b.lastSeen); d.profiles = d.profiles.filter(p => p !== a); }); }
    nameObserved(observation,id,name){
        if(typeof name!=='string'||!nameOK(name)||observation?.faces?.length!==1||observation.faces[0].id!==id||observation.faces[0].name)return false;
        return this.transaction(async()=>{const d=await this.read();if(!d.enabled||d.epoch!==observation.epoch)return false;let p=d.profiles.find(p=>p.id===id);if(!p && this.candidateEpoch===d.epoch){p=this.candidates?.find(p=>p.id===id&&Date.now()-p.lastSeen<90000);if(p){if(d.profiles.length>=32)return false;d.profiles.push({...p});p=d.profiles.at(-1);}}if(!p||p.name)return false;p.name=name.trim();await this.write(d);this.candidates=this.candidates?.filter(c=>c.id!==id);return true;});
    }
    /** Guided enrolment: which named profile these samples most resemble, or null. Reads only. */
    async identify(vectors) {
        if (!Array.isArray(vectors) || !vectors.length || vectors.length > 4 || vectors.some(v => !vectorOK(v))) throw new Error('Invalid face samples');
        const d = await this.load();
        const ranked = d.profiles.filter(p => p.name).map(p => ({ p, score: Math.max(...p.vectors.flatMap(v => vectors.map(s => cosine(v, s)))) })).sort((a, b) => b.score - a.score);
        return ranked[0]?.score >= .6 && ranked[0].score - (ranked[1]?.score ?? -1) >= .12 ? ranked[0].p.name : null;
    }
    /** Guided enrolment: is there one profile with this name, and do these samples resemble it? Reads only. */
    async check(vectors, name) {
        if (!Array.isArray(vectors) || !vectors.length || vectors.length > 4 || vectors.some(v => !vectorOK(v))) throw new Error('Invalid face samples');
        if (typeof name !== 'string' || !nameOK(name)) throw new Error('Invalid face name');
        return this.named(await this.load(), vectors, name);
    }
    named(d, vectors, name) {
        const key = name.trim().toLocaleLowerCase(), found = d.profiles.filter(p => p.name && p.name.toLocaleLowerCase() === key);
        if (found.length > 1) throw new Error('More than one face profile has that name; rename one in Settings first');
        const profile = found[0] || null;
        // The live match threshold: below it, this is treated as a different person.
        return { profile, known: Boolean(profile), name: profile?.name ?? name.trim(), resembles: Boolean(profile) && Math.max(...profile.vectors.flatMap(v => vectors.map(s => cosine(v, s)))) >= .6 };
    }
    /**
     * Guided enrolment: save consented samples under a name and turn recognition on.
     * - A profile already carrying the name that these samples resemble is updated: old and new
     *   samples are merged, keeping the four that differ most (newest first). Its spelling stays.
     * - A profile carrying the name that they do NOT resemble is left alone unless `replace` is
     *   true (the person confirmed "replace" on screen); otherwise this rejects with code 'mismatch'.
     * - Otherwise a matching unnamed profile is adopted, or a new one is created.
     * A profile with a different name is never altered.
     */
    async enrol(vectors, name, { replace = false } = {}) {
        if (!Array.isArray(vectors) || !vectors.length || vectors.length > 4 || vectors.some(v => !vectorOK(v))) throw new Error('Invalid face samples');
        if (typeof name !== 'string' || !nameOK(name) || typeof replace !== 'boolean') throw new Error('Invalid face name');
        return this.transaction(async () => {
            const d = await this.read(), { profile, resembles } = this.named(d, vectors, name);
            if (profile && !resembles && !replace) throw Object.assign(new Error('These samples do not resemble the saved face with that name'), { code: 'mismatch' });
            const unnamed = d.profiles.filter(p => !p.name).map(p => ({ p, score: Math.max(...p.vectors.flatMap(v => vectors.map(s => cosine(v, s)))) })).sort((a, b) => b.score - a.score)[0];
            let p = profile || (unnamed?.score >= .6 ? unnamed.p : null);
            const created = !p, replaced = Boolean(profile && !resembles);
            if (!p) { if (d.profiles.length >= 32) throw new Error('Nodie already knows 32 faces; forget one in Settings first'); p = { id: crypto.randomUUID(), name: null, vectors: [], lastSeen: 0 }; d.profiles.push(p); }
            p.vectors = replaced ? vectors.slice(0, 4) : spread([...vectors, ...p.vectors], 4);
            p.name = profile ? profile.name : name.trim(); p.lastSeen = Date.now();
            d.enabled = true; d.epoch = crypto.randomUUID(); await this.write(d);
            return { id: p.id, created, replaced, name: p.name };
        });
    }
    /**
     * Settings → People → "Redo face": one person's face is learned again and the new samples
     * REPLACE the old. `ids` are the face profiles linked to that person, in link order: the first
     * still saved keeps its id and name and takes the new samples; any other is removed, so only
     * the new samples are left. Called only after a full capture, so a cancelled redo never gets
     * here and the old face stays. Turns face recognition on, like enrolment.
     * @returns {{ id: string, name: string|null, dropped: string[] }}
     */
    async redo(ids, vectors) {
        if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string')) throw new Error('Invalid face profile');
        if (!Array.isArray(vectors) || !vectors.length || vectors.length > 4 || vectors.some(v => !vectorOK(v))) throw new Error('Invalid face samples');
        return this.transaction(async () => {
            const d = await this.read(), mine = ids.map(id => d.profiles.find(p => p.id === id)).filter(Boolean);
            if (!mine.length) throw new Error('Their face is no longer saved. Choose "Add their face" instead');
            const [keep, ...drop] = mine;
            keep.vectors = vectors.slice(0, 4); keep.lastSeen = Date.now();
            d.profiles = d.profiles.filter(p => !drop.includes(p));
            d.enabled = true; d.epoch = crypto.randomUUID(); await this.write(d);
            return { id: keep.id, name: keep.name, dropped: drop.map(p => p.id) };
        });
    }
    forget() { return this.transaction(() => this.write(this.empty())); }
    observe(result, epoch, signal, {temporary=false}={}) {
        if (result?.model !== MODEL || !Array.isArray(result.faces) || result.faces.length > 8 || result.faces.some(f => !vectorOK(f.vector))) throw new Error('Invalid face result');
        return this.transaction(async () => {
            signal?.throwIfAborted(); const d = await this.read(); if (!d.enabled || d.epoch !== epoch) return { state: 'disabled', faces: [] };
            if(this.candidateEpoch!==d.epoch){this.candidateEpoch=d.epoch;this.candidates=[];}
            this.candidates=(this.candidates||[]).filter(p=>Date.now()-p.lastSeen<90000);
            let dirty=Boolean(d[PRUNED]);const used = new Set(), faces = [];
            for (const face of result.faces) {
                const ranked = [...d.profiles,...(temporary?this.candidates:[])].map(p => ({ p, score: Math.max(...p.vectors.map(v => cosine(v, face.vector))) })).sort((a, b) => b.score - a.score);
                let p;
                if (ranked[0]?.score >= .6 && ranked[0].score - (ranked[1]?.score ?? -1) >= .12 && !used.has(ranked[0].p.id)) p = ranked[0].p;
                else if (ranked[0]?.score >= .4) { faces.push({ uncertain: true, name: null }); continue; }
                else if (d.profiles.length < 32) { p = { id: crypto.randomUUID(), name: null, vectors: [face.vector], lastSeen: Date.now() }; if(temporary){this.candidates.push(p);this.candidates=this.candidates.slice(-16);}else {d.profiles.push(p);dirty=true;} }
                if (!p) { faces.push({ uncertain: true, name: null }); continue; }
                used.add(p.id);if(!d.profiles.includes(p)||Date.now()-p.lastSeen>=60000){p.lastSeen=Date.now();if(d.profiles.includes(p))dirty=true;} faces.push({ id: p.id, name: p.name, uncertain: false });
            }
            signal?.throwIfAborted(); if(dirty)await this.write(d); return { state: 'ready', epoch:d.epoch, faces };
        });
    }
}
class FaceRecognition {
    constructor({ store = new FaceStore(path.join(require('node:os').homedir(), '.config/nodie/recognition/faces.json')), analyse } = {}) { this.store=store;this.worker=analyse?null:new FaceWorker();this.analyseFrame=analyse||((image,signal)=>this.worker.analyse(image,signal)); }
    cancel() { this.controller?.abort();this.worker?.close(); this.lastObservation=null; }
    async analyse(image) {
        if (!(image instanceof Uint8Array) || image.length < 100 || image.length > 512000) throw new Error('Invalid face frame');
        if (this.controller) return { state: 'busy', faces: [] };
        const controller = this.controller = new AbortController();
        try {
            const d = await this.store.load(); if (!d.enabled) return { state: 'disabled', faces: [] };
            controller.signal.throwIfAborted();
            const raw=await this.analyseFrame(image,controller.signal),result=await this.store.observe(raw,d.epoch,controller.signal,{temporary:true});
            // Debug only (main.js): why nothing was recognisable. Not passed to the renderer.
            if(result.state==='ready'&&!result.faces.length)result.reason=noFaceReason(raw);
            this.lastObservation={...result,receivedAt:Date.now()};return result;
        } catch { return { state: 'unavailable', faces: [] }; }
        finally { if (this.controller === controller) this.controller = null; }
    }
}
module.exports = { FaceStore, FaceRecognition, MODEL, spread, noFaceReason, faceLineKind, GATE };
