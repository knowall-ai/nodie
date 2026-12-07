/**
 * lightning_summary: read-only totals from the owner's own LND node (Settings → Connections →
 * Lightning node), for local voice. Three topics:
 *   payments  payments sent (succeeded only) and invoices received (settled) in a period
 *   channels  channel counts by state, each channel's capacity and balances, totals, peers, sync
 *   balance   on-chain wallet (confirmed / unconfirmed) and Lightning channel balances
 *
 * Read-only: every request is a GET to one of lib/node-connections.js READ_PATHS, with the macaroon
 * and tls.cert read from the files named in Settings for each call. Results are sums and counts:
 * payment hashes, preimages, destinations, invoices, memos, node aliases, public keys and channel
 * points are never returned or logged.
 *
 * Who hears it: the whole answer (every number) is given only when the question came from the
 * desktop window, or when every voice in the clip was confidently recognised as a person the owner
 * allowed to hear money (Settings → People → "Can hear money"). Otherwise nothing is fetched and the
 * reply is "I only share that with <name>." Recognition is not authentication: see docs/LIGHTNING.adoc.
 * Logs carry fixed codes only (topic, period kind, outcome), never an amount, count or name.
 */
const kit = require('../unmute-service/kit/index.cjs');
const nodes = require('./node-connections');
const { zoneParts, localMidnight } = require('../unmute-service/payments-core.cjs');

const { TOOL, TOPICS, NAMED, TRUST, NO_GUESS } = require('../unmute-service/lightning-tool.cjs');
const MONTHS = Object.freeze(['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']);
const PERIOD = new RegExp(`^(${NAMED.join('|')}|\\d{4}(-(0[1-9]|1[0-2]))?|(${MONTHS.join('|')})(_\\d{4})?)$`);
const PAGE = 100, MAX_PAGES = 100;
const MAX_SATS = 21_000_000 * 100_000_000;
const MAX_CHANNELS_LISTED = 20;

class LightningError extends Error { constructor(code) { super(code); this.code = code; } }
const bad = () => { throw new LightningError('bad-reply'); };
/** A whole number of sats (or a count) from LND's JSON (int64 values arrive as strings). */
function sats(value, cap = MAX_SATS) {
    if (value === undefined || value === null || value === '') return 0;
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value))) bad();
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 0 || n > cap) bad();
    return n;
}
const sum = (list, key) => sats(list.reduce((n, item) => n + item[key], 0));
const list = value => value === undefined || value === null ? [] : Array.isArray(value) ? value : bad();

/* ---------- Periods, in the household's time zone ---------- */

/** "This week", "march 2026", "All time" → this_week, march_2026, all_time; null when unknown. */
function normalisePeriod(value) {
    if (value === undefined || value === null || value === '') return 'all_time';
    const text = String(value).trim().toLowerCase().replace(/[\s-]+(?=\d{4}$)/, '_').replace(/\s+/g, '_');
    return PERIOD.test(text) ? text : null;
}
/** { from, to } in ms (to exclusive, never after now) for a normalised period. */
function periodRange(period, timeZone, now = Date.now()) {
    const p = zoneParts(now, timeZone);
    const day = k => localMidnight(p.y, p.m, p.d - k, timeZone);
    const monday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday);
    const month = (y, m) => ({ from: localMidnight(y, m, 1, timeZone), to: Math.min(now, localMidnight(y, m + 1, 1, timeZone)) });
    const year = y => ({ from: localMidnight(y, 1, 1, timeZone), to: Math.min(now, localMidnight(y + 1, 1, 1, timeZone)) });
    switch (period) {
        case 'today': return { from: day(0), to: now };
        case 'yesterday': return { from: day(1), to: day(0) };
        case 'this_week': return { from: day(monday), to: now };
        case 'last_week': return { from: day(monday + 7), to: day(monday) };
        case 'last_7_days': return { from: now - 7 * 86400000, to: now };
        case 'last_30_days': return { from: now - 30 * 86400000, to: now };
        case 'this_month': return month(p.y, p.m);
        case 'last_month': return month(p.m === 1 ? p.y - 1 : p.y, p.m === 1 ? 12 : p.m - 1);
        case 'this_year': return year(p.y);
        case 'last_year': return year(p.y - 1);
        case 'all_time': return { from: 0, to: now };
    }
    let match = /^(\d{4})(?:-(\d{2}))?$/.exec(period);
    if (match) return match[2] ? month(+match[1], +match[2]) : year(+match[1]);
    match = /^([a-z]+)(?:_(\d{4}))?$/.exec(period);
    const m = MONTHS.indexOf(match?.[1]) + 1;
    if (!m) throw new LightningError('invalid');
    // A month without a year is the most recent one: "march" in December is this March.
    return month(match[2] ? +match[2] : m <= p.m ? p.y : p.y - 1, m);
}
const seconds = ms => String(Math.floor(ms / 1000));

/* ---------- What the node is asked ---------- */

/** When a payment was made, in ms (creation_time_ns, else the older creation_date in seconds). */
function paymentTime(p) {
    if (typeof p.creation_time_ns === 'string' && /^[1-9][0-9]{0,19}$/.test(p.creation_time_ns)) return Number(BigInt(p.creation_time_ns) / 1_000_000n);
    return sats(p.creation_date, 1e11) * 1000;
}
/**
 * Succeeded payments created in the period: count, sats sent (amount without fees) and fees. Pages
 * through /v1/payments with index_offset/max_payments; creation_date filters narrow the search on
 * nodes that support them, and every payment is checked against the period here as well.
 */
async function paymentsSent(client, range, now, maxPages = MAX_PAGES) {
    let offset = 0, count = 0, amount = 0, fees = 0, complete = true;
    for (let page = 0; ; page++) {
        if (page >= maxPages) { complete = false; break; }
        const reply = await client.get('/v1/payments', { include_incomplete: 'false', index_offset: String(offset), max_payments: String(PAGE), ...(range.from > 0 ? { creation_date_start: seconds(range.from) } : {}), ...(range.to < now ? { creation_date_end: seconds(range.to) } : {}) });
        const payments = list(reply?.payments);
        for (const p of payments) {
            if (!p || typeof p !== 'object') bad();
            if (p.status !== 'SUCCEEDED') continue;
            const at = paymentTime(p);
            if (at < range.from || at >= range.to) continue;
            count++; amount += sats(p.value_sat); fees += sats(p.fee_sat);
        }
        const next = sats(reply?.last_index_offset, Number.MAX_SAFE_INTEGER);
        if (payments.length < PAGE || next <= offset) break;
        offset = next;
    }
    return { count, sentSats: sats(amount), feesSats: sats(fees), complete };
}
/**
 * Settled invoices whose settle date is in the period: count and sats received. An invoice can be
 * settled long after it was created, so the whole invoice history is read, newest first
 * (reversed=true, the next page's index_offset is this page's first_index_offset). Only
 * creation_date_end narrows it, when the period has ended: nothing created after that can have been
 * settled in it. Past MAX_PAGES the totals are marked incomplete ("at least").
 */
async function invoicesReceived(client, range, now, maxPages = MAX_PAGES) {
    let offset = 0, count = 0, amount = 0, complete = true;
    for (let page = 0; ; page++) {
        if (page >= maxPages) { complete = false; break; }
        const reply = await client.get('/v1/invoices', { reversed: 'true', index_offset: String(offset), num_max_invoices: String(PAGE), ...(range.to < now ? { creation_date_end: seconds(range.to) } : {}) });
        const invoices = list(reply?.invoices);
        for (const inv of invoices) {
            if (!inv || typeof inv !== 'object') bad();
            if (inv.state !== 'SETTLED') continue;
            const at = sats(inv.settle_date, 1e11) * 1000;
            if (at < range.from || at >= range.to) continue;
            count++; amount += sats(inv.amt_paid_sat);
        }
        const next = sats(reply?.first_index_offset, Number.MAX_SAFE_INTEGER);
        // Older invoices remain only below this page's lowest index.
        if (invoices.length < PAGE || next <= 1 || (offset > 0 && next >= offset)) break;
        offset = next;
    }
    return { count, receivedSats: sats(amount), complete };
}
const channelOf = (c, state) => {
    if (!c || typeof c !== 'object') bad();
    return { state, capacitySats: sats(c.capacity), localSats: sats(c.local_balance), remoteSats: sats(c.remote_balance) };
};
/** Channel counts by state, totals, up to 20 channels (largest first, numbered, no ids), peers and sync. */
async function channelSummary(client) {
    const [info, open, pending] = await Promise.all([client.get('/v1/getinfo'), client.get('/v1/channels'), client.get('/v1/channels/pending')]);
    const channels = list(open?.channels).map(c => channelOf(c, c?.active === true ? 'active' : 'inactive'));
    const waiting = [
        ...list(pending?.pending_open_channels).map(c => channelOf(c?.channel, 'pending-open')),
        ...list(pending?.waiting_close_channels).map(c => channelOf(c?.channel, 'pending-close')),
        ...list(pending?.pending_closing_channels).map(c => channelOf(c?.channel, 'pending-close')),
        ...list(pending?.pending_force_closing_channels).map(c => channelOf(c?.channel, 'force-closing'))
    ];
    const all = [...channels, ...waiting];
    const count = state => all.filter(c => c.state === state).length;
    const totals = group => ({ capacitySats: sum(group, 'capacitySats'), localSats: sum(group, 'localSats'), remoteSats: sum(group, 'remoteSats') });
    const listed = [...all].sort((a, b) => b.capacitySats - a.capacitySats).slice(0, MAX_CHANNELS_LISTED).map((c, i) => ({ number: i + 1, ...c }));
    return {
        counts: { open: channels.length, active: count('active'), inactive: count('inactive'), pendingOpen: count('pending-open'), pendingClose: count('pending-close'), forceClosing: count('force-closing') },
        totals: totals(channels), activeTotals: totals(channels.filter(c => c.state === 'active')),
        limboSats: sats(pending?.total_limbo_balance),
        channels: listed, ...(all.length > listed.length ? { channelsNotListed: all.length - listed.length } : {}),
        peers: sats(info?.num_peers, 1_000_000),
        sync: { chain: info?.synced_to_chain === true, graph: info?.synced_to_graph === true, blockHeight: sats(info?.block_height, 100_000_000) }
    };
}
const amountOf = value => sats(value && typeof value === 'object' ? value.sat : value);
/** On-chain wallet and Lightning channel balances. */
async function balanceSummary(client) {
    const [chain, channels] = await Promise.all([client.get('/v1/balance/blockchain'), client.get('/v1/balance/channels')]);
    return {
        onChain: { confirmedSats: sats(chain?.confirmed_balance), unconfirmedSats: sats(chain?.unconfirmed_balance), totalSats: sats(chain?.total_balance), lockedSats: sats(chain?.locked_balance) },
        // local_balance/remote_balance ({ sat, msat }) since LND 0.14; `balance` before.
        lightning: { localSats: channels?.local_balance ? amountOf(channels.local_balance) : sats(channels?.balance), remoteSats: amountOf(channels?.remote_balance), pendingOpenLocalSats: channels?.pending_open_local_balance ? amountOf(channels.pending_open_local_balance) : sats(channels?.pending_open_balance) }
    };
}

/* ---------- Who may hear it ---------- */

/**
 * The privacy gate. Never from the model: ctx comes from lib/local-voice.js.
 *   desktop: the turn came from Nodie's own window on the desktop (not the TV, Sofa's mic or the web page)
 *   voices:  voice profile ids, given only when every voice in the clip was confidently recognised
 * people(): the person links (lib/person-registry.js); `money: true` is "Can hear money".
 * Returns { allowed, via, owner } where owner is who to name in the refusal.
 */
async function mayHear(ctx, people) {
    let registry = [];
    try { registry = (await people())?.people || []; } catch { registry = []; }
    const allowedPeople = registry.filter(p => p && p.money === true && typeof p.name === 'string');
    const owner = allowedPeople.length ? allowedPeople.map(p => p.name.trim()).join(' or ') : 'the owner';
    if (ctx.desktop === true) return { allowed: true, via: 'desktop', owner };
    const voices = Array.isArray(ctx.voices) ? ctx.voices.filter(id => typeof id === 'string') : [];
    const everyVoiceAllowed = voices.length > 0 && ctx.recognised === true && voices.every(id => allowedPeople.some(p => Array.isArray(p.voices) && p.voices.includes(id)));
    return { allowed: everyVoiceAllowed, via: everyVoiceAllowed ? 'voice' : 'none', owner };
}

/**
 * Unmute mode: who spoke THIS question, from Nodie's own live speaker recognition (lib/live-speakers.js).
 * The backend publishes the question's words' span on the STT audio clock with the turn
 * (home_assistant_context.py audio_span: turn.audio { start, end }); observations carry the same clock
 * (`interval`, the analysed chunk). Recognised only when:
 *  - no chunk overlapping the question was skipped or failed (`gaps`);
 *  - analysed chunks cover at least 70% of the question's span (so the previous speaker's chunk can't stand in);
 *  - every chunk overlapping it found speech, and every speaker in it is a confident, named match.
 * Anything else (no span, missing, incomplete) is unrecognised: the reason says which.
 */
const COVERAGE = 0.7, OBSERVATION_AGE_MS = 60000;
const overlap = (a, b) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
function turnAudioVoices({ observations = [], gaps = [] } = {}, audio, now = Date.now()) {
    const none = reason => ({ recognised: false, voices: [], reason });
    if (!audio || !Number.isFinite(audio.start) || !Number.isFinite(audio.end) || audio.start < 0 || audio.end <= audio.start || audio.end - audio.start > 60) return none('no-span');
    const recent = list => (Array.isArray(list) ? list : []).filter(o => o && Number.isFinite(o.receivedAt) && now - o.receivedAt < OBSERVATION_AGE_MS && o.interval && Number.isFinite(o.interval.start) && Number.isFinite(o.interval.end));
    if (recent(gaps).some(g => overlap(g.interval, audio) > 0)) return none('gap');
    const mine = recent(observations).filter(o => overlap(o.interval, audio) > 0);
    // Covered length: the union of the analysed chunks within the question's span.
    const spans = mine.map(o => [Math.max(o.interval.start, audio.start), Math.min(o.interval.end, audio.end)]).sort((x, y) => x[0] - y[0]);
    let covered = 0, reach = audio.start;
    for (const [from, to] of spans) { if (to > reach) { covered += to - Math.max(from, reach); reach = to; } }
    if (covered < COVERAGE * (audio.end - audio.start)) return none('incomplete');
    const voices = new Set();
    for (const o of mine) {
        const speakers = Array.isArray(o.speakers) ? o.speakers : [];
        if (!speakers.length || !speakers.every(p => p && typeof p.id === 'string' && p.id && typeof p.name === 'string' && p.name && !p.uncertain)) return none('unrecognised');
        speakers.forEach(p => voices.add(p.id));
    }
    return { recognised: true, voices: [...voices], reason: 'covered' };
}
/**
 * The verdict for a question, waiting up to `waitMs` (1.5 s) for its last chunk to be analysed;
 * a gap or an unrecognised voice ends the wait at once. read() → { observations, gaps }.
 */
async function awaitTurnVoices(read, audio, { waitMs = 1500, pollMs = 100, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
    const started = now();
    for (;;) {
        const verdict = turnAudioVoices(read(), audio, now());
        if (verdict.recognised || verdict.reason !== 'incomplete' || now() - started >= waitMs) return verdict;
        await sleep(pollMs);
    }
}

/* ---------- The tool ---------- */

const REASONS = {
    'not-set-up': 'The Lightning node is not set up in Settings.',
    'not-read-only': 'The macaroon can do more than read, so Nodie will not use it.',
    'macaroon-file': 'The macaroon file could not be read.',
    'certificate-file': 'The certificate file could not be read.',
    'bad-certificate': 'The certificate file is not a certificate.',
    'bad-macaroon': 'The macaroon file is not a macaroon.',
    tls: "The node's certificate did not match.",
    'refused-credentials': 'The node refused the macaroon.',
    'remote-host': 'The node is not on this computer or the home network.',
    timeout: 'The node took too long to answer.',
    'bad-reply': 'The node gave an answer Nodie could not read.'
};
const LOG_CODES = { tool: ['lightning_summary'], action: [...TOPICS], outcome: ['ok', 'withheld', 'unavailable', 'invalid', 'no-turn'], source: ['desktop', 'voice', 'none'] };

/**
 * client(signal): a read-only LND client for this call (files read now), or null when not set up.
 * people(): the person links. timeZone(): IANA zone for "today". logger: { write } (codes only).
 */
function createLightning({ client, people = async () => ({ people: [] }), timeZone = () => 'Europe/London', logger, now = () => Date.now(), maxPages = MAX_PAGES } = {}) {
    const log = kit.createLogger({ write: (...args) => logger?.write?.(...args), scope: 'lightning', keys: [], codes: LOG_CODES });
    async function call(name, rawArgs, ctx = {}) {
        const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
        const topic = typeof args.topic === 'string' ? args.topic.trim().toLowerCase() : '';
        const period = normalisePeriod(args.period);
        if (name !== TOOL.name || !TOPICS.includes(topic) || Object.keys(args).some(key => !['topic', 'period'].includes(key)) || !period) {
            log('call', { tool: TOOL.name, outcome: 'invalid' });
            return { status: 'invalid', reason: 'Unsupported Lightning question.', note: NO_GUESS };
        }
        if (!ctx.turn || typeof ctx.turn.utterance !== 'string' || !ctx.turn.utterance.trim()) {
            log('call', { tool: TOOL.name, action: topic, outcome: 'no-turn' });
            return { status: 'unavailable', reason: 'There is no current spoken question to answer.', note: NO_GUESS };
        }
        const gate = await mayHear(ctx, people);
        if (!gate.allowed) {
            log('call', { tool: TOOL.name, action: topic, outcome: 'withheld', source: gate.via });
            const say = `I only share that with ${gate.owner}.`;
            return { status: 'withheld', say, note: `Reply with exactly: "${say}" Give no numbers, counts or states, and do not guess.` };
        }
        try {
            const lnd = client(ctx.signal);
            if (!lnd) throw new LightningError('not-set-up');
            let result;
            if (topic === 'payments') {
                const range = periodRange(period, timeZone(), now());
                const [sent, received] = await Promise.all([paymentsSent(lnd, range, now(), maxPages), invoicesReceived(lnd, range, now(), maxPages)]);
                const complete = sent.complete && received.complete;
                result = { status: 'ok', topic, period, unit: 'sats', sent: { count: sent.count, amountSats: sent.sentSats, feesSats: sent.feesSats }, received: { count: received.count, amountSats: received.receivedSats }, ...(complete ? {} : { incomplete: true, note: 'Too many payments or invoices to count them all: say "at least" before each total and count.' }) };
            } else if (topic === 'channels') result = { status: 'ok', topic, unit: 'sats', ...await channelSummary(lnd), note: 'Local balance is what the node can send, remote what it can receive; reserves and fees mean not all of it is spendable.' };
            else result = { status: 'ok', topic, unit: 'sats', ...await balanceSummary(lnd) };
            log('call', { tool: TOOL.name, action: topic, outcome: 'ok', source: gate.via });
            return result;
        } catch (error) {
            if (ctx.signal?.aborted) throw error;
            const code = error?.code && REASONS[error.code] ? error.code : 'unreachable';
            log('call', { tool: TOOL.name, action: topic, outcome: 'unavailable', code });
            return { status: 'unavailable', reason: REASONS[code] || 'The Lightning node could not be reached.', note: NO_GUESS };
        }
    }
    return { call, tool: TOOL };
}

/** The kit tool host around it (one tool, 'private': the host opts in), with time for paging. */
function createLightningHost(lightning) {
    const host = kit.createToolHost({ id: 'lightning', trust: TRUST, maxChars: 3000, deadlineMs: 15000, tools: [kit.defineTool(TOOL)], sensitivity: ['public', 'household', 'private'], call: (name, args, ctx) => lightning.call(name, args, ctx),
        timeoutResult: () => ({ status: 'unavailable', reason: 'The Lightning node took too long to answer.', note: NO_GUESS }) });
    return { tools: host.localTools, handles: host.handles, call: host.call };
}

/**
 * The local-voice skill for the Lightning node row (manifest unmute-service/connections/lnd.cjs).
 * null until the connection is saved (Settings then asks for a restart, as for other first setups).
 * ctx: the connection context from main.js: saved(id), allowRemote(), getConfig, logger, people().
 */
function createLightningSkill(ctx = {}) {
    if (!ctx.saved?.('lnd')) return null;
    return createLightningHost(lightningFor(ctx));
}
/** The summary over the saved Lightning node connection, for either voice mode (main.js context). */
function lightningFor(ctx = {}) {
    const client = signal => {
        const config = ctx.saved?.('lnd');
        return config ? nodes.lndClient(config, { allowRemote: Boolean(ctx.allowRemote?.()), ...(signal ? { signal } : {}) }) : null;
    };
    const zone = () => { const value = ctx.getConfig?.('NODIE_TIMEZONE'); try { if (value) { new Intl.DateTimeFormat('en-GB', { timeZone: value }); return value; } } catch { /* the system zone */ } return Intl.DateTimeFormat().resolvedOptions().timeZone; };
    return createLightning({ client, people: ctx.people || (async () => ({ people: [] })), timeZone: zone, logger: ctx.logger });
}

// A clear question about the node itself, its channels, on-chain funds or payments sent.
const CLAIMS = /\b(lightning (?:node|channels?|balance|wallet|payments?|funds)|lnd|(?:my|the|our|open|active|inactive|pending|closing|force[- ]clos\w*) channels?|channels? (?:open|active|inactive|pending|balance|capacity)|how many channels|on[- ]?chain|node(?:'s)? (?:balance|wallet|funds|payments?|sync\w*)|(?:have|did|has) (?:i|we|he|she) (?:spent|sent|paid|spend|send|pay)|(?:i|we)(?:'ve| have) (?:spent|sent|paid)|payments? (?:sent|made|out(?:going)?)|payments? (?:did|have|has) (?:i|we|he|she) (?:make|made|send|sent)|(?:on|over|via|by|through|in) lightning|lightning (?:this|last|today|yesterday|so far)|outgoing payments?|(?:sats|bitcoin) (?:sent|spent|out)|(?:sent|spent) (?:today|yesterday|this (?:week|month|year)|last (?:week|month|year)|in (?:\w+))|synced to (?:the )?chain)\b/i;
const FOLLOW_UP = /\b(how much|how many|what about|and|yesterday|today|this week|this month|this year|last week|last month|last year|all time|ever|in total|received|sent|spent|fees?|active|inactive|pending|capacity|balance|confirmed|unconfirmed|synced|peers?)\b/i;
const FOLLOW_UP_MS = 2 * 60 * 1000;
// "Repeat that" / "say that again" / "what was that?": the answer is not in history (HISTORY_PLACEHOLDER),
// so the tool is offered again and the gate runs afresh for whoever is speaking now.
const REPEAT = /\b(repeat (?:that|it|yourself|the (?:last )?(?:answer|figures?|numbers?|amounts?))|say (?:that|it) again|what was that|what did you (?:just )?say|come again|one more time|tell me (?:that|it|them) again|pardon)\b/i;
const followsUp = text => typeof text === 'string' && text.length < 80 && (FOLLOW_UP.test(text) || REPEAT.test(text));
function requiresLightning(text, history = [], now = Date.now()) {
    if (CLAIMS.test(text)) return true;
    if (!followsUp(text)) return false;
    // Walk back through this exchange's short follow-ups ("and last month?", "say that again") to the
    // Lightning question they hang off, each within two minutes of the next.
    const asked = history.filter(m => m.role === 'user' && typeof m.content === 'string');
    let after = now;
    for (const message of asked.slice(-6).reverse()) {
        const at = message.at ? Date.parse(message.at) : after;
        if (after - at > FOLLOW_UP_MS) return false;
        if (CLAIMS.test(message.content)) return true;
        if (!followsUp(message.content)) return false;
        after = at;
    }
    return false;
}
/** "Repeat that" after a Lightning question: offer lightning_summary again, not the node status. */
const repeatsLightning = (text, history = [], now = Date.now()) => typeof text === 'string' && REPEAT.test(text) && !CLAIMS.test(text) && requiresLightning(text, history, now);
const claimsLightning = text => CLAIMS.test(text);
// A Lightning question about amounts: the public node status cannot answer these.
const AMOUNTS = /\b(balances?|how much|sats?|satoshis|spent|spend|sent|send|paid|pay|payments?|received|receive|came in|capacity|liquidity|funds|on[- ]?chain|inbound|outbound|fees?|money|totals?|wallet)\b/i;
const claimsLightningAmounts = text => CLAIMS.test(text) && AMOUNTS.test(text);
/** What history keeps in place of an answer with Lightning figures (local voice, Sofa's voice service). */
const HISTORY_PLACEHOLDER = '[Lightning node figures were given here to someone allowed to hear them. They are not repeated: for any amount, call lightning_summary again.]';

module.exports = { TOOL, TOPICS, NAMED_PERIODS: NAMED, turnAudioVoices, awaitTurnVoices, LightningError, createLightning, createLightningHost, createLightningSkill, lightningFor, requiresLightning, repeatsLightning, claimsLightning, claimsLightningAmounts, HISTORY_PLACEHOLDER, normalisePeriod, periodRange, mayHear };
