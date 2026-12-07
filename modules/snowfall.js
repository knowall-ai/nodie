/**
 * Falling snow for a theme's full screen (lib/themes.js `particles`), drawn on one small canvas.
 *
 * Why a canvas in a worker rather than CSS: her window redraws the waveform ring every display
 * frame, and each of those main-thread frames restyles every running CSS animation. Two animated
 * spans per flake kept the main thread about 40% busy against 5% without snow
 * (docs/PERFORMANCE_REVIEW.adoc#snow), and that thread also decodes audio and lip-sync frames.
 * Here the main thread does nothing per frame: a worker draws the flakes into an OffscreenCanvas
 * 30 times a second, and the compositor stretches it to the screen. The canvas is
 * WIDTH pixels wide whatever the screen (the flakes are soft, so 4K looks the same), which keeps
 * the GPU's share to one small texture beside MuseTalk.
 *
 * Every flake's place is a pure function of time (positions), so nothing accumulates and a still
 * frame (reduced motion) is just each flake at its resting place. The theme manager decides when it
 * runs: only while the canvas is shown (themes.css: full screen, here, not in Sofa's corner, page
 * visible); hidden, the worker stops drawing and requests no frames.
 *
 * This one file is the page-side controller (Snowfall) and, loaded as a worker, the drawing loop.
 */
(function (root) {
    const WIDTH = 960;   // canvas width in pixels; the height follows the screen's aspect
    const FPS = 30;
    const SPRITE = 32;   // one soft flake, drawn once and scaled per flake

    /** Falling particles: varied size, speed, sway and brightness. Bigger ones are nearer, so they fall faster. */
    function particles(count, random = Math.random) {
        return Array.from({ length: count }, () => {
            const depth = random();
            const duration = 26 - depth * 13;
            return {
                x: +(random() * 100).toFixed(2),          // % of the width
                size: +(0.35 + depth * 0.85).toFixed(3),  // vh
                duration: +duration.toFixed(2),           // s to fall the screen
                delay: +(-random() * duration).toFixed(2),
                sway: +(0.6 + random() * 2.4).toFixed(2), // vw, side to side
                swayDuration: +(4 + random() * 5).toFixed(2), // s for one way
                opacity: +(0.35 + depth * 0.5).toFixed(2),
                // Where it rests, in vh from the top, when reduced motion keeps it still.
                rest: +(4 + random() * 92).toFixed(2)
            };
        });
    }

    /**
     * Where each flake is at time t (seconds) on a w × h canvas: [x, y, size] in canvas pixels.
     * Falling from just above the top to just below the bottom, swaying side to side; still at its
     * resting place when t is null.
     */
    function positions(list, t, w, h) {
        const vh = h / 100, vw = w / 100;
        return list.map(f => {
            const size = f.size * vh;
            if (t === null) return [f.x * vw, f.rest * vh, size];
            const fall = (((t - f.delay) / f.duration) % 1 + 1) % 1;
            const y = -3 * size + fall * 106 * vh;
            const x = f.x * vw + Math.sin(Math.PI * (t - f.delay) / f.swayDuration) * f.sway * 0.5 * vw;
            return [x, y, size];
        });
    }

    /** The drawing loop: works on any 2D canvas (an OffscreenCanvas in the worker, or a page canvas as a fallback). */
    function painter(canvas, list, { now = () => performance.now() / 1000, frame, cancel } = {}) {
        const ctx = canvas.getContext('2d');
        let sprite = null, pending = null, last = -1, state = { running: false, still: false };
        function flake() {
            if (sprite) return sprite;
            sprite = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(SPRITE, SPRITE) : Object.assign(canvas.ownerDocument.createElement('canvas'), { width: SPRITE, height: SPRITE });
            const g = sprite.getContext('2d'), r = SPRITE / 2;
            const gradient = g.createRadialGradient(r, r, 0, r, r, r);
            gradient.addColorStop(0, 'rgba(255,255,255,1)'); gradient.addColorStop(0.3, 'rgba(255,255,255,1)');
            gradient.addColorStop(0.48, 'rgba(255,255,255,0.55)'); gradient.addColorStop(0.7, 'rgba(255,255,255,0)');
            g.fillStyle = gradient; g.fillRect(0, 0, SPRITE, SPRITE);
            return sprite;
        }
        function draw(t) {
            const { width: w, height: h } = canvas, image = flake();
            ctx.clearRect(0, 0, w, h);
            positions(list, t, w, h).forEach(([x, y, size], i) => {
                ctx.globalAlpha = list[i].opacity;
                ctx.drawImage(image, x - size / 2, y - size / 2, size, size);
            });
            ctx.globalAlpha = 1;
        }
        function tick() {
            pending = null;
            if (!state.running) return;
            const t = now();
            // Throttled to FPS: the display may run faster, the snow needs no more.
            if (t - last >= 1 / FPS - 0.004) { last = t; draw(t); }
            pending = frame(tick);
        }
        return {
            set(next) {
                state = { ...state, ...next };
                if (state.still) { if (pending !== null) cancel(pending); pending = null; draw(null); return; }
                if (state.running && pending === null) { last = -1; tick(); }
                if (!state.running && pending !== null) { cancel(pending); pending = null; }
            },
            size(width, height) { if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; last = -1; if (state.still) draw(null); } },
            get running() { return pending !== null; }
        };
    }

    // ---- Worker side -------------------------------------------------------------------------
    const inWorker = typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope;
    if (inWorker) {
        let paint = null;
        const frame = typeof self.requestAnimationFrame === 'function' ? fn => self.requestAnimationFrame(fn) : fn => setTimeout(fn, 1000 / FPS);
        const cancel = typeof self.cancelAnimationFrame === 'function' ? id => self.cancelAnimationFrame(id) : id => clearTimeout(id);
        self.onmessage = ({ data }) => {
            if (data.type === 'init') { paint = painter(data.canvas, data.flakes, { frame, cancel }); paint.size(data.width, data.height); }
            else if (data.type === 'size') paint?.size(data.width, data.height);
            else if (data.type === 'set') paint?.set(data.state);
        };
        return;
    }

    // ---- Page side ---------------------------------------------------------------------------
    /** Size of the drawing for a screen: WIDTH wide, as tall as the screen's aspect needs. */
    function canvasSize(screenWidth, screenHeight) {
        const width = WIDTH;
        return { width, height: Math.max(1, Math.round(width * (screenHeight > 0 && screenWidth > 0 ? screenHeight / screenWidth : 9 / 16))) };
    }

    class Snowfall {
        /**
         * canvas: the page's <canvas>; count: number of flakes. Draws in a worker when the browser can
         * hand the canvas over (OffscreenCanvas); otherwise on the page, with the same loop.
         */
        constructor({ canvas, count, random = Math.random, view = root, workerUrl = 'modules/snowfall.js', Worker: WorkerClass = root.Worker } = {}) {
            this.canvas = canvas; this.view = view; this.flakes = particles(count, random);
            this.state = { running: false, still: false };
            const { width, height } = canvasSize(view?.innerWidth, view?.innerHeight);
            let transferred = false;
            if (canvas?.transferControlToOffscreen && WorkerClass) {
                try {
                    // The worker first: if it cannot be made, the canvas is still the page's to draw on.
                    this.worker = new WorkerClass(workerUrl);
                    // Once handed over the canvas belongs to the worker: if it then fails, there is simply no snow.
                    this.worker.onerror = event => console.warn(`Snow worker failed: ${event?.message || 'it could not be loaded'} (${event?.filename || workerUrl}${event?.lineno ? `:${event.lineno}` : ''})`);
                    const offscreen = canvas.transferControlToOffscreen();
                    transferred = true;
                    this.worker.postMessage({ type: 'init', canvas: offscreen, flakes: this.flakes, width, height }, [offscreen]);
                } catch (error) {
                    try { this.worker?.terminate(); } catch {}
                    this.worker = null;
                    console.warn(transferred ? 'Snow: the worker could not start; no snow.' : 'Snow: drawing on the page instead of a worker:', error?.message || error);
                }
            }
            if (!this.worker && !transferred && canvas?.getContext) {
                Object.assign(canvas, { width, height });
                this.paint = painter(canvas, this.flakes, { frame: fn => view.requestAnimationFrame(fn), cancel: id => view.cancelAnimationFrame(id) });
            }
        }

        /** Run (falling), still (reduced motion: one frame, no loop) or stopped. */
        set({ running = false, still = false } = {}) {
            const next = { running: Boolean(running) && !still, still: Boolean(still) };
            if (next.running === this.state.running && next.still === this.state.still) return;
            this.state = next;
            if (this.worker) this.worker.postMessage({ type: 'set', state: next }); else this.paint?.set(next);
        }

        resize() {
            const size = canvasSize(this.view?.innerWidth, this.view?.innerHeight);
            if (this.worker) this.worker.postMessage({ type: 'size', ...size }); else this.paint?.size(size.width, size.height);
        }

        dispose() { this.set({}); this.worker?.terminate(); this.worker = null; this.paint = null; }
    }

    const api = { Snowfall, particles, positions, painter, canvasSize, WIDTH, FPS };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (root) root.NodieSnowfall = api;
})(typeof window !== 'undefined' ? window : globalThis);
