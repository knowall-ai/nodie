/**
 * Full-screen photo slideshow in her window (Immich, read-only; see lib/immich.js and docs/IMMICH.adoc).
 * Main finds the photos and keeps their ids; this page only ever sees a session token, a count and
 * each slide's image bytes, shown from a blob: URL that is revoked as soon as the slide changes.
 * Nothing is written to disk. Remote: Left/Right step through, Back (Escape) ends it. While it is
 * showing, body.photos pauses her ambient backdrop. It ends when presence goes away or main says stop.
 */
const SLIDESHOW_BACK = ['Escape', 'BrowserBack', 'GoBack', 'Backspace'];
class PhotoSlideshow {
    constructor({ bridge = typeof window !== 'undefined' ? window.nodie : null, doc = typeof document !== 'undefined' ? document : null, urls = typeof URL !== 'undefined' ? URL : null, timers = { set: (fn, ms) => setTimeout(fn, ms), clear: id => clearTimeout(id) } } = {}) {
        Object.assign(this, { bridge, doc, urls, timers });
        this.session = null; this.index = 0; this.count = 0; this.url = null; this.timer = null; this.request = 0;
        this.onKey = event => this.key(event);
    }
    get active() { return Boolean(this.session); }
    /** { session, count, slideSeconds } from main. */
    start({ session, count, slideSeconds = 8 } = {}) {
        if (typeof session !== 'string' || !Number.isInteger(count) || count < 1) return false;
        this.close(false);
        Object.assign(this, { session, count, index: 0, slideMs: Math.min(60, Math.max(4, Number(slideSeconds) || 8)) * 1000 });
        this.build();
        this.doc.body.classList.add('photos');
        this.root.hidden = false;
        this.doc.addEventListener('keydown', this.onKey, true);
        this.root.focus?.();
        void this.show(0, 1);
        return true;
    }
    build() {
        if (this.root) return;
        const d = this.doc, root = d.createElement('div');
        root.id = 'photo-slideshow'; root.tabIndex = -1; root.hidden = true;
        root.setAttribute('role', 'dialog'); root.setAttribute('aria-label', 'Photos');
        this.img = d.createElement('img'); this.img.alt = ''; this.img.decoding = 'async';
        this.caption = d.createElement('div'); this.caption.className = 'photo-caption';
        this.counter = d.createElement('div'); this.counter.className = 'photo-counter';
        const hints = d.createElement('div'); hints.className = 'photo-hints'; hints.setAttribute('aria-hidden', 'true');
        hints.textContent = '◀ ▶  Browse    Back  Close';
        root.append(this.img, this.caption, this.counter, hints);
        d.body.append(root);
        this.root = root;
    }
    /** Show slide `index`; a slide main skips (no longer showable) is passed over in `step`'s direction. */
    async show(index, step = 1, tries = 0) {
        if (!this.session || tries >= this.count) { if (tries >= this.count) this.close(); return; }
        const n = ((index % this.count) + this.count) % this.count, request = ++this.request, session = this.session;
        this.timers.clear(this.timer);
        let slide;
        try { slide = await this.bridge.photoSlide(session, n); } catch { slide = { skip: true }; }
        if (request !== this.request || session !== this.session) return;
        if (!slide || slide.stopped) { this.close(); return; }
        if (slide.skip || !(slide.bytes?.byteLength) || !['image/jpeg', 'image/png', 'image/webp'].includes(slide.type)) return this.show(n + step, step, tries + 1);
        const previous = this.url;
        this.url = this.urls.createObjectURL(new Blob([slide.bytes], { type: slide.type }));
        this.img.src = this.url;
        if (previous) this.urls.revokeObjectURL(previous);
        this.index = n;
        // Display-only text from Immich (date and place): textContent, never markup, never spoken.
        this.caption.textContent = typeof slide.caption === 'string' ? slide.caption.slice(0, 120) : '';
        this.counter.textContent = `${n + 1} of ${this.count}`;
        this.timer = this.timers.set(() => void this.show(this.index + 1, 1), this.slideMs);
    }
    key(event) {
        if (!this.session) return;
        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
            event.preventDefault(); event.stopImmediatePropagation();
            void this.show(this.index + (event.key === 'ArrowRight' ? 1 : -1), event.key === 'ArrowRight' ? 1 : -1);
        } else if (SLIDESHOW_BACK.includes(event.key)) {
            event.preventDefault(); event.stopImmediatePropagation();
            this.close();
        } else if (['ArrowUp', 'ArrowDown', 'Enter', ' '].includes(event.key)) {
            // The remote must not move focus behind the slideshow.
            event.preventDefault(); event.stopImmediatePropagation();
        }
    }
    /** End the slideshow; tell main (which forgets the ids) unless main asked. */
    close(tellMain = true) {
        const session = this.session;
        this.session = null; this.request++;
        this.timers.clear(this.timer); this.timer = null;
        this.doc?.removeEventListener('keydown', this.onKey, true);
        if (this.root) { this.root.hidden = true; this.img.removeAttribute('src'); this.caption.textContent = ''; this.counter.textContent = ''; }
        if (this.url) { this.urls.revokeObjectURL(this.url); this.url = null; }
        this.doc?.body.classList.remove('photos');
        // Its own session only: a late close from an old slideshow cannot end a newer one.
        if (session && tellMain) void this.bridge?.photosStop?.(session).catch(() => {});
    }
}
if (typeof window !== 'undefined') {
    window.PhotoSlideshow = PhotoSlideshow;
    // Wire to main once the page is up: show on 'photos-show', end on 'photos-stop' or presence away.
    if (window.nodie?.onPhotosShow) {
        const slideshow = new PhotoSlideshow();
        window.photoSlideshow = slideshow;
        window.nodie.onPhotosShow(value => slideshow.start(value));
        window.nodie.onPhotosStop(() => slideshow.close(false));
        window.nodie.onPresence?.(value => { if (value !== 'here') slideshow.close(); });
    }
}
if (typeof module !== 'undefined') module.exports = { PhotoSlideshow };
