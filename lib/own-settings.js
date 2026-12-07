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
const FRONT_MS = 3000, SHOWN_MS = 3000, POLL_MS = 100;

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
    sofa: "I can't open Sofa's settings. Use the Sofa menu for those."
};

class OwnSettings {
    constructor({ front, show, shown, close, sofa = null, logger, frontMs = FRONT_MS, shownMs = SHOWN_MS, pollMs = POLL_MS, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
        Object.assign(this, { front, show, shown, closePanel: close, sofa, logger, frontMs, shownMs, pollMs, sleep });
        this.working = false;
    }
    /** Run a parsed request ({ action, owner } from modules/settings-request.js). Never throws. */
    async run({ action, owner }) {
        const reply = (status, line, code) => {
            this.logger?.write(status === 'error' ? 'warn' : 'info', 'settings.voice', { stage: action, status, ...(code ? { code } : {}) });
            return { handled: true, action: 'settings', status, say: LINES[line], note: action === 'close' ? 'I was asked to close my settings.' : 'I was asked to open my settings.' };
        };
        if (owner === 'sofa') return reply('unsupported', 'sofa', 'sofa-settings');
        if (action === 'close') {
            if (!this.isShown()) return reply('ok', 'not-open');
            try { this.closePanel(); } catch { return reply('error', 'close-failed', 'close-failed'); }
            return reply('done', 'closed');
        }
        if (this.working) return reply('error', 'failed', 'in-progress');
        this.working = true;
        try {
            if (!await this.inFront()) {
                const brought = await this.bringToFront();
                if (brought !== 'front') return reply('error', brought, brought);
            }
            // Presence and privacy: checked again right before showing, after any wait.
            if (!this.isFront()) return reply('error', 'not-front', 'not-front');
            const already = this.isShown();
            try { await this.show(); } catch { return reply('error', 'failed', 'show-failed'); }
            // Off screen while the panel loads: main closes it unseen (show's permitted check); never success.
            await this.waitFor(() => this.isShown() || !this.isFront(), this.shownMs);
            if (!this.isFront()) {
                if (this.isShown()) { try { this.closePanel(); } catch { /* best effort */ } }
                return reply('error', 'not-front', 'left-screen');
            }
            if (!this.isShown()) return reply('error', 'failed', 'not-shown');
            return reply('done', already ? 'already' : 'opened');
        } finally { this.working = false; }
    }
    isFront() { try { return Boolean(this.front()); } catch { return false; } }
    isShown() { try { return Boolean(this.shown()); } catch { return false; } }
    /** On screen, and not one half of Sofa's picture-in-picture (a corner is not the front). */
    async inFront() {
        if (!this.isFront()) return false;
        if (!this.sofa || !await this.sofa.available()) return true;
        try {
            const { pip } = await this.sofa.list({ fresh: true });
            return !(pip && (pip.inset === SELF || pip.base === SELF));
        } catch { return true; }
    }
    /**
     * Ask Sofa to bring her to the front and wait until she is on screen. Resolves 'front', or the line to
     * speak: 'not-here' (no Sofa and she is not on screen), 'not-front' (Sofa did not bring her in time), ...
     */
    async bringToFront() {
        if (!this.sofa || !await this.sofa.available()) return this.isFront() ? 'front' : 'not-here';
        try { await this.sofa.send({ v: 1, cmd: 'open', appId: SELF }); }
        catch (error) {
            const code = error instanceof SofaError ? error.code : 'failed';
            if (['unavailable', 'untrusted'].includes(code)) return this.isFront() ? 'front' : 'not-here';
            return code === 'locked' ? 'locked' : code === 'rate_limited' ? 'rate-limited' : 'not-front';
        } finally { if (this.sofa) this.sofa.cache = null; }
        return await this.waitFor(() => this.isFront(), this.frontMs) ? 'front' : 'not-front';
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
