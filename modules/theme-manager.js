/**
 * Applies Nodie's theme (lib/themes.js) to the page: data-theme and its options on <body>, the
 * theme's stylesheet, a picture worn above her face, and falling particles on the full screen.
 *
 * Worn pictures (the Christmas hat) are separate, static layers above the face, like the shirt
 * wordmark: the portrait, idle clips and MuseTalk lip sync are untouched, so no avatar needs
 * re-preparing on the GPU server. During the idle glances and tilt they follow a head track
 * measured offline from those clips (scripts/track-christmas-hat.py); speech only animates the
 * lower face, so they rest there.
 *
 * Particles (snow) are drawn on one canvas by modules/snowfall.js, in a worker. themes.css decides
 * when the canvas shows: only full screen, and not while she is away (her window hidden, minimised
 * or off screen), in Sofa's screen-in-screen corner, or while the page is hidden. The drawing runs
 * only while it shows; with reduced motion it is one still frame.
 */
(function (root) {
    const FPS = 25;
    // Clips whose head moves. Per 25 fps frame: [x shift, y shift] in % of the avatar width, roll in degrees.
    const HEAD_TRACKS = {
        "nodie-look-left":[[0,0,0],[0,0,0],[0,0,0],[0,0,0],[0.01,0,-0.01],[0.01,-0.01,-0.04],[0.03,-0.01,-0.07],[0.07,0,-0.04],[0.08,0,-0.06],[0.1,-0.02,-0.05],[0.13,-0.02,-0.08],[0.18,-0.01,-0.03],[0.2,-0.01,-0.07],[0.25,-0.03,-0.07],[0.28,-0.03,-0.1],[0.34,-0.02,-0.06],[0.39,-0.03,-0.03],[0.46,-0.01,0],[0.51,-0.02,0.04],[0.55,-0.03,-0.04],[0.62,-0.02,0.01],[0.65,-0.02,-0.03],[0.68,-0.02,-0.04],[0.76,-0.02,0.04],[0.79,-0.01,0.01],[0.82,-0.01,0.01],[0.89,0,0.06],[0.93,0,0.1],[0.95,0.01,0.09],[1.0,0.02,0.13],[1.02,0.02,0.13],[1.04,0.01,0.14],[1.05,0,0.15],[1.07,0,0.17],[1.08,0,0.19],[1.1,-0.01,0.13],[1.12,0.01,0.05],[1.11,-0.01,0.13],[1.11,-0.01,0.13],[1.11,-0.01,0.13],[1.09,0,0.21],[1.08,0.01,0.2],[1.06,0.01,0.17],[1.03,0.01,0.12],[1.0,0.01,0.1],[1.0,0.01,0.09],[0.97,0,0.09],[0.91,0,0.08],[0.89,0,0.06],[0.83,0,0.06],[0.78,-0.01,0.02],[0.74,-0.01,0.01],[0.69,-0.02,-0.02],[0.65,-0.02,-0.02],[0.61,-0.01,0.01],[0.55,-0.02,-0.03],[0.51,-0.02,0.02],[0.46,-0.01,0.02],[0.39,-0.04,-0.07],[0.35,-0.03,0.01],[0.26,-0.05,-0.17],[0.25,-0.04,-0.07],[0.21,-0.01,-0.08],[0.18,0,-0.01],[0.12,-0.04,-0.15],[0.12,-0.03,-0.07],[0.1,-0.03,-0.02],[0.07,0,-0.04],[0.03,-0.02,-0.09],[0.01,-0.01,-0.06],[0.01,-0.01,-0.03],[0.01,0,-0.02],[0.01,0,-0.01],[0.01,0,-0.01],[0,0,-0.01]],
        "nodie-look-right":[[0,0,0],[0,0,0],[0,0,0],[0,0,0],[-0.01,0,0.02],[-0.02,-0.01,0.05],[-0.05,0,0.04],[-0.09,-0.01,0.03],[-0.12,-0.02,0.09],[-0.14,-0.03,0.12],[-0.14,-0.04,0.21],[-0.17,-0.05,0.25],[-0.22,-0.04,0.13],[-0.26,-0.05,0.2],[-0.33,-0.03,0.1],[-0.37,-0.06,0.14],[-0.41,-0.06,0.18],[-0.49,-0.07,0.14],[-0.53,-0.07,0.14],[-0.61,-0.08,0.13],[-0.63,-0.09,0.15],[-0.71,-0.09,0.18],[-0.75,-0.11,0.1],[-0.84,-0.11,0.04],[-0.78,-0.11,-0.03],[-0.95,-0.11,0.01],[-0.87,-0.1,-0.02],[-0.9,-0.11,-0.01],[-1.07,-0.1,-0.02],[-1.09,-0.11,0],[-1.1,-0.12,0.02],[-1.11,-0.12,0.03],[-1.13,-0.12,0.04],[-1.16,-0.12,0.09],[-1.17,-0.12,0.12],[-1.18,-0.12,0.12],[-1.19,-0.1,0.05],[-1.19,-0.1,0.05],[-1.19,-0.1,0.05],[-1.19,-0.1,0.05],[-1.17,-0.12,0.11],[-1.15,-0.11,0.09],[-1.14,-0.12,0.08],[-1.11,-0.12,0.04],[-1.1,-0.11,0.03],[-1.09,-0.1,0.03],[-1.08,-0.1,0],[-0.88,-0.1,0],[-0.98,-0.11,0.05],[-0.96,-0.1,0],[-0.88,-0.13,0.08],[-0.85,-0.11,0.08],[-0.75,-0.13,0.12],[-0.71,-0.09,0.19],[-0.65,-0.07,0.19],[-0.6,-0.08,0.21],[-0.53,-0.07,0.17],[-0.5,-0.09,0.04],[-0.41,-0.06,0.18],[-0.37,-0.06,0.19],[-0.29,-0.06,0.25],[-0.26,-0.05,0.23],[-0.23,-0.04,0.14],[-0.15,-0.05,0.27],[-0.13,-0.05,0.24],[-0.12,-0.04,0.18],[-0.12,-0.02,0.09],[-0.09,0,0.1],[-0.05,0.01,0.03],[-0.02,-0.01,0.09],[-0.01,-0.01,0.05],[0,0,0.03],[0,0,0.03],[0,0,0.03],[0,0,0.03]],
        "nodie-head-tilt":[[0,0,0],[0,0,0],[0,0,0],[0,0,0],[0,0,-0.01],[0.01,0,-0.02],[0.02,0,-0.04],[0.03,0,-0.07],[0.06,0.01,-0.03],[0.08,0.01,-0.04],[0.1,-0.01,0.01],[0.12,-0.01,-0.01],[0.13,-0.01,-0.02],[0.14,-0.01,-0.02],[0.15,0,-0.02],[0.17,0,-0.03],[0.23,0,0.11],[0.26,-0.01,0.12],[0.27,0,0.1],[0.35,-0.05,0.32],[0.41,-0.05,0.47],[0.45,-0.04,0.52],[0.47,-0.03,0.53],[0.53,-0.01,0.6],[0.56,-0.01,0.66],[0.59,-0.01,0.65],[0.6,-0.01,0.64],[0.64,-0.01,0.67],[0.66,-0.01,0.69],[0.67,0,0.7],[0.68,0,0.7],[0.72,-0.03,0.8],[0.73,-0.03,0.81],[0.73,-0.04,0.81],[0.73,-0.03,0.81],[0.73,-0.03,0.8],[0.73,-0.03,0.8],[0.73,-0.03,0.8],[0.72,-0.03,0.81],[0.67,0,0.69],[0.66,0,0.68],[0.65,0,0.68],[0.64,-0.01,0.66],[0.6,-0.01,0.64],[0.58,0,0.63],[0.55,0,0.59],[0.52,0,0.58],[0.48,-0.03,0.51],[0.45,-0.04,0.49],[0.41,-0.02,0.43],[0.36,-0.05,0.33],[0.32,-0.04,0.32],[0.25,0,0.13],[0.23,-0.01,0.12],[0.18,0,-0.03],[0.15,-0.01,-0.02],[0.13,-0.01,-0.03],[0.13,-0.01,-0.03],[0.12,-0.01,-0.02],[0.11,-0.01,0],[0.08,0.01,-0.06],[0.06,0.01,-0.03],[0.04,-0.01,-0.09],[0.02,0,-0.06],[0.01,0,-0.04],[0,0,-0.03],[0,0,-0.02],[0,0,-0.02],[0,0,-0.02],[0,0,-0.02]]
    };

    const registry = () => (typeof module !== 'undefined' && module.exports ? require('../lib/themes') : root.NodieThemes);
    const snowfall = () => (typeof module !== 'undefined' && module.exports ? require('./snowfall') : root.NodieSnowfall);

    /** True when only the look (theme and its options) changed between two configs, so nothing needs restarting. */
    function lookOnlyChange(previous, next, themes = registry()) {
        if (!previous || !next) return false;
        const look = ['THEME', ...themes.options().map(option => option.key)];
        let changed = false;
        for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
            if (previous[key] === next[key]) continue;
            if (!look.includes(key)) return false;
            changed = true;
        }
        return changed;
    }

    /** The head's pose for a clip at a media time; neutral for clips without head motion. */
    function headPose(clip, time) {
        const track = HEAD_TRACKS[clip];
        if (!track || !(time >= 0)) return [0, 0, 0];
        const at = Math.min(track.length - 1, time * FPS), i = Math.floor(at), t = at - i, a = track[i], b = track[Math.min(i + 1, track.length - 1)];
        return a.map((value, k) => value + (b[k] - value) * t);
    }

    const optionAttribute = id => `theme${id[0].toUpperCase()}${id.slice(1)}`;

    class ThemeManager {
        constructor({ document = root.document, view = root, themes = registry(), setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id), now = () => new Date(), random = Math.random, Snowfall = snowfall()?.Snowfall } = {}) {
            Object.assign(this, { document, view, themes, setTimer, clearTimer, now, random, Snowfall });
            this.syncSnow = () => this.snowState();
            this.choice = themes.DEFAULT; this.values = {}; this.following = false;
            this.headwear = document.getElementById('theme-headwear');
            this.motion = [...document.querySelectorAll('.theme-headwear-motion')];
            this.idle = document.getElementById('avatar-idle');
            this.onRest = () => this.pose([0, 0, 0], true);
            this.idle?.addEventListener('pause', this.onRest);
            this.idle?.addEventListener('emptied', this.onRest);
            // A hidden page (web mode: a background tab) draws no particles. Her Electron window
            // keeps 'visible' (no background throttling); hidden or minimised, it is away instead.
            this.onVisibility = () => this.document.body?.classList?.toggle('page-hidden', this.document.hidden === true);
            this.document.addEventListener?.('visibilitychange', this.onVisibility);
            this.onVisibility();
        }

        /** Apply the saved settings (THEME and the themes' options; lib/config-schema.js normalises both). */
        setConfig(config = {}) {
            this.choice = this.themes.choiceOf(config);
            this.values = this.themes.optionValues(config);
            this.update();
        }

        /** The theme showing now (Automatic follows the date). */
        get current() { return this.themes.byId(this.themes.resolve(this.choice, this.now())); }

        update() {
            this.clearTimer(this.timer);
            const theme = this.current, body = this.document.body;
            body.dataset.theme = theme.id;
            for (const option of this.themes.options()) delete body.dataset[optionAttribute(option.id)];
            for (const option of theme.options || []) body.dataset[optionAttribute(option.id)] = this.values[option.key];
            this.stylesheet(theme.stylesheet);
            this.wear(theme.headwear);
            // Snow is decoration: a failure here must not stop the look, or Automatic's date checks.
            try { this.fall(theme.particles || 0); } catch (error) { console.warn('Theme snow failed:', error?.message || error); try { this.stopSnow(); } catch {} }
            // Automatic switches with the seasons without a restart.
            if (this.choice === this.themes.AUTOMATIC) this.timer = this.setTimer(() => this.update(), this.themes.nextCheck(this.now()));
        }

        /** Only the showing theme's stylesheet is loaded. */
        stylesheet(href) {
            const doc = this.document;
            let link = doc.getElementById('theme-stylesheet');
            if (!href) { link?.remove(); return; }
            // The theme's own rules may hide the snow (the Christmas evening scene): look again once they apply.
            if (!link) { link = doc.createElement('link'); link.id = 'theme-stylesheet'; link.rel = 'stylesheet'; link.addEventListener?.('load', this.syncSnow); doc.head.append(link); }
            if (link.getAttribute('href') !== href) link.setAttribute('href', href);
        }

        /** Show (or hide) the worn picture and its shadow, placed by the theme's box. */
        wear(headwear) {
            if (this.headwear) this.headwear.hidden = !headwear;
            for (const node of this.motion) {
                node.hidden = !headwear;
                // Each <img> says which picture it shows: data-headwear="image" or "shadow".
                const img = node.querySelector('img[data-headwear]');
                if (!headwear || !img) continue;
                const src = headwear[img.dataset.headwear];
                if (img.getAttribute('src') !== src) img.setAttribute('src', src);
                const { left, top, width, height } = headwear.box;
                img.style.cssText = `left:${left}%;top:${top}%;width:${width}%;height:${height}%`;
            }
            if (headwear) this.follow(); else this.onRest();
        }

        /** One canvas of falling particles while the theme has them; none otherwise. */
        fall(count) {
            if (this.particles && this.snow?.flakes.length !== count) this.stopSnow();
            if (!count || this.particles || !this.Snowfall) return;
            const doc = this.document, view = this.view;
            this.particles = doc.createElement('canvas');
            this.particles.id = 'theme-particles';
            this.particles.setAttribute('aria-hidden', 'true');
            doc.body.prepend(this.particles);
            this.snow = new this.Snowfall({ canvas: this.particles, count, random: this.random, view });
            // Run only while CSS shows the canvas: body classes (full screen, away, Sofa's corner,
            // page hidden) and the theme's options decide that. Reduced motion: one still frame.
            this.reduce = view?.matchMedia?.('(prefers-reduced-motion: reduce)') || null;
            this.reduce?.addEventListener?.('change', this.syncSnow);
            this.onResize = () => { this.snow?.resize(); this.snowState(); };
            view?.addEventListener?.('resize', this.onResize);
            if (view?.MutationObserver) {
                this.observer = new view.MutationObserver(this.syncSnow);
                this.observer.observe(doc.body, { attributes: true, attributeFilter: ['class', 'data-theme-background'] });
            }
            this.snowState();
        }

        /** Is the snow canvas on screen? (themes.css and the theme's stylesheet decide.) */
        snowShown() {
            const canvas = this.particles;
            if (!canvas || !this.view?.getComputedStyle) return false;
            return this.view.getComputedStyle(canvas).display !== 'none';
        }

        snowState() {
            if (!this.snow) return;
            const shown = this.snowShown();
            this.snow.set({ running: shown, still: shown && Boolean(this.reduce?.matches) });
        }

        stopSnow() {
            this.observer?.disconnect(); this.observer = null;
            this.reduce?.removeEventListener?.('change', this.syncSnow); this.reduce = null;
            if (this.onResize) this.view?.removeEventListener?.('resize', this.onResize);
            this.snow?.dispose(); this.snow = null;
            this.particles?.remove(); this.particles = null;
        }

        /** Follow the idle clip's head pose frame by frame; one pending callback, nothing runs while paused. */
        follow() {
            const video = this.idle;
            if (!video?.requestVideoFrameCallback || this.following) return;
            const step = (_now, frame) => {
                if (!this.current.headwear || this.disposed) { this.following = false; this.onRest(); return; }
                const clip = (video.currentSrc || video.src || '').split('/').pop().replace(/\.mp4.*$/, '');
                this.pose(video.style.opacity === '1' ? headPose(clip, frame?.mediaTime ?? video.currentTime) : [0, 0, 0]);
                video.requestVideoFrameCallback(step);
            };
            this.following = true; video.requestVideoFrameCallback(step);
        }

        /** Move the worn picture and its shadow together; a return to rest eases over the idle layer's 160 ms dissolve. */
        pose([x, y, roll], ease = false) {
            const transform = x || y || roll ? `translate(${x.toFixed(2)}%, ${y.toFixed(2)}%) rotate(${roll.toFixed(2)}deg)` : '';
            for (const node of this.motion) {
                node.style.transition = ease ? 'transform 160ms linear' : 'none';
                node.style.transform = transform;
            }
        }

        dispose() {
            this.disposed = true; this.clearTimer(this.timer);
            this.idle?.removeEventListener('pause', this.onRest);
            this.idle?.removeEventListener('emptied', this.onRest);
            this.document.removeEventListener?.('visibilitychange', this.onVisibility);
            this.stopSnow();
        }
    }

    const api = { ThemeManager, lookOnlyChange, headPose, HEAD_TRACKS };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (root) root.NodieThemeManager = api;
})(typeof window !== 'undefined' ? window : globalThis);
