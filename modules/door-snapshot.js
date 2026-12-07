/**
 * Frigate door picture: shown over Nod.ie's window for a few seconds when someone is at the door
 * (lib/frigate.js sends it only while she is on screen). Display only: the image lives in a blob URL
 * that is revoked when it is hidden; nothing is saved, logged or sent anywhere from the page.
 */
const DoorSnapshot = {
    MIN_MS: 3000, MAX_MS: 30000, MAX_BYTES: 512000,
    /** Validate a message from main; returns {bytes, place, ms} or null. */
    parse(message) {
        const image = message?.image;
        if (!(image instanceof Uint8Array) || image.byteLength < 4 || image.byteLength > this.MAX_BYTES || image[0] !== 0xff || image[1] !== 0xd8) return null;
        const place = typeof message.place === 'string' ? message.place.replace(/[\u0000-\u001f\u007f<>]/g, ' ').trim().slice(0, 40) : '';
        const ms = Number.isFinite(message.ms) ? Math.min(this.MAX_MS, Math.max(this.MIN_MS, message.ms)) : 10000;
        return { bytes: image, place, ms };
    },
    show(doc, message, timers = { setTimeout, clearTimeout }) {
        const shot = this.parse(message);
        if (!shot) return false;
        this.hide(doc, timers);
        const url = URL.createObjectURL(new Blob([shot.bytes], { type: 'image/jpeg' }));
        const box = doc.createElement('figure');
        box.id = 'door-snapshot'; box.setAttribute('role', 'img'); box.setAttribute('aria-label', shot.place ? `Camera picture from ${shot.place}` : 'Door camera picture');
        const img = doc.createElement('img'); img.src = url; img.alt = ''; img.draggable = false;
        box.appendChild(img);
        if (shot.place) { const caption = doc.createElement('figcaption'); caption.textContent = shot.place; box.appendChild(caption); }
        doc.body.appendChild(box);
        this.current = { box, url, timer: timers.setTimeout(() => this.hide(doc, timers), shot.ms) };
        return true;
    },
    hide(doc, timers = { setTimeout, clearTimeout }) {
        if (!this.current) return;
        timers.clearTimeout(this.current.timer);
        this.current.box.remove();
        URL.revokeObjectURL(this.current.url);
        this.current = null;
    }
};
if (typeof window !== 'undefined' && window.nodie?.onDoorSnapshot) {
    window.nodie.onDoorSnapshot(message => DoorSnapshot.show(document, message));
    // Gone off screen: take the picture down at once.
    window.nodie.onPresence?.(value => { if (value !== 'here') DoorSnapshot.hide(document); });
}
if (typeof module !== 'undefined') module.exports = DoorSnapshot;
