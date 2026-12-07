/**
 * Christmas mode: a Santa hat on Nodie and gentle falling snow behind her on the full screen.
 *
 * Settings → Appearance → "Christmas look": off, on, or automatic (all of December, local date).
 * The hat is a separate, static layer above the face (like the shirt wordmark): the portrait, idle
 * clips and MuseTalk lip sync are untouched, so no avatar needs re-preparing on the GPU server.
 * During the idle glances and tilt the hat follows a head track measured offline from those clips
 * (scripts/track-christmas-hat.py); speech only animates the lower face, so the hat rests there.
 *
 * Snow is CSS only (transform animations; see christmas.css) and shows only while full screen,
 * not while she is away or in Sofa's screen-in-screen corner, not with reduced motion, and not
 * over the Christmas scene (a room: its snow is outside the window).
 */
(function (root) {
    const MODES = ['off', 'on', 'auto'];
    const BACKDROPS = ['snow', 'scene'];
    const FPS = 25;
    const FLAKES = 48;
    const LOOK_KEYS = ['CHRISTMAS_MODE', 'CHRISTMAS_BACKDROP'];
    // Clips whose head moves. Per 25 fps frame: [x shift, y shift] in % of the avatar width, roll in degrees.
    const HAT_TRACKS = {
        "nodie-look-left":[[0,0,0],[0,0,0],[0,0,0],[0,0,0],[0.01,0,-0.01],[0.01,-0.01,-0.04],[0.03,-0.01,-0.07],[0.07,0,-0.04],[0.08,0,-0.06],[0.1,-0.02,-0.05],[0.13,-0.02,-0.08],[0.18,-0.01,-0.03],[0.2,-0.01,-0.07],[0.25,-0.03,-0.07],[0.28,-0.03,-0.1],[0.34,-0.02,-0.06],[0.39,-0.03,-0.03],[0.46,-0.01,0],[0.51,-0.02,0.04],[0.55,-0.03,-0.04],[0.62,-0.02,0.01],[0.65,-0.02,-0.03],[0.68,-0.02,-0.04],[0.76,-0.02,0.04],[0.79,-0.01,0.01],[0.82,-0.01,0.01],[0.89,0,0.06],[0.93,0,0.1],[0.95,0.01,0.09],[1.0,0.02,0.13],[1.02,0.02,0.13],[1.04,0.01,0.14],[1.05,0,0.15],[1.07,0,0.17],[1.08,0,0.19],[1.1,-0.01,0.13],[1.12,0.01,0.05],[1.11,-0.01,0.13],[1.11,-0.01,0.13],[1.11,-0.01,0.13],[1.09,0,0.21],[1.08,0.01,0.2],[1.06,0.01,0.17],[1.03,0.01,0.12],[1.0,0.01,0.1],[1.0,0.01,0.09],[0.97,0,0.09],[0.91,0,0.08],[0.89,0,0.06],[0.83,0,0.06],[0.78,-0.01,0.02],[0.74,-0.01,0.01],[0.69,-0.02,-0.02],[0.65,-0.02,-0.02],[0.61,-0.01,0.01],[0.55,-0.02,-0.03],[0.51,-0.02,0.02],[0.46,-0.01,0.02],[0.39,-0.04,-0.07],[0.35,-0.03,0.01],[0.26,-0.05,-0.17],[0.25,-0.04,-0.07],[0.21,-0.01,-0.08],[0.18,0,-0.01],[0.12,-0.04,-0.15],[0.12,-0.03,-0.07],[0.1,-0.03,-0.02],[0.07,0,-0.04],[0.03,-0.02,-0.09],[0.01,-0.01,-0.06],[0.01,-0.01,-0.03],[0.01,0,-0.02],[0.01,0,-0.01],[0.01,0,-0.01],[0,0,-0.01]],
        "nodie-look-right":[[0,0,0],[0,0,0],[0,0,0],[0,0,0],[-0.01,0,0.02],[-0.02,-0.01,0.05],[-0.05,0,0.04],[-0.09,-0.01,0.03],[-0.12,-0.02,0.09],[-0.14,-0.03,0.12],[-0.14,-0.04,0.21],[-0.17,-0.05,0.25],[-0.22,-0.04,0.13],[-0.26,-0.05,0.2],[-0.33,-0.03,0.1],[-0.37,-0.06,0.14],[-0.41,-0.06,0.18],[-0.49,-0.07,0.14],[-0.53,-0.07,0.14],[-0.61,-0.08,0.13],[-0.63,-0.09,0.15],[-0.71,-0.09,0.18],[-0.75,-0.11,0.1],[-0.84,-0.11,0.04],[-0.78,-0.11,-0.03],[-0.95,-0.11,0.01],[-0.87,-0.1,-0.02],[-0.9,-0.11,-0.01],[-1.07,-0.1,-0.02],[-1.09,-0.11,0],[-1.1,-0.12,0.02],[-1.11,-0.12,0.03],[-1.13,-0.12,0.04],[-1.16,-0.12,0.09],[-1.17,-0.12,0.12],[-1.18,-0.12,0.12],[-1.19,-0.1,0.05],[-1.19,-0.1,0.05],[-1.19,-0.1,0.05],[-1.19,-0.1,0.05],[-1.17,-0.12,0.11],[-1.15,-0.11,0.09],[-1.14,-0.12,0.08],[-1.11,-0.12,0.04],[-1.1,-0.11,0.03],[-1.09,-0.1,0.03],[-1.08,-0.1,0],[-0.88,-0.1,0],[-0.98,-0.11,0.05],[-0.96,-0.1,0],[-0.88,-0.13,0.08],[-0.85,-0.11,0.08],[-0.75,-0.13,0.12],[-0.71,-0.09,0.19],[-0.65,-0.07,0.19],[-0.6,-0.08,0.21],[-0.53,-0.07,0.17],[-0.5,-0.09,0.04],[-0.41,-0.06,0.18],[-0.37,-0.06,0.19],[-0.29,-0.06,0.25],[-0.26,-0.05,0.23],[-0.23,-0.04,0.14],[-0.15,-0.05,0.27],[-0.13,-0.05,0.24],[-0.12,-0.04,0.18],[-0.12,-0.02,0.09],[-0.09,0,0.1],[-0.05,0.01,0.03],[-0.02,-0.01,0.09],[-0.01,-0.01,0.05],[0,0,0.03],[0,0,0.03],[0,0,0.03],[0,0,0.03]],
        "nodie-head-tilt":[[0,0,0],[0,0,0],[0,0,0],[0,0,0],[0,0,-0.01],[0.01,0,-0.02],[0.02,0,-0.04],[0.03,0,-0.07],[0.06,0.01,-0.03],[0.08,0.01,-0.04],[0.1,-0.01,0.01],[0.12,-0.01,-0.01],[0.13,-0.01,-0.02],[0.14,-0.01,-0.02],[0.15,0,-0.02],[0.17,0,-0.03],[0.23,0,0.11],[0.26,-0.01,0.12],[0.27,0,0.1],[0.35,-0.05,0.32],[0.41,-0.05,0.47],[0.45,-0.04,0.52],[0.47,-0.03,0.53],[0.53,-0.01,0.6],[0.56,-0.01,0.66],[0.59,-0.01,0.65],[0.6,-0.01,0.64],[0.64,-0.01,0.67],[0.66,-0.01,0.69],[0.67,0,0.7],[0.68,0,0.7],[0.72,-0.03,0.8],[0.73,-0.03,0.81],[0.73,-0.04,0.81],[0.73,-0.03,0.81],[0.73,-0.03,0.8],[0.73,-0.03,0.8],[0.73,-0.03,0.8],[0.72,-0.03,0.81],[0.67,0,0.69],[0.66,0,0.68],[0.65,0,0.68],[0.64,-0.01,0.66],[0.6,-0.01,0.64],[0.58,0,0.63],[0.55,0,0.59],[0.52,0,0.58],[0.48,-0.03,0.51],[0.45,-0.04,0.49],[0.41,-0.02,0.43],[0.36,-0.05,0.33],[0.32,-0.04,0.32],[0.25,0,0.13],[0.23,-0.01,0.12],[0.18,0,-0.03],[0.15,-0.01,-0.02],[0.13,-0.01,-0.03],[0.13,-0.01,-0.03],[0.12,-0.01,-0.02],[0.11,-0.01,0],[0.08,0.01,-0.06],[0.06,0.01,-0.03],[0.04,-0.01,-0.09],[0.02,0,-0.06],[0.01,0,-0.04],[0,0,-0.03],[0,0,-0.02],[0,0,-0.02],[0,0,-0.02],[0,0,-0.02]]
    };

    /** Is Christmas mode showing? Automatic means 1–31 December by the local calendar. */
    function isActive(mode, now = new Date()) {
        return mode === 'on' || (mode === 'auto' && now.getMonth() === 11);
    }

    /** Milliseconds to the next local midnight, when Automatic may switch (capped at an hour, so a clock change or sleep is caught). */
    function nextCheck(now = new Date()) {
        const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1);
        return Math.max(1000, Math.min(3600000, midnight - now));
    }

    /** True when only the Christmas look changed between two configs, so nothing needs restarting. */
    function lookOnlyChange(previous, next) {
        if (!previous || !next) return false;
        const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
        let changed = false;
        for (const key of keys) {
            if (previous[key] === next[key]) continue;
            if (!LOOK_KEYS.includes(key)) return false;
            changed = true;
        }
        return changed;
    }

    /** The hat's pose for a clip at a media time; neutral for clips without head motion. */
    function hatPose(clip, time) {
        const track = HAT_TRACKS[clip];
        if (!track || !(time >= 0)) return [0, 0, 0];
        const at = Math.min(track.length - 1, time * FPS), i = Math.floor(at), t = at - i, a = track[i], b = track[Math.min(i + 1, track.length - 1)];
        return a.map((value, k) => value + (b[k] - value) * t);
    }

    /** Snowflakes: varied size, speed, sway and brightness. Bigger flakes are nearer, so they fall faster. */
    function flakes(count = FLAKES, random = Math.random) {
        return Array.from({ length: count }, () => {
            const depth = random();
            const duration = 26 - depth * 13;
            return {
                x: +(random() * 100).toFixed(2),
                size: +(0.35 + depth * 0.85).toFixed(3),
                duration: +duration.toFixed(2),
                delay: +(-random() * duration).toFixed(2),
                sway: +(0.6 + random() * 2.4).toFixed(2),
                swayDuration: +(4 + random() * 5).toFixed(2),
                opacity: +(0.35 + depth * 0.5).toFixed(2)
            };
        });
    }

    class ChristmasMode {
        constructor({ document = root.document, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id), now = () => new Date(), random = Math.random } = {}) {
            Object.assign(this, { document, setTimer, clearTimer, now, random });
            this.mode = 'off'; this.backdrop = 'snow'; this.active = false;
            this.hat = document.getElementById('christmas-hat');
            this.motion = [...document.querySelectorAll('.christmas-hat-motion')];
            this.idle = document.getElementById('avatar-idle');
            this.onRest = () => this.pose([0, 0, 0], true);
            this.idle?.addEventListener('pause', this.onRest);
            this.idle?.addEventListener('emptied', this.onRest);
        }

        /** Apply the saved settings (CHRISTMAS_MODE, CHRISTMAS_BACKDROP). */
        setConfig(config = {}) {
            this.mode = MODES.includes(config.CHRISTMAS_MODE) ? config.CHRISTMAS_MODE : 'off';
            this.backdrop = BACKDROPS.includes(config.CHRISTMAS_BACKDROP) ? config.CHRISTMAS_BACKDROP : 'snow';
            this.update();
        }

        update() {
            this.clearTimer(this.timer);
            const active = isActive(this.mode, this.now());
            const body = this.document.body;
            body.classList.toggle('christmas', active);
            body.classList.toggle('christmas-scene', active && this.backdrop === 'scene');
            if (this.hat) this.hat.hidden = !active;
            for (const node of this.motion) node.hidden = !active;
            if (active && !this.snow) this.makeSnow();
            if (!active && this.snow) { this.snow.remove(); this.snow = null; }
            if (active !== this.active) { this.active = active; if (active) this.follow(); else this.onRest(); }
            // Automatic switches on 1 December and off on 1 January without a restart.
            if (this.mode === 'auto') this.timer = this.setTimer(() => this.update(), nextCheck(this.now()));
        }

        /** One container of flakes; CSS hides it (and so stops every animation) outside full screen. */
        makeSnow() {
            const doc = this.document;
            this.snow = doc.createElement('div');
            this.snow.id = 'christmas-snow';
            this.snow.setAttribute('aria-hidden', 'true');
            for (const flake of flakes(FLAKES, this.random)) {
                const fall = doc.createElement('span'), sway = doc.createElement('span');
                fall.className = 'flake-fall'; sway.className = 'flake';
                fall.style.cssText = `left:${flake.x}%;--size:${flake.size}vh;animation-duration:${flake.duration}s;animation-delay:${flake.delay}s`;
                sway.style.cssText = `--sway:${flake.sway}vw;opacity:${flake.opacity};animation-duration:${flake.swayDuration}s;animation-delay:${flake.delay}s`;
                fall.append(sway); this.snow.append(fall);
            }
            doc.body.prepend(this.snow);
        }

        /** Follow the idle clip's head pose frame by frame; one pending callback, nothing runs while paused. */
        follow() {
            const video = this.idle;
            if (!video?.requestVideoFrameCallback) return;
            const step = (_now, frame) => {
                if (!this.active) { this.following = false; return; }
                const clip = (video.currentSrc || video.src || '').split('/').pop().replace(/\.mp4.*$/, '');
                this.pose(video.style.opacity === '1' ? hatPose(clip, frame?.mediaTime ?? video.currentTime) : [0, 0, 0]);
                video.requestVideoFrameCallback(step);
            };
            if (!this.following) { this.following = true; video.requestVideoFrameCallback(step); }
        }

        /** Move the hat and its shadow together; a return to rest eases over the idle layer's 160 ms dissolve. */
        pose([x, y, roll], ease = false) {
            const transform = x || y || roll ? `translate(${x.toFixed(2)}%, ${y.toFixed(2)}%) rotate(${roll.toFixed(2)}deg)` : '';
            for (const node of this.motion) {
                node.style.transition = ease ? 'transform 160ms linear' : 'none';
                node.style.transform = transform;
            }
        }

        dispose() {
            this.active = false; this.clearTimer(this.timer);
            this.idle?.removeEventListener('pause', this.onRest);
            this.idle?.removeEventListener('emptied', this.onRest);
            this.snow?.remove(); this.snow = null;
        }
    }

    const api = { ChristmasMode, isActive, lookOnlyChange, nextCheck, hatPose, flakes, MODES, BACKDROPS, HAT_TRACKS, FLAKES };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (root) root.NodieChristmas = api;
})(typeof window !== 'undefined' ? window : globalThis);
