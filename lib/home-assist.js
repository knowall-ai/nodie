/**
 * Home Assistant's own sentence matcher (Assist, the built-in conversation agent, not an LLM) for addressed home
 * requests: "Hey Nodie, turn off the lights in the lounge" is understood by Home Assistant with its own names,
 * aliases and areas, instead of a hand-written parser here.
 *
 * Nothing is sent to Assist's action endpoint until Nod.ie has checked what it would act on:
 *   1. preview: the sentence goes to Assist's debug command (WebSocket conversation/agent/homeassistant/debug), which
 *      matches it without acting and reports the intent, its slots and the entities it targets;
 *   2. policy (decide): only lights, switches (plugs), covers and climate, through the same risk check as every other
 *      voice change; media players never; no lock control by voice (refused aloud as lock-disabled); opening a cover
 *      only from push-to-talk or after a spoken confirmation, and never from a low-confidence wake;
 *   3. the same fail-closed intent check as control_home_device, on those entities;
 *   4. only then /api/conversation/process (agent conversation.home_assistant, language en). If Home Assistant reports
 *      acting on anything that was not checked, the reply says nothing was confirmed and the mismatch is logged.
 * A sentence Assist does not match (no_intent_match, no_valid_targets), a device it may not act on that is not a lock or
 * security device (a media player, a fan), or a change the intent check does not allow goes to the model as before,
 * with its own tools and checks; Assist never acts on it.
 * Codes only are logged (home-assist.*); never the words.
 */
const WebSocket = require('ws');
const { checkedEndpoint } = require('../unmute-service/kit/hosts.cjs');
const { matchedBy, KINDS } = require('../unmute-service/home-assistant.cjs');

const AGENT = 'conversation.home_assistant';
// Assist may act on these kinds of device; everything else (media players above all) is refused here, whatever
// Home Assistant would allow.
const ASSIST_DOMAINS = new Set(['light', 'switch', 'cover', 'climate']);
// Intents that only read.
const QUERY_INTENTS = new Set(['HassGetState', 'HassClimateGetTemperature']);
// Asked elsewhere, never of Home Assistant: the weather (Met Office) and the time and date (her own clock). Such a sentence
// is not sent to Assist at all; if Assist still matches one of these intents, it is the model's turn.
const OWN_ROUTE_INTENTS = new Set(['HassGetWeather', 'HassGetCurrentTime', 'HassGetCurrentDate']);
const OWN_ROUTE = /\b(?:weather|forecast|rain(?:ing|y)?|snow(?:ing|y)?|sunny|windy|cloudy|storms?|umbrella|(?:hot|cold|warm|chilly|wet|dry|nice|freezing) (?:is it )?(?:outside|outdoors|out)|(?:the )?temp(?:erature)? (?:outside|outdoors|out there)|outside temp(?:erature)?|how(?:'s| is) (?:the day|today) looking|what(?:'s| is) it like (?:outside|outdoors|out there|out)|how many degrees(?! (?:is it )?in(?:side)?\b)|is it (?:hot|cold|warm|chilly|freezing|pouring|wet|dry|nice|sunny|icy)(?: (?:today|tonight|tomorrow|now|later|out|outside|outdoors|this \w+))?(?=\s*[?.!]*$)|(?:wet|dry) (?:today|tomorrow|tonight|later|this)|drizzl\w*|icy|frosty|foggy|misty|what(?:'s| is) the (?:current )?(?:time|date|day|hour|year|month)|(?:what|which) day of the week|is (?:it|today|tomorrow) (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|the weekend)|what (?:time|date|day|year|month|hour)|what(?:'s| is) today|today's date|the (?:current )?(?:time|date)|current (?:time|date)|time please|(?:time|date|day|year|month) is it|tell me the (?:current )?(?:time|date|day|hour|year|month))\b/i;
// Curly and other apostrophes (as speech-to-text writes them) are straightened before OWN_ROUTE, YES and NEGATION.
const straighten = text => String(text ?? '').replace(/[‘’‛ʼʹ`´′＇]/g, "'");
// Any negation anywhere in the words or a reading of them, punctuation ignored: never a home command here, the model
// answers. Deliberately broad (it does not try to tell a prohibition from "don't forget to turn the lights off"):
// a wrong refusal costs a model turn; a missed prohibition could switch something the person said not to.
const { negated, wakeRefusal } = require('./home-command');
// Asked to lock or unlock a door, gate or lock ("can't you unlock the front door", "why not lock the gate"): refused
// aloud even when the words are negated, so such a turn hears the lock refusal instead of a silent model turn. Any other
// lock ("don't lock the screen", "the lock picking lawyer", "why doesn't the lock work") is the model's.
const LOCK_ASK = /\b(?:un)?lock (?:up )?(?:the |my |our |this |that )?(?:[a-z]+ ){0,2}(?:doors?|gates?|locks?|deadbolts?|latch(?:es)?)\b/i;
// A wake below this detector score is "low confidence": never enough for a cover (voice/wake_word.py score).
const SURE_WAKE = 0.8;
// How long "…, are you sure?" waits for a yes.
const CONFIRM_MS = 30000;
// Only a plain yes: "yes, but in ten minutes" or "yes, the back door" is not a yes to this change.
const YES = /^\W*(?:yes|yeah|yep|yup|sure|confirm(?:ed)?|do it|go ahead|please do|that's right|correct)(?:\W+(?:yes|please|do it|go ahead|thanks|thank you|nod(?:ie|y)))*\W*$/i;
// The slots of a light change the intent check sees (where it is and the brightness); any other setting is not checked.
const LIGHT_SET_CHECKED = new Set(['brightness', 'area', 'floor', 'name', 'domain', 'device_class']);
const PREVIEW_MS = 3000;
const MAX_PAYLOAD = 256 * 1024;

const websocketUrl = url => { const u = new URL(url); u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'; u.pathname = u.pathname.replace(/\/$/, '') + '/api/websocket'; return u.toString(); };
const ENTITY_ID = /^[a-z_]+\.[a-z0-9_]+$/;
const short = (value, max = 80) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';

/** What an intent does to a device of this kind, as the intent check and the policy name it; null: not allowed. */
function actionFor(intent, domain) {
    if (domain === 'cover') return { HassTurnOn: 'open', HassTurnOff: 'close', HassSetPosition: 'set_position' }[intent] || null;
    if (domain === 'climate') return { HassTurnOn: 'turn_on', HassTurnOff: 'turn_off', HassClimateSetTemperature: 'set_temperature' }[intent] || null;
    return { HassTurnOn: 'turn_on', HassTurnOff: 'turn_off', HassLightSet: domain === 'light' ? 'set_light' : null }[intent] || null;
}

/**
 * The rule:
 *   - no lock control by voice: any lock among the targets is refused (lock-disabled), whatever else is named;
 *   - every target must be a light, switch, cover or climate device, pass the usual risk check (Home Assistant names,
 *     device classes and group members), and all targets must be of one kind; at most ten, and several switches only
 *     when every one is a plug (as control_home_device);
 *   - covers: blinds, curtains, shades, shutters and awnings only (never garage doors, gates or doors);
 *   - a cover never from a wake word the detector scored below 0.8 (or did not score);
 *   - a temperature only within 5-35 degrees;
 *   - opening a cover or setting its position: push-to-talk, or an explicit yes to "…, are you sure?" within 30 s (the
 *     yes itself pressed, named or a confident wake).
 * Returns { kind: 'act', action, entities } | { kind: 'confirm', action, entities } | { kind: 'refused', code } |
 * { kind: 'fallback', code }.
 */
function decide({ intent, entities, how, wakeScore, value, confirmed = false, risk }) {
    if (!entities.length) return { kind: 'fallback', code: 'no-targets' };
    const domains = new Set(entities.map(e => e.domain));
    if (domains.has('lock')) return { kind: 'refused', code: 'lock-disabled' };
    if (![...domains].every(d => ASSIST_DOMAINS.has(d))) return { kind: 'refused', code: domains.has('media_player') ? 'media' : 'domain' };
    if (domains.size > 1) return { kind: 'refused', code: 'mixed' };
    // As control_home_device: at most ten devices, and switches one at a time unless every one is a plug.
    if (entities.length > 10) return { kind: 'refused', code: 'too-many' };
    if (entities.length > 1 && domains.has('switch') && !entities.every(e => e.attributes?.device_class === 'outlet')) return { kind: 'refused', code: 'switches' };
    const [domain] = domains, action = actionFor(intent, domain);
    if (!action) return { kind: 'refused', code: 'action' };
    for (const e of entities) { const reason = risk(e); if (reason) return { kind: 'refused', code: reason }; }
    if (domain === 'cover' && how === 'wake' && !(Number.isFinite(wakeScore) && wakeScore >= SURE_WAKE)) return { kind: 'refused', code: 'unsure-wake' };
    // A temperature outside 5-35 degrees is refused, as by control_home_device.
    if (action === 'set_temperature' && !(Number.isFinite(value) && value >= 5 && value <= 35)) return { kind: 'refused', code: 'value' };
    // Setting a cover's position can open it, so it counts as opening.
    const sensitive = action === 'open' || action === 'set_position';
    if (sensitive && how !== 'push-to-talk' && !confirmed) return { kind: 'confirm', action, entities };
    return { kind: 'act', action, entities };
}
class HomeAssist {
    /**
     * ha: the skill's HomeAssistant client (url, token, allowRemote, api(), discover(), risk()).
     * WebSocketImpl, lookup: test seams. logger: codes only.
     */
    constructor({ ha, WebSocketImpl = WebSocket, lookup, logger, now = Date.now, previewMs = PREVIEW_MS }) {
        Object.assign(this, { ha, WebSocketImpl, lookup, logger, now, previewMs });
        this.pending = null;
    }
    log(code, fields = {}) { this.logger?.write('info', 'home-assist', { code, ...fields }); }

    /** Assist's match for a sentence, without acting: { match, intent, slots, targets: [entity ids] } or null on failure. */
    async preview(text, { signal } = {}) {
        const checked = await checkedEndpoint(this.ha.url, { allowRemote: this.ha.allowRemote === true, lookup: this.lookup });
        if (checked.refusal) { this.log('preview-refused', { status: checked.refusal }); return null; }
        return new Promise(resolve => {
            let ws, done = false;
            const finish = value => {
                if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener?.('abort', abort);
                try { ws?.removeAllListeners?.(); ws?.on?.('error', () => {}); ws?.terminate?.(); } catch { /* closed */ }
                resolve(value);
            };
            const abort = () => finish(null);
            const timer = setTimeout(() => { this.log('preview-timeout'); finish(null); }, this.previewMs);
            signal?.addEventListener?.('abort', abort, { once: true });
            try { ws = new this.WebSocketImpl(websocketUrl(this.ha.url), { followRedirects: false, handshakeTimeout: this.previewMs, maxPayload: MAX_PAYLOAD, perMessageDeflate: false, ...(checked.lookup ? { lookup: checked.lookup } : {}) }); }
            catch { return finish(null); }
            ws.on('error', () => finish(null));
            ws.on('close', () => finish(null));
            ws.on('message', raw => {
                let msg; try { msg = JSON.parse(raw.toString('utf8')); } catch { return finish(null); }
                if (msg?.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: this.ha.token }));
                else if (msg?.type === 'auth_ok') ws.send(JSON.stringify({ id: 1, type: 'conversation/agent/homeassistant/debug', sentences: [text], language: 'en' }));
                else if (msg?.type === 'auth_invalid') { this.log('preview-unauthorized'); finish(null); }
                else if (msg?.type === 'result' && msg.id === 1) finish(msg.success === true ? readPreview(msg.result) : null);
            });
        });
    }

    /** Assist acting on the sentence (only after decide() and the intent check). The parsed response, or null. */
    /** { lost: true } when the request may have reached Home Assistant but no answer came back; { refused: true } when it was refused. */
    async process(text, { signal } = {}) {
        try { return await this.ha.api('/api/conversation/process', { method: 'POST', body: { text, language: 'en', agent_id: AGENT }, signal }); }
        catch (error) {
            const code = typeof error?.code === 'string' ? error.code : 'failed';
            this.log('process-failed', { status: code });
            // Refused before it ran (bad request, token, not allowed to connect) changed nothing; anything else may have.
            return ['rejected', 'unauthorized', 'remote-host', 'insecure-remote'].includes(code) ? { refused: true } : { lost: true };
        }
    }

    /**
     * One addressed turn. text: the utterance after the wake-lead strip; ctx: { how, wakeScore, addressed, authorize,
     * leads (other readings of a woken lead to try), signal }. Returns { say } when Assist handled it (spoken, no model
     * turn), or null: the model answers as before.
     */
    async handle(text, ctx) {
        const { how = null, wakeScore = null, authorize, signal } = ctx;
        // "Yes" to "…, are you sure?": the pending change, re-checked against a fresh preview, then done.
        // ctx.pending: the caller took it at the start of the turn (local voice), so it never outlives that turn.
        const pending = ctx.pending !== undefined ? ctx.pending : this.pending; this.pending = null;
        // An unsure wake's yes confirms nothing, and the change is not kept: the reply asks for the whole request again.
        // A negation anywhere ("don't turn the lights off", also behind a misheard lead or after the command) is never a
        // home command, nor a yes.
        // A woken turn whose lead is not her name, or that opens with a negation, is the model's (lib/home-command.js).
        const wakeOff = how === 'wake' ? wakeRefusal(text, ctx.heard) : null;
        const heardLead = !!wakeOff;
        if ((heardLead || [text, ctx.heard, ...(ctx.leads || [])].some(negated)) && [text, ctx.heard].some(t => LOCK_ASK.test(straighten(t)))) { if (pending) this.log('confirm-dropped'); this.log('refused', { outcome: 'lock-disabled' }); return { say: refusal('lock-disabled') }; }
        if (heardLead || [text, ctx.heard, ...(ctx.leads || [])].some(negated)) { if (pending) this.log('confirm-dropped'); this.log('fallback', { outcome: wakeOff === 'unknown-lead' ? 'unknown-lead' : 'prohibited' }); return null; }
        if (pending && this.now() - pending.at <= CONFIRM_MS && YES.test(straighten(text))) {
            if (how === 'wake' && !(Number.isFinite(wakeScore) && wakeScore >= SURE_WAKE)) { this.log('refused', { outcome: 'unsure-wake' }); return { say: "I wasn't sure that yes was for me, so nothing was changed. Press the button and ask again." }; }
            return this.act(pending.text, { ...ctx, confirmed: true, expect: pending });
        }
        if (pending) this.log('confirm-dropped');
        return this.act(text, ctx);
    }

    async act(text, { how = null, wakeScore = null, authorize, warm, room = '', leads = [], nameLed = false, droppedWord = false, confirmed = false, expect = null, signal } = {}) {
        // A woken turn's other readings (its misheard lead dropped) are tried only if the words as they are do not match,
        // and only when every matching reading agrees on the intent and devices.
        if (OWN_ROUTE.test(straighten(text).replace(/\s+/g, ' '))) { this.log('fallback', { outcome: 'own-route' }); return null; }
        leads = leads.filter(lead => !negated(lead));
        let preview = await this.preview(text, { signal });
        if (preview === null) return null;
        let said = text;
        if (!preview.match && leads.length) {
            const found = [];
            for (const lead of leads) { const p = await this.preview(lead, { signal }); if (p?.match) found.push({ p, lead }); }
            const key = ({ p }) => JSON.stringify([p.intent, p.targets]);
            if (found.length && found.every(f => key(f) === key(found[0]))) { preview = found[0].p; said = found[0].lead; }
        }
        if (!preview.match) { this.log('fallback', { outcome: 'no-match' }); return null; }
        if (OWN_ROUTE_INTENTS.has(preview.intent)) { this.log('fallback', { outcome: 'own-route' }); return null; }
        // No lock control by voice: any lock Assist lists is refused aloud, before anything else is checked, so a lock that is
        // excluded from Nod.ie or named with no room is refused the same way rather than left to the model.
        if (!QUERY_INTENTS.has(preview.intent) && preview.listed.some(id => id.startsWith('lock.'))) { this.log('refused', { outcome: 'lock-disabled', count: preview.listed.length }); return { say: refusal('lock-disabled') }; }
        // "Lights off" names no room, floor or device: it means this TV's room (NODIE_ROOM), never the whole home. With a room
        // set, the same words are matched again in that room; without one, the model decides (it asks which room).
        if (!QUERY_INTENTS.has(preview.intent) && !preview.slots.area && !preview.slots.floor && !preview.slots.name) {
            // A dropped lead that was not her name may have been the room ("Hey kitchen, lights off"): never this TV's room.
            // So may a word the voice service dropped before this (droppedWord): then no reading takes this TV's room.
            if (droppedWord || (said !== text && !nameLed)) { this.log('fallback', { outcome: 'lead-no-room' }); return null; }
            const place = short(room, 60);
            const inRoom = place ? await this.preview(`${said.replace(/[\s.!?]+$/, '')} in the ${place}`, { signal }) : null;
            if (!inRoom?.match || !inRoom.slots.area || inRoom.intent !== preview.intent) { this.log('fallback', { outcome: place ? 'room-no-match' : 'no-room' }); return null; }
            preview = inRoom; said = `${said.replace(/[\s.!?]+$/, '')} in the ${place}`;
        }
        if (QUERY_INTENTS.has(preview.intent)) {
            // Only about entities Nod.ie may read: an excluded entity (or a kind it never reads) stays private.
            // A question that names no entity Nod.ie can check is not answered here: the model answers it.
            if (!preview.listed.length) { this.log('refused', { outcome: 'query-no-entities' }); return null; }
            const readable = await this.ha.discover({ fresh: true }).then(list => new Set(list.map(e => e.id)), () => null);
            if (!readable || preview.listed.some(id => !readable.has(id))) { this.log('refused', { outcome: readable ? 'not-readable' : 'discover-failed' }); return null; }
            const response = await this.process(said, { signal });
            const speech = speechOf(response);
            if (response?.response?.response_type === 'query_answer' && speech) { this.log('query'); return { say: speech }; }
            // A reading intent that came back as an action was not checked: never spoken as done.
            if (response?.response?.response_type === 'action_done') { this.log('mismatch', { outcome: 'query-acted' }); return { say: "Home Assistant acted on something I didn't check, so I can't confirm what changed. Please check." }; }
            this.log('fallback', { outcome: 'query-unanswered' });
            return null;
        }
        const entities = await this.ha.discover({ fresh: true }).catch(() => null);
        if (!entities) { this.log('fallback', { outcome: 'discover-failed' }); return null; }
        const byId = new Map(entities.map(e => [e.id, e]));
        // Every entity Home Assistant lists for the sentence is checked (fail closed), not only those it marks matched; an
        // entity Nod.ie cannot see (excluded in the setup, or not a readable kind) is refused.
        const unknown = preview.listed.filter(id => !byId.has(id));
        const listed = preview.listed.filter(id => byId.has(id)).map(id => byId.get(id));
        const targets = preview.targets.filter(id => byId.has(id)).map(id => byId.get(id));
        if (!targets.length) { this.log('fallback', { outcome: 'no-targets' }); return null; }
        if (unknown.length) { this.log('refused', { outcome: unknown.some(id => id.startsWith('media_player.')) ? 'media' : 'unknown-target', count: unknown.length }); return null; }
        // The yes approves exactly what was asked about: the same intent, devices and value, or nothing.
        if (expect && JSON.stringify([preview.intent, [...preview.targets].sort(), preview.value ?? null]) !== JSON.stringify([expect.intent, [...expect.ids].sort(), expect.value ?? null])) { this.log('refused', { outcome: 'confirm-changed' }); return { say: 'That no longer matches what I asked about, so nothing was changed.' }; }
        // A temperature is checked in degrees Celsius (5-35): one in any other unit ("30 degrees Fahrenheit") is not checked
        // here, so it is the model's turn.
        if (preview.intent === 'HassClimateSetTemperature' && ((preview.unit !== undefined && !/^(?:c|celsius|centigrade|°c)$/i.test(preview.unit)) || /fahrenheit|kelvin|°\s*[fk]\b|\bdegrees? [fk]\b/i.test(said))) { this.log('fallback', { outcome: 'temperature-unit' }); return null; }
        // A unitless temperature is in Home Assistant's own unit: the Celsius check only holds when that unit is Celsius
        // (GET /api/config, unit_system.temperature). Fahrenheit, anything else, or no answer: the model's turn.
        if (preview.intent === 'HassClimateSetTemperature') {
            const unit = await this.ha.api('/api/config', { signal }).then(config => config?.unit_system?.temperature, () => null);
            if (typeof unit !== 'string' || !/^°?\s*c$/i.test(unit.trim())) { this.log('fallback', { outcome: 'temperature-unit' }); return null; }
        }
        // A light change is checked by its brightness only: a colour or colour temperature (or any other setting) cannot be
        // put to the intent check, so it is the model's turn with its own tool. The raw slot names count too, so a slot
        // readPreview drops (an object value, an odd name) cannot pass the allowlist.
        if (preview.intent === 'HassLightSet' && [...Object.keys(preview.slots), ...preview.slotKeys].some(key => !LIGHT_SET_CHECKED.has(key))) { this.log('fallback', { outcome: 'unchecked-setting' }); return null; }
        const decision = decide({ intent: preview.intent, entities: listed, value: preview.value, how, wakeScore, confirmed, risk: e => this.ha.risk(e, byId) });
        if (decision.kind === 'fallback') { this.log('fallback', { outcome: decision.code }); return null; }
        if (decision.kind === 'refused') {
            this.log('refused', { outcome: decision.code, count: listed.length });
            // Assist never acts on it. Locks, security and essential devices and an unsure wake are refused aloud; anything
            // else (a media player, another kind of device, too many) is the model's turn with its own tools and checks
            // (the TV volume, music, control_home_device), as before.
            return SPOKEN_REFUSALS.has(decision.code) ? { say: refusal(decision.code) } : null;
        }
        // The fail-closed intent check, on exactly what Home Assistant would act on.
        const proposal = { action: decision.action, ...(preview.value !== undefined ? { value: preview.value } : {}), devices: targets.map(label), requested: request(preview.slots, targets, entities) };
        if (!confirmed) {
            let allowed = false;
            // The intent check allows 4 s: the caller loads a cold chat model first, so the check never times out on the load.
            try { await warm?.(); allowed = (await authorize(proposal)) === true; } catch { allowed = false; }
            // Not authorised: nothing changed, and the model answers (it may ask what was meant), as before.
            if (!allowed) { this.log('refused', { outcome: 'intent', count: targets.length }); return null; }
        }
        if (decision.kind === 'confirm') {
            this.pending = { text: said, intent: preview.intent, ids: targets.map(e => e.id), value: preview.value ?? null, at: this.now() };
            this.log('confirm', { action: decision.action, count: targets.length });
            return { say: `${capital(verb(decision.action))} the ${names(targets)}, are you sure?` };
        }
        const response = await this.process(said, { signal });
        const type = response?.response?.response_type, data = response?.response?.data || {};
        if (type === 'error' && ['no_intent_match', 'no_valid_targets'].includes(data.code)) { this.log('fallback', { outcome: data.code }); return null; }
        if (response?.refused) return { say: "Home Assistant refused that, so nothing was changed." };
        // No answer, or an error after it started (it may have changed some devices): never "nothing changed", never retried.
        if (type !== 'action_done') { this.log('failed', { outcome: response?.lost ? 'lost' : typeof data.code === 'string' && /^[a-z_]{1,40}$/.test(data.code) ? data.code : 'not-done' }); return { say: `I asked Home Assistant, but I couldn't confirm whether the ${names(targets)} changed. Please check before asking again.` }; }
        const allowedIds = new Set(targets.map(e => e.id));
        // Home Assistant lists the areas and entities it acted on; only entities are compared (an area is not a device).
        const acted = [...(Array.isArray(data.success) ? data.success : []), ...(Array.isArray(data.failed) ? data.failed : [])].filter(t => t?.type === 'entity').map(t => t.id);
        if (acted.some(id => typeof id !== 'string' || !ENTITY_ID.test(id))) { this.log('mismatch', { outcome: 'bad-id' }); return { say: "Home Assistant acted on something I didn't check, so I can't confirm what changed. Please check." }; }
        // Done, but on no device it names: never spoken as done.
        if (!acted.length) { this.log('failed', { outcome: 'no-entities' }); return { say: `I asked Home Assistant, but I couldn't confirm whether the ${names(targets)} changed. Please check before asking again.` }; }
        if (acted.some(id => !allowedIds.has(id))) { this.log('mismatch', { count: acted.filter(id => !allowedIds.has(id)).length }); return { say: "Home Assistant acted on something I didn't check, so I can't confirm what changed. Please check." }; }
        const failed = Array.isArray(data.failed) && data.failed.length;
        this.log('action-done', { action: decision.action, count: targets.length, ...(failed ? { outcome: 'partly-failed' } : {}) });
        if (failed) return { say: `Home Assistant couldn't change all of the ${names(targets)}.` };
        return { say: speechOf(response) || `Done: the ${names(targets)}.` };
    }
}

/**
 * Assist's debug result for one sentence (conversation/agent/homeassistant/debug: results[i] is null when nothing
 * matched, else { intent: { name }, slots: { key: text }, details: { key: { value, text } }, targets: { id: { matched } },
 * match }). Returns { match, intent, slots, targets (matched ids), listed (every id listed), value }. More than 50
 * listed entities is treated as no match (the model answers instead).
 */
function readPreview(result) {
    const none = { match: false, intent: null, slots: {}, slotKeys: [], targets: [], listed: [] };
    const first = Array.isArray(result?.results) ? result.results[0] : null;
    if (!first || first.match !== true || typeof first.intent?.name !== 'string') return none;
    const slots = {};
    for (const [key, value] of Object.entries(first.slots && typeof first.slots === 'object' ? first.slots : {})) if (/^[a-z_]{1,30}$/.test(key) && ['string', 'number'].includes(typeof value)) slots[key] = typeof value === 'string' ? short(value, 80) : value;
    const entries = Object.entries(first.targets && typeof first.targets === 'object' ? first.targets : {});
    if (entries.length > 50 || entries.some(([id]) => !ENTITY_ID.test(id))) return none;
    const details = first.details && typeof first.details === 'object' ? first.details : {};
    const value = ['brightness', 'temperature', 'position'].map(k => details[k]?.value ?? slots[k]).map(v => typeof v === 'string' && /^\d{1,3}(?:\.\d)?$/.test(v) ? Number(v) : v).find(v => typeof v === 'number' && Number.isFinite(v));
    const rawUnit = details.temperature_unit?.value ?? details.temperature_unit?.text ?? (first.slots && typeof first.slots === 'object' ? first.slots.temperature_unit : undefined);
    return { match: true, intent: short(first.intent.name, 60), slots, ...(rawUnit !== undefined && rawUnit !== null ? { unit: typeof rawUnit === 'string' ? short(rawUnit, 20) : '?' } : {}), slotKeys: Object.keys(first.slots && typeof first.slots === 'object' ? first.slots : {}).slice(0, 50), targets: entries.filter(([, t]) => t?.matched === true).map(([id]) => id), listed: entries.map(([id]) => id), ...(value !== undefined ? { value } : {}) };
}
/** How the request was read, for the intent check, as control_home_device states it (target, area, all, matchedBy). */
function request(slots, targets, entities) {
    // Assist resolved the spoken room itself (an area alias, "lounge" for the Living Room): when every device is in one
    // room, that room is the one the person named, so it is passed under its Home Assistant name.
    const rooms = new Set(targets.map(e => e.area));
    const area = slots.area ? (rooms.size === 1 && targets[0].area ? targets[0].area : short(slots.area, 80)) : undefined;
    const target = short(slots.name || slots.device_class || slots.domain || 'devices', 80);
    return { target, ...(area ? { area } : {}), all: !slots.name, matchedBy: matchedBy(targets, { target, area }, entities) };
}
/** Home Assistant's own spoken line, plain text, bounded. */
function speechOf(response) {
    const speech = response?.response?.speech?.plain?.speech;
    return typeof speech === 'string' ? short(speech, 200) : '';
}
const label = e => short(`${e.name} (${[KINDS[e.domain] || e.domain, e.area].filter(Boolean).join(', ')})`, 80).replace(/["'\\{}[\]]/g, '');
const names = list => { const shown = list.slice(0, 3).map(e => short(e.name, 40)); return list.length > 3 ? `${shown.join(', ')} and ${list.length - 3} more` : shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : shown[0]; };
const verb = action => ({ open: 'open', set_position: 'move' }[action] || action.replace(/_/g, ' '));
const capital = s => s.charAt(0).toUpperCase() + s.slice(1);
const SPOKEN_REFUSALS = new Set(['lock-disabled', 'security', 'essential', 'unsure-wake']);
function refusal(code) {
    if (code === 'lock-disabled') return "I don't control locks by voice. Nothing was changed.";
    if (code === 'security') return 'Locks, doors, gates and alarms are not changed by voice. Nothing was changed.';
    if (code === 'essential') return 'Essential equipment is not switched by voice. Nothing was changed.';
    if (code === 'unsure-wake') return 'Please press the button to ask for that.';
    return "I can't change that by voice. Nothing was changed.";
}

module.exports = { HomeAssist, decide, readPreview, actionFor, websocketUrl, ASSIST_DOMAINS, QUERY_INTENTS, SURE_WAKE, CONFIRM_MS, YES, AGENT };
