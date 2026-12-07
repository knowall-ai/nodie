/**
 * Her own Settings panel by voice: "Nodie, open your settings", "Nodie settings", "close your settings".
 * The same panel as the remote's gear button (main's showSettings), with no model turn, so she never only
 * claims it: the spoken reply is the real outcome.
 *
 * Settings follows the presence rules: it opens only while she is on screen (presence `here` and her window
 * visible). Asked from Sofa's mic or wake word while Sofa (or anything else) is in front, or while she is in a
 * picture-in-picture corner, she first asks Sofa to bring her to the front with {"v":1,"cmd":"open","appId":"nodie"}
 * over the control socket (lib/sofa-screen.js), waits (bounded) until she is on screen, then opens it.
 * Without Sofa she opens it only if she is already on screen. Sofa's own settings cannot be opened from here.
 *
 * Options (all supplied by main):
 *   front(): she is on screen: presence `here`, her window shown and not minimised.
 *   show(): open (or focus) the Settings panel, as the gear button does. May throw.
 *   shown(): the Settings panel is open and visible.
 *   close(): close the Settings panel.
 *   sofa: the SofaScreen (available(), list(), send()); optional.
 */
const { SofaError } = require('./sofa-screen');
const SELF = 'nodie';
// The picture-in-picture check asks Sofa at most every 750 ms (about four list requests in the 3 s bound).
const FRONT_MS = 3000, SHOWN_MS = 3000, POLL_MS = 100, PIP_POLL_MS = 750;

const LINES = {
    opened: 'Here are my settings.',
    already: 'My settings are open.',
    closed: 'Closed my settings.',
    'not-open': "My settings aren't open.",
    'not-here': "I need to be on the screen first. Open me from the launcher, then ask again.",
    'not-front': "I couldn't come to the front, so I haven't opened my settings.",
    locked: "The TV is locked, so I can't open my settings.",
    'rate-limited': "That's a lot of screen changes at once. Give it a moment and try again.",
    failed: "I couldn't open my settings.",
    'close-failed': "I couldn't close my settings.",
    // "Close your settings" while an open is still on its way (waiting for Sofa to bring her forward).
    'wont-open': "OK, I won't open them.",
    // An open overtaken by a newer request: neutral, so it never contradicts what that request says.
    superseded: 'OK.',
    sofa: "I can't open Sofa's settings. Use the Sofa menu for those."
};

class OwnSettings {
    /** cancel(): drop a panel this request opened that has not shown yet (main destroys it unseen). */
    constructor({ front, show, shown, close, cancel = () => {}, sofa = null, logger, frontMs = FRONT_MS, shownMs = SHOWN_MS, pollMs = POLL_MS, pipPollMs = PIP_POLL_MS, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
        Object.assign(this, { front, show, shown, closePanel: close, cancelPanel: cancel, sofa, logger, frontMs, shownMs, pollMs, pipPollMs, now, sleep });
        // One operation token: a close, or a newer open, overtakes an open still in flight.
        this.op = 0; this.opening = null;
    }
    /** Run a parsed request ({ action, owner } from modules/settings-request.js). Never throws. */
    async run({ action, owner }) {
        const reply = (status, line, code) => {
            this.logger?.write(status === 'error' ? 'warn' : 'info', 'settings.voice', { stage: action, status, ...(code ? { code } : {}) });
            return { handled: true, action: 'settings', status, say: LINES[line], note: action === 'close' ? 'I was asked to close my settings.' : 'I was asked to open my settings.' };
        };
        if (owner === 'sofa') return reply('unsupported', 'sofa', 'sofa-settings');
        if (action === 'close') {
            if (this.opening !== null) {
                // Overtake the open in flight: it stops at its next step and never shows the panel.
                this.op++; this.opening = null;
                try { this.cancelPanel(); } catch { /* best effort */ }
                if (!this.isShown()) { try { this.closePanel(); } catch { /* nothing was showing */ } return reply('ok', 'wont-open', 'open-cancelled'); }
            }
            const open = this.isShown();
            // Closed either way: a panel still loading must not appear after "My settings aren't open."
            try { this.closePanel(); } catch { if (open) return reply('error', 'close-failed', 'close-failed'); }
            return open ? reply('done', 'closed') : reply('ok', 'not-open');
        }
        const op = ++this.op; this.opening = op;
        const live = () => op === this.op;
        let showing = false;
        // Overtaken (a close, or a newer open): end quietly. A close has already dropped the panel; a newer open owns it.
        const overtaken = () => reply('cancelled', 'superseded', 'superseded');
        // Any unsuccessful end after show(): the panel this request started is dropped, so it can never open later.
        const fail = (line, code) => { if (!live()) return overtaken(); if (showing) { try { this.cancelPanel(); } catch { /* best effort */ } } return reply('error', line, code); };
        try {
            const where = await this.where();
            if (!live()) return overtaken();
            if (where !== 'front') {
                const brought = await this.bringToFront(where === 'pip', live);
                if (!live()) return overtaken();
                if (brought !== 'front') return fail(brought, brought);
            }
            // Presence and privacy: checked again right before showing, after any wait.
            if (!this.isFront()) return fail('not-front', 'not-front');
            const already = this.isShown();
            showing = true;
            try { await this.show(); } catch { return fail('failed', 'show-failed'); }
            if (!live()) return overtaken();
            // Off screen while the panel loads: main destroys it unseen (show's permitted check); never success.
            await this.waitFor(() => this.isShown() || !this.isFront() || !live(), this.shownMs);
            if (!live()) return overtaken();
            if (!this.isFront()) {
                if (this.isShown()) { try { this.closePanel(); } catch { /* best effort */ } }
                return fail('not-front', 'left-screen');
            }
            if (!this.isShown()) return fail('failed', 'not-shown');
            return reply('done', already ? 'already' : 'opened');
        } finally { if (this.opening === op) this.opening = null; }
    }
    isFront() { try { return Boolean(this.front()); } catch { return false; } }
    isShown() { try { return Boolean(this.shown()); } catch { return false; } }
    /** 'front', 'pip' (on screen but one half of Sofa's picture-in-picture: a corner is not the front) or 'away'. */
    async where() {
        if (!this.isFront()) return 'away';
        return await this.pipState() === 'pip' ? 'pip' : 'front';
    }
    /** Sofa's picture-in-picture: 'pip' when she is in it, 'clear', or 'unknown' (no Sofa, or no answer). */
    async pipState() {
        if (!this.sofa || !await this.sofa.available()) return 'unknown';
        try {
            const { pip } = await this.sofa.list({ fresh: true });
            return pip && (pip.inset === SELF || pip.base === SELF) ? 'pip' : 'clear';
        } catch { return 'unknown'; }
    }
    /**
     * Ask Sofa to bring her to the front and wait (bounded) until she really is: on screen and, if she was in a
     * corner, out of the picture-in-picture. Resolves 'front', or the line to speak: 'not-here' (no Sofa and she
     * is not on screen), 'not-front' (Sofa did not bring her forward in time), 'locked', 'rate-limited'.
     */
    async bringToFront(wasPip = false, live = () => true) {
        if (!this.sofa || !await this.sofa.available()) return this.isFront() ? 'front' : 'not-here';
        const deadline = this.now() + this.frontMs;
        try { await this.sofa.send({ v: 1, cmd: 'open', appId: SELF }); }
        catch (error) {
            const code = error instanceof SofaError ? error.code : 'failed';
            if (['unavailable', 'untrusted'].includes(code)) return this.isFront() && !wasPip ? 'front' : 'not-here';
            return code === 'locked' ? 'locked' : code === 'rate_limited' ? 'rate-limited' : 'not-front';
        } finally { this.sofa.cache = null; }
        if (!await this.waitFor(() => this.isFront() || !live(), Math.max(0, deadline - this.now())) || !live()) return 'not-front';
        if (!wasPip) return 'front';
        // Still in the corner straight after the request: ask Sofa again, spaced out (Sofa allows ten requests a minute).
        // 'unknown' (Sofa stopped answering) is taken as front: she is on screen and nothing more can be checked.
        for (;;) {
            if (!live()) return 'not-front';
            if (await this.pipState() !== 'pip') return 'front';
            if (this.now() + this.pipPollMs > deadline) return 'not-front';
            await this.sleep(this.pipPollMs);
        }
    }
    async waitFor(predicate, ms) {
        for (let waited = 0; ; waited += this.pollMs) {
            if (predicate()) return true;
            if (waited >= ms) return false;
            await this.sleep(this.pollMs);
        }
    }
}

module.exports = { OwnSettings, LINES, FRONT_MS, SHOWN_MS };
