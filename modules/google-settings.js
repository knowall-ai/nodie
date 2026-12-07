/**
 * Settings → Connections → Google account (settings.html #sec-google, a row of the Connections
 * list), on the desktop window and the TV panel.
 * Sign in with a code shown on screen (OAuth device flow, lib/google-account.js), then pick which
 * YouTube subscriptions Nodie announces new videos from (lib/youtube-channels.js).
 *
 * This page only ever sees the status (state, a first name, the code to type) and channel ids
 * and titles: tokens stay in the main process. Remote-friendly: every action is a button or a
 * checkbox, and focus moves to the next sensible button when the one in use disappears.
 */
(() => {
    const api = window.nodie, ui = window.NodieSettingsUi;
    const el = id => document.getElementById(id);
    const section = el('sec-google');
    if (!api?.googleStatus || !section) return;
    const make = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };
    const clean = err => String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    const visible = node => node && !node.disabled && !node.closest('[hidden]') && node.getClientRects().length > 0;
    // The YouTube announcer's limit (lib/youtube-channels.js MAX_FOLLOWED).
    const MAX_FOLLOWED = 30;
    let status = null, followed = [], fetched = null, channelsIntro = '';

    const STATUS_TEXT = {
        checking: 'Checking…',
        unconfigured: "Google sign-in isn't set up on this computer yet. Whoever looks after Nodie can follow the Google guide in her documentation.",
        'signed-out': 'Not signed in.',
        waiting: 'Waiting for you to sign in…'
    };
    const plural = (n, word) => `${n.toLocaleString('en-GB')} ${word}${n === 1 ? '' : 's'}`;

    /** For the TV section list ("Signed in", "Not signed in"): modules/settings-tv.js reads it. */
    function publish() {
        const shared = window.NodieSettingsState || (window.NodieSettingsState = {});
        shared.google = status ? { state: status.state } : undefined;
        document.dispatchEvent(new CustomEvent('nodie-settings-data', { detail: 'google' }));
    }

    function render(next) {
        if (next) status = next;
        const before = document.activeElement, hadFocus = section.contains(before);
        const state = status?.state || 'checking';
        const signedIn = state === 'signed-in', waiting = state === 'waiting';
        // Signed out or access removed: the previous account's subscriptions are not shown again.
        if (!signedIn && fetched) { fetched = null; el('google-channel-list').replaceChildren(); }
        const line = el('google-status');
        line.dataset.state = signedIn ? 'ok' : state === 'unconfigured' ? 'off' : state;
        line.textContent = signedIn ? (status.name ? `Signed in as ${status.name}.` : 'Signed in.') : STATUS_TEXT[state] || STATUS_TEXT.checking;
        // The row's chip, like the other connections': the TV list's words, with the name when signed in.
        const pill = el('google-pill');
        if (pill) {
            pill.textContent = signedIn && status.name ? `Signed in as ${status.name}` : waiting ? 'Signing in…' : window.NodieSettingsCopy?.listStatus?.({ google: state }).google || 'Checking…';
            pill.dataset.tone = signedIn ? 'ok' : 'unknown';
        }
        const message = el('google-message');
        message.textContent = status?.message || ''; message.hidden = !status?.message;
        el('google-device').hidden = !waiting;
        if (waiting) {
            el('google-url').textContent = status.url;
            el('google-code').textContent = status.code;
            const until = new Date(status.expiresAt);
            el('google-expiry').textContent = Number.isFinite(until.getTime()) ? `The code works until ${until.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}.` : '';
        }
        el('google-sign-in').hidden = !(state === 'signed-out');
        el('google-cancel').hidden = !waiting;
        el('google-fetch').hidden = !signedIn;
        el('google-sign-out').hidden = !signedIn;
        el('google-channels').hidden = !(signedIn && fetched);
        const note = el('google-followed'), on = followed.filter(channel => channel.enabled).length;
        note.hidden = on === 0;
        note.textContent = on ? `Nodie tells you about new videos from ${plural(on, 'channel')}.` : '';
        // The button in use went away (signed in, cancelled): give the remote the next one.
        if (hadFocus && !visible(before)) (['google-cancel', 'google-fetch', 'google-sign-in', 'google-sign-out'].map(el).find(visible) || section.querySelector('.tv-connection-open') || section).focus();
        publish();
    }

    function fail(err) {
        const text = clean(err);
        el('google-message').textContent = text; el('google-message').hidden = false;
        ui?.toast(text, 'error');
    }
    /** Run an action with its button disabled, so a second OK press does nothing. */
    async function busy(button, label, work) {
        const text = button.textContent;
        button.disabled = true; if (label) button.textContent = label;
        try { return await work(); } catch (err) { fail(err); return undefined; }
        finally { button.disabled = false; button.textContent = text; }
    }

    async function load() {
        const [next, saved] = await Promise.all([api.googleStatus(), api.googleFollowedChannels().catch(() => [])]);
        followed = Array.isArray(saved) ? saved : [];
        render(next);
    }

    function updateAll() {
        const boxes = [...el('google-channel-list').querySelectorAll('input[type="checkbox"]')], ticked = boxes.filter(box => box.checked).length;
        el('google-all').checked = boxes.length > 0 && ticked === boxes.length;
        el('google-all').indeterminate = ticked > 0 && ticked < boxes.length;
        // Nodie follows up to 30 channels, counting ones added some other way: say so before Save.
        const others = fetched ? followed.filter(channel => !fetched.some(item => item.id === channel.id)).length : 0;
        const over = ticked + others > MAX_FOLLOWED;
        el('google-channels-status').textContent = !fetched ? '' : over ? `That's ${plural(ticked + others, 'channel')}. Nodie can follow up to ${MAX_FOLLOWED}: untick ${ticked + others - MAX_FOLLOWED} to save.` : channelsIntro;
        el('google-channels-status').classList.toggle('note', over);
        el('google-save').disabled = !fetched || over;
    }
    function showChannels(result) {
        fetched = result.channels;
        const list = el('google-channel-list'), chosen = new Set(followed.map(channel => channel.id));
        const tv = document.documentElement.classList.contains('tv');
        list.replaceChildren(...fetched.map(channel => {
            const box = make('input', { type: 'checkbox', checked: chosen.has(channel.id) });
            box.dataset.channel = channel.id;
            box.addEventListener('change', updateAll);
            // The TV layout shows On/Off beside a switch (settings-tv.css); these rows arrive after it decorated the page.
            return make('label', { className: 'google-channel' }, box, ...(tv ? [make('span', { className: 'tv-state' })] : []), make('span', { textContent: channel.title }));
        }));
        channelsIntro = !fetched.length ? "This account doesn't subscribe to any YouTube channels yet."
            : result.truncated ? `Showing the first ${plural(fetched.length, 'subscription')}. Tick up to 30 channels for Nodie to tell you about.`
                : `${plural(fetched.length, 'subscription')}. Tick up to 30 channels for Nodie to tell you about.`;
        el('google-all').closest('label').hidden = !fetched.length;
        el('google-save').hidden = !fetched.length;
        updateAll();
        render();
    }

    el('google-sign-in').addEventListener('click', event => busy(event.currentTarget, 'Getting a code…', async () => render(await api.googleSignIn())));
    el('google-cancel').addEventListener('click', event => busy(event.currentTarget, null, async () => render(await api.googleCancelSignIn())));
    el('google-fetch').addEventListener('click', event => busy(event.currentTarget, 'Getting your subscriptions…', async () => {
        showChannels(await api.googleSubscriptions());
        el('google-channel-list').querySelector('input')?.focus();
    }));
    el('google-sign-out').addEventListener('click', event => busy(event.currentTarget, null, async () => {
        const sure = await (ui?.confirm('Sign out of Google? Nodie will stop reading your YouTube subscriptions. The channels you chose stay saved.', 'Sign out', 'Stay signed in') ?? true);
        if (!sure) return;
        const result = await api.googleSignOut();
        fetched = null;
        render(result);
        ui?.toast(result.revoked ? 'Signed out' : "Signed out here. Google couldn't be told, so you can also remove Nodie at myaccount.google.com/permissions.", result.revoked ? 'ok' : 'error');
    }));
    el('google-all').addEventListener('change', event => {
        for (const box of el('google-channel-list').querySelectorAll('input[type="checkbox"]')) box.checked = event.currentTarget.checked;
        updateAll();
    });
    el('google-save').addEventListener('click', event => busy(event.currentTarget, 'Saving…', async () => {
        const ticked = [...el('google-channel-list').querySelectorAll('input:checked')].map(box => box.dataset.channel);
        // Channels followed some other way (not in this account's subscriptions) are left as they are.
        const saved = await api.googleFollowChannels(fetched, ticked);
        followed = saved;
        render();
        ui?.toast('Saved');
    }));

    api.onGoogleStatus?.(next => render(next));
    // The TV layout reloads a section when it is opened: this row is in Connections.
    document.addEventListener('nodie-section-open', event => { if (event.detail === 'sec-connections') load().catch(fail); });
    load().catch(() => { el('google-status').textContent = "Nodie can't show the Google account right now."; });
})();
