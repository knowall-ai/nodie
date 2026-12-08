/** Opt-in camera source. Only selected JPEGs reach the supplied analysis callback. */
class VisionCamera {
    /** Scene description (an LLM, slow per pixel) gets a small frame; face analysis the camera's own pixels. */
    static SCENE_MAX = [768, 576];
    static FACE_MAX = [1920, 1080];
    static JPEG_CAP = 512000;
    /** The largest size within max (never enlarged), keeping the aspect ratio; null for a video not yet sized. */
    static fitSize(width, height, [maxWidth, maxHeight]) {
        if (!(width > 0 && height > 0)) return null;
        const scale = Math.min(1, maxWidth / width, maxHeight / height);
        if (!Number.isFinite(scale) || scale <= 0) return null;
        return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
    }
    /** JPEG under the cap, stepping quality down as enrolment does; null if even the lowest is too big. */
    static async encodeWithin(canvas, qualities, cap = VisionCamera.JPEG_CAP) {
        for (const quality of qualities) {
            const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
            if (blob && blob.size <= cap) return blob;
        }
        return null;
    }
    constructor({ onFrame, wantsFaces = () => false, wantsScene = () => true, canAnalyse = () => true, mayStart = () => true, onError = () => {}, onState = () => {}, onEnded = () => {}, preview = null, mediaDevices = navigator.mediaDevices, document = globalThis.document, clock = () => performance.now(), startupTimeoutMs = 10000, selector = new window.VisionFrameSelector() } = {}) {
        if (typeof onFrame !== 'function') throw new Error('An analysis callback is required');
        Object.assign(this, { onFrame, wantsFaces, wantsScene, canAnalyse, mayStart, onError, onState, onEnded, preview, mediaDevices, document, clock, selector, startupTimeoutMs });
        this.generation = 0; this.active = false; this.starting = false;
    }
    async start() {
        if (this.active || this.starting) return;
        // Presence gate: off screen, nothing may open the camera.
        if (!this.mayStart()) return;
        this.starting = true; this.onState();
        const generation = ++this.generation;
        let stream, timer, rejectStartup;
        const interrupted = new Promise((_, reject) => { rejectStartup = reject; });
        const cancelStartup = () => rejectStartup(new Error('Camera startup cancelled'));
        this.cancelStartup = cancelStartup;
        timer = setTimeout(cancelStartup, this.startupTimeoutMs);
        try {
            const permission = this.mediaDevices.getUserMedia({ audio: false, video: { width: { ideal: VisionCamera.FACE_MAX[0] }, height: { ideal: VisionCamera.FACE_MAX[1] }, frameRate: { ideal: 10, max: 10 } } });
            permission.then(lateStream => {
                if (generation !== this.generation) lateStream.getTracks().forEach(t => t.stop());
            }, () => {});
            stream = await Promise.race([permission, interrupted]);
            if (generation !== this.generation) return;
            this.stream = stream;
            this.video = this.preview || this.document.createElement('video');
            this.video.muted = true; this.video.playsInline = true; this.video.srcObject = stream;
            this.small = this.document.createElement('canvas'); this.small.width = 64; this.small.height = 48;
            this.full = this.document.createElement('canvas');
            this.faceCanvas = this.document.createElement('canvas');
            this.smallContext = this.small.getContext('2d', { willReadFrequently: true });
            this.fullContext = this.full.getContext('2d');
            this.controller = new AbortController(); this.selector.reset();
            for (const track of stream.getVideoTracks()) track.addEventListener('ended', () => { if (generation === this.generation) { this.stop(); this.onEnded(); } }, { once: true });
            await Promise.race([this.video.play(), interrupted]);
            if (generation !== this.generation) return;
            this.active = true; this.starting = false; this.onState();
            this.timer = setInterval(() => { void this.tick(); }, 250);
        } catch {
            stream?.getTracks().forEach(t => t.stop());
            if (generation === this.generation) { this.stop(); this.onError('Camera could not be opened.'); }
        } finally {
            clearTimeout(timer);
            if (this.cancelStartup === cancelStartup) this.cancelStartup = null;
            if (generation === this.generation) this.starting = false;
        }
    }
    requestFrame() {
        if (!this.active) return false; // Explicit requests never turn on an off camera.
        this.requested = true; void this.tick(); return true;
    }
    async tick() {
        if (!this.active || this.busy || !this.canAnalyse() || this.video.readyState < 2) return;
        const token = this.busy = {}, generation = this.generation;
        try {
            this.smallContext.drawImage(this.video, 0, 0, 64, 48);
            const choice = this.selector.select(this.smallContext.getImageData(0, 0, 64, 48).data, this.clock(), Boolean(this.requested));
            if (!choice) return;
            this.requested = false;
            const { fitSize, encodeWithin, SCENE_MAX, FACE_MAX } = VisionCamera;
            // wantsScene false: no scene frame is drawn or encoded (face frames only).
            const wantsScene = this.wantsScene(), face = this.wantsFaces() && fitSize(this.video.videoWidth, this.video.videoHeight, FACE_MAX);
            if (!wantsScene && !face) return;
            const scene = fitSize(this.video.videoWidth, this.video.videoHeight, SCENE_MAX);
            if (!scene) return;
            const drawScene = () => { [this.full.width, this.full.height] = scene; this.fullContext.drawImage(this.video, 0, 0, scene[0], scene[1]); };
            if (wantsScene) drawScene();
            // The same moment at full resolution for faces: a face across a room is ~30 px at 768 wide.
            const faceCanvas = this.faceCanvas;
            if (face) { [faceCanvas.width, faceCanvas.height] = face; faceCanvas.getContext('2d').drawImage(this.video, 0, 0, face[0], face[1]); }
            let blob = null;
            if (wantsScene) { blob = await encodeWithin(this.full, [.85]); if (!blob) throw new Error('Frame could not be encoded'); }
            let faceImage = face ? await encodeWithin(faceCanvas, [.85, .7, .55]) : blob;
            if (face) faceCanvas.width = faceCanvas.height = 0; // free the 8 MB bitmap between frames
            // A face frame that cannot fit the cap falls back to the scene size rather than none.
            if (!faceImage && !wantsScene && generation === this.generation && this.active) { drawScene(); faceImage = await encodeWithin(this.full, [.85]); }
            faceImage ||= blob;
            if (!faceImage) throw new Error('Frame could not be encoded');
            if (generation !== this.generation || !this.active) return;
            const result = await this.onFrame({ image: blob, faceImage, reason: choice.reason, capturedAt: new Date().toISOString(), signal: this.controller.signal });
            if (result?.retry && generation === this.generation) this.selector.reset();
        } catch {
            if (generation === this.generation && this.active) this.onError('Selected camera frame could not be analysed.');
        } finally { if (this.busy === token) this.busy = null; }
    }
    stop() {
        this.cancelStartup?.();
        ++this.generation; this.active = this.starting = this.requested = false;
        clearInterval(this.timer); this.controller?.abort();
        this.stream?.getTracks().forEach(t => t.stop());
        if (this.video) { this.video.pause(); this.video.srcObject = null; }
        for (const canvas of [this.small, this.full, this.faceCanvas]) if (canvas) canvas.width = canvas.height = 0;
        this.stream = this.video = this.small = this.full = this.faceCanvas = this.smallContext = this.fullContext = this.controller = this.busy = null;
        this.selector.reset(); this.onState();
    }
}
if (typeof window !== 'undefined') window.VisionCamera = VisionCamera;
if (typeof module !== 'undefined') module.exports = VisionCamera;
