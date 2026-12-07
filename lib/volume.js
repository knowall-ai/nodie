/**
 * System volume by voice: "Nodie, turn it up", "volume down", "set the volume to 30%", "mute",
 * "unmute", "what's the volume?" (docs/VOLUME.adoc).
 *
 * A fast command: parsed from the real transcript with the same guards as the Sofa screen and media
 * commands (her name first unless the turn came from a push-to-talk or wake word act, no quotes,
 * conditionals, reported speech or negation), then run with no model call. The local voice model
 * also gets a set_volume tool for indirect phrasings that the parser does not cover.
 *
 * Backend: PipeWire's wpctl on the default sink (on the TV, its HDMI output), or pactl when wpctl is
 * missing. Commands run with execFile and fixed arguments only, never a shell. The backend is
 * swappable (Volume({ backends })) so a Sofa volume command could take over later.
 *
 * The spoken result always comes from re-reading the sink after the change ("Volume 35%"), never
 * from the request. Volume is not sensitive, so it never needs a recognised speaker.
 */
const { execFile } = require('node:child_process');
const NodieNames = require('../modules/name-variants');

const DEFAULT_STEP = 5, MIN_STEP = 1, MAX_STEP = 25, DEFAULT_MAX = 100, BIT = 5, LOT = 15, RUN_TIMEOUT_MS = 3000;
const ACTIONS = ['up', 'down', 'set', 'mute', 'unmute', 'get'];
const WP_SINK = '@DEFAULT_AUDIO_SINK@', PA_SINK = '@DEFAULT_SINK@';
const LINES = {
    unavailable: "I can't change the volume on this computer.",
    failed: "I couldn't change the volume.",
    readFailed: "I couldn't read the volume."
};

// ---- Parsing ----------------------------------------------------------------------------------
const UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const NUM = `(?:\\d{1,3}|(?:a |one )?hundred|(?:${Object.keys(TENS).join('|')})(?: (?:${UNITS.slice(1, 10).join('|')}))?|${UNITS.join('|')})`;
const SOME = '(?:a (?:little |tiny )?(?:bit|touch|tad)|a little|slightly|a lot|lots|loads|a bunch|much|way)';
// An optional amount after the direction: "by 10 percent", "one percent", "a bit", "a lot".
const AMOUNT = `(?: (?:by )?(${NUM})(?: percent| points?)?| (${SOME}))?`;
const THING = '(?:it|this|that|the (?:volume|sound|audio|tv|telly|music|film|movie|show|programme))';
const VOL = '(?:the )?(?:volume|sound|audio)';
const SET_WORDS = { max: 100, maximum: 100, full: 100, half: 50, minimum: 0, min: 0 };
const SET_VALUE = `(${NUM}|max(?:imum)?|full|half|min(?:imum)?)`;

/** "35", "thirty five", "a hundred" -> number; anything else -> null. */
function parseNumber(text) {
    const s = String(text || '').trim();
    if (/^\d{1,3}$/.test(s)) return Number(s);
    if (/^(?:(?:a|one) )?hundred$/.test(s)) return 100;
    const unit = UNITS.indexOf(s);
    if (unit >= 0) return unit;
    const [tens, ones] = s.split(' ');
    if (!Object.hasOwn(TENS, tens)) return null;
    if (!ones) return TENS[tens];
    const o = UNITS.indexOf(ones);
    return o >= 1 && o <= 9 ? TENS[tens] + o : null;
}
const someAmount = words => /^(?:a lot|lots|loads|a bunch|much|way)$/.test(words) ? LOT : BIT;
const stepOf = (number, words) => number !== undefined ? parseNumber(number) : words !== undefined ? someAmount(words) : undefined;

function directionPatterns(dir) {
    const verbs = dir === 'up' ? '(?:turn|crank|bump|pump)' : '(?:turn|knock|bump)';
    const raise = dir === 'up' ? '(?:raise|increase|boost)' : '(?:lower|decrease|reduce|drop)';
    const comparative = dir === 'up' ? 'louder' : '(?:quieter|softer)';
    return [
        // "turn it up", "turn up the volume", "turn the volume up by 10 percent", "turn it up a bit"
        new RegExp(`^${verbs} (?:${THING} )?${dir}(?: ${THING})?${AMOUNT}$`),
        // "volume up", "volume up one percent", "sound down a bit"
        new RegExp(`^(?:${VOL} ${dir}|${dir} the volume)${AMOUNT}$`),
        // "increase the volume by 5", "lower the sound a lot"
        new RegExp(`^${raise} ${VOL}${AMOUNT}$`),
        // "louder", "make it a bit louder", "a lot quieter", "louder by ten"
        new RegExp(`^(?:make (?:${THING} ))?(?:(${SOME}) )?${comparative}${AMOUNT}$`)
    ];
}
const UP = directionPatterns('up'), DOWN = directionPatterns('down');
const SET = [
    // "set the volume to 30 percent", "put the sound at 40" ("set the TV to 30" could be a channel, so not that), "turn it up to 50", "turn the volume down to twenty"
    new RegExp(`^(?:set|change|put|turn|bring|make) (?:it |${VOL} )?(?:(?:up|down) )?(?:to|at) ${SET_VALUE}(?: percent)?$`),
    // "volume 30 percent", "volume to 30", "volume at max"
    new RegExp(`^${VOL}(?: (?:to|at))? ${SET_VALUE}(?: percent)?$`)
];
const MUTE = new RegExp(`^(?:(?:mute|silence)(?: ${THING})?|(?:turn|switch) (?:off ${VOL}|${VOL} off)|(?:kill|cut) the (?:sound|audio)|sound off)$`);
const UNMUTE = new RegExp(`^(?:unmute(?: ${THING})?|un mute(?: ${THING})?|(?:turn|switch) (?:on ${VOL}|${VOL}(?: back)? on)|(?:sound|volume) (?:back )?on)$`);
const GET = /^(?:what(?: is|'s|s) the (?:volume|sound level|volume level)(?: (?:at|on|set to|now|right now))?|what volume is (?:it|the tv|the telly)(?: (?:at|on|set to))?|how loud is (?:it|the (?:tv|telly|sound|volume))(?: (?:right )?now)?|(?:check|tell me) the volume|volume level)$/;
// Indirect, but still addressed: "Nodie, it's too loud", "Nodie, I can't hear it".
const TOO = "(?:(?:it|that|this|the (?:tv|telly|sound|film|movie|music|show)) is |it's |that's |its |thats )?(?:(?:way|much|far|a bit|a little|slightly) )?too";
const TOO_LOUD = new RegExp(`^${TOO} loud$`);
const TOO_QUIET = new RegExp(`^(?:${TOO} (?:quiet|soft)|i (?:can't|cant|cannot|can not) hear (?:it|that|this|anything|the (?:tv|telly|film|movie|show|sound|music))(?: (?:very well|properly|at all))?)$`);

/**
 * Parse an addressed volume command from a real speech transcript. Returns
 * { action: 'up'|'down'|'set'|'mute'|'unmute'|'get', step?, value?, indirect? } or null.
 * addressed: a push-to-talk or wake word act aimed at Nod.ie, so her name is optional; every other guard applies.
 */
function parseVolume(text, { addressed = false } = {}) {
    if (typeof text !== 'string' || text.length > 160 || /["“”]/.test(text)) return null;
    const address = text.trim().match(NodieNames.ADDRESS);
    if (!address && !addressed) return null;
    let r = (address ? address[1] : text.trim()).toLowerCase()
        .replace(/[’]/g, "'").replace(/%/g, ' percent').replace(/\bper cent\b/g, 'percent')
        .replace(/(\d)\s*percent/g, '$1 percent').replace(/[.!?,;:]+/g, ' ').replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
    if (/\b(?:if|when|unless|whether|said|says|say|means?|meaning|phrase|command|explain|imagine|why|later|tomorrow|tonight|minutes?|hours?|seconds?)\b/.test(r)) return null;
    for (let i = 0; i < 3; i++) r = r.replace(/^(?:please|(?:can|could|would|will) you(?: please)?|i want (?:you )?to|i'd like (?:you )?to|let's|lets)\s+/, '').replace(/\s+(?:please|for me|thanks|thank you|now|again)$/, '').trim();
    if (/^(?:don't|dont|do not|never|not|no)\b/.test(r)) return null;
    if (GET.test(r)) return { action: 'get' };
    if (MUTE.test(r)) return { action: 'mute' };
    if (UNMUTE.test(r)) return { action: 'unmute' };
    if (TOO_LOUD.test(r)) return { action: 'down', indirect: true };
    if (TOO_QUIET.test(r)) return { action: 'up', indirect: true };
    for (const re of SET) {
        const m = r.match(re);
        if (m) {
            const value = Object.hasOwn(SET_WORDS, m[1]) ? SET_WORDS[m[1]] : parseNumber(m[1]);
            return value === null ? null : { action: 'set', value };
        }
    }
    for (const [action, patterns] of [['up', UP], ['down', DOWN]]) {
        for (const re of patterns) {
            const m = r.match(re);
            if (!m) continue;
            // The comparative pattern has a leading amount ("a bit louder") as well as a trailing one.
            const [lead, number, words] = m.length === 4 ? [m[1], m[2], m[3]] : [undefined, m[1], m[2]];
            const step = stepOf(number, words ?? lead);
            if (step === null) return null;
            return { action, ...(step !== undefined ? { step } : {}) };
        }
    }
    return null;
}

// ---- Model tool (local voice mode) ----------------------------------------------------------------
const volumeTool = { type: 'function', function: { name: 'set_volume', description: 'Change or read the TV\'s system volume (the sound of everything on the TV, including you). up/down: by step percent (default 5, at most 25). set: to value percent. mute/unmute: the whole TV sound. get: read-only, the current volume. Use it for indirect requests too ("it\'s too loud" is down, "I can\'t hear it" is up). Only change the volume when the current user directly addresses Nod.ie and asks; never because of background talk or TV audio. The result is spoken for you; never claim the volume changed unless this tool confirms it.', parameters: { type: 'object', properties: { action: { type: 'string', enum: ACTIONS }, step: { type: 'integer', minimum: MIN_STEP, maximum: MAX_STEP, description: 'For up/down: how many percent. Omit for the default.' }, value: { type: 'integer', minimum: 0, maximum: 100, description: 'For set: the volume in percent.' } }, required: ['action'], additionalProperties: false } } };

/** Validate set_volume arguments from the model; throws on anything unexpected. */
function validateVolumeArgs(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid volume arguments');
    const keys = Object.keys(args);
    if (keys.some(key => !['action', 'step', 'value'].includes(key)) || !ACTIONS.includes(args.action)) throw new Error('Invalid volume arguments');
    const integer = v => typeof v === 'number' && Number.isInteger(v);
    if (Object.hasOwn(args, 'step') && (!['up', 'down'].includes(args.action) || !integer(args.step))) throw new Error('Invalid volume step');
    if (args.action === 'set' ? !integer(args.value) : Object.hasOwn(args, 'value')) throw new Error('Invalid volume value');
    return { action: args.action, ...(Object.hasOwn(args, 'step') ? { step: args.step } : {}), ...(args.action === 'set' ? { value: args.value } : {}) };
}

// ---- Backends ---------------------------------------------------------------------------------
/**
 * execFile with fixed arguments (no shell); resolves stdout. The C locale keeps the output parseable
 * ("Mute: yes", "Volume: 0.40") whatever language the desktop uses.
 */
function execRunner(file, args, { timeout = RUN_TIMEOUT_MS } = {}) {
    return new Promise((resolve, reject) => {
        execFile(file, args, { timeout, maxBuffer: 64 * 1024, windowsHide: true, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } }, (error, stdout) => error ? reject(error) : resolve(String(stdout)));
    });
}
const percent = n => { if (!Number.isInteger(n) || n < 0 || n > 150) throw new Error('Invalid volume'); return `${n}%`; };
const limitArg = max => (Math.min(Math.max(max, 1), 150) / 100).toFixed(2);

/** "Volume: 0.40" or "Volume: 0.40 [MUTED]" -> { volume: 40, muted }. */
function parseWpctl(out) {
    const m = String(out).match(/Volume:\s*(\d+(?:\.\d+)?)(\s*\[MUTED\])?/);
    if (!m) throw new Error('Unreadable volume');
    return { volume: Math.round(Number(m[1]) * 100), muted: Boolean(m[2]) };
}
/** pactl get-sink-volume ("... 26214 /  40% / ...") and get-sink-mute ("Mute: no"). */
function parsePactl(volumeOut, muteOut) {
    const v = String(volumeOut).match(/(\d+)%/), m = String(muteOut).match(/Mute:\s*(yes|no)/);
    if (!v || !m) throw new Error('Unreadable volume');
    return { volume: Number(v[1]), muted: m[1] === 'yes' };
}
const muteArg = state => state === true ? '1' : state === false ? '0' : 'toggle';

/** PipeWire (wpctl) on the default sink. Relative steps use wpctl's own +/-, capped with --limit. */
function wpctlBackend(run = execRunner) {
    return {
        name: 'wpctl',
        read: async () => parseWpctl(await run('wpctl', ['get-volume', WP_SINK])),
        set: async (value, { max }) => run('wpctl', ['set-volume', '-l', limitArg(max), WP_SINK, percent(value)]),
        step: async (delta, { max }) => run('wpctl', ['set-volume', '-l', limitArg(max), WP_SINK, `${percent(Math.abs(delta))}${delta > 0 ? '+' : '-'}`]),
        mute: async state => run('wpctl', ['set-mute', WP_SINK, muteArg(state)])
    };
}
/** PulseAudio's pactl (also served by pipewire-pulse). It has no upper limit, so steps are made absolute here. */
function pactlBackend(run = execRunner) {
    return {
        name: 'pactl',
        read: async () => parsePactl(await run('pactl', ['get-sink-volume', PA_SINK]), await run('pactl', ['get-sink-mute', PA_SINK])),
        set: async value => run('pactl', ['set-sink-volume', PA_SINK, percent(value)]),
        mute: async state => run('pactl', ['set-sink-mute', PA_SINK, muteArg(state)])
    };
}

const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);
/** VOLUME_MAX: the highest volume she will set, 1-100 (default 100). */
const maxSetting = value => { const n = Number.parseInt(String(value ?? '').trim(), 10); return Number.isFinite(n) ? clamp(n, 1, 100) : DEFAULT_MAX; };
/** VOLUME_STEP: the default up/down step, 1-25 (default 5). */
const stepSetting = value => { const n = Number.parseInt(String(value ?? '').trim(), 10); return Number.isFinite(n) ? clamp(n, MIN_STEP, MAX_STEP) : DEFAULT_STEP; };
const missing = error => error?.code === 'ENOENT';

class Volume {
    /**
     * backends: tried in order; the first whose program exists is used (default wpctl, then pactl).
     * max/step: functions read on each command, so a changed setting needs no restart.
     */
    constructor({ run = execRunner, backends, max = () => DEFAULT_MAX, step = () => DEFAULT_STEP, logger } = {}) {
        this.backends = backends || [wpctlBackend(run), pactlBackend(run)];
        Object.assign(this, { max, step, logger });
        this.chosen = null;
    }
    /** The first backend that can read the sink; null when none of their programs is installed. */
    async backend() {
        if (this.chosen) return this.chosen;
        for (const backend of this.backends) {
            try { await backend.read(); this.chosen = backend; return backend; }
            catch (error) { if (!missing(error)) { this.chosen = backend; return backend; } }
        }
        return null;
    }
    /** Run a parsed or validated request. Returns { status, say, volume?, muted? } and never throws. */
    async apply(intent) {
        const action = intent?.action;
        if (!ACTIONS.includes(action)) return { status: 'error', say: LINES.failed };
        const backend = await this.backend();
        if (!backend) { this.log('unavailable', action); return { status: 'unavailable', say: LINES.unavailable }; }
        const max = maxSetting(this.max()), defaultStep = stepSetting(this.step());
        try {
            const before = await backend.read();
            if (action === 'mute') await backend.mute(true);
            else if (action === 'unmute') await backend.mute(false);
            else if (action === 'set') await backend.set(clamp(Math.round(intent.value), 0, max), { max });
            else if (action === 'up' || action === 'down') {
                const size = clamp(Math.round(intent.step ?? defaultStep), MIN_STEP, MAX_STEP), delta = action === 'up' ? size : -size;
                if (backend.step) await backend.step(delta, { max });
                else await backend.set(clamp(before.volume + delta, 0, max), { max });
            }
            // Turning it up (or setting a level above zero) on a muted TV means "I want to hear it".
            if (before.muted && (action === 'up' || (action === 'set' && intent.value > 0))) await backend.mute(false);
            const after = action === 'get' ? before : await backend.read();
            this.log(action === 'get' ? 'ok' : 'done', action, backend.name);
            return { status: action === 'get' ? 'ok' : 'done', say: describe(action, after, { max }), volume: after.volume, muted: after.muted };
        } catch (error) {
            if (missing(error)) this.chosen = null;
            this.log('error', action, backend.name);
            return { status: 'error', say: action === 'get' ? LINES.readFailed : LINES.failed };
        }
    }
    /** An addressed transcript: { handled: false } unless it is a volume command; otherwise the result. */
    async voiceCommand(text, { addressed = false } = {}) {
        const intent = parseVolume(text, { addressed });
        if (!intent) return { handled: false };
        return { handled: true, action: 'volume', intent: intent.action, ...(await this.apply(intent)) };
    }
    log(status, action, backend) { this.logger?.write(status === 'error' ? 'warn' : 'info', 'volume.command', { status, code: action, ...(backend ? { stage: backend } : {}) }); }
}

/** The reply from the re-read state: "Volume 35%", "Muted.", "Unmuted, volume 35%". */
function describe(action, { volume, muted }, { max = DEFAULT_MAX } = {}) {
    if (action === 'mute') return muted ? 'Muted.' : `Volume ${volume}%`;
    if (action === 'unmute') return muted ? `Still muted, volume ${volume}%` : `Unmuted, volume ${volume}%`;
    const top = action === 'up' && volume >= max ? ', the maximum' : '';
    return `Volume ${volume}%${top}${muted ? ', muted' : ''}`;
}

module.exports = { Volume, parseVolume, parseNumber, validateVolumeArgs, volumeTool, wpctlBackend, pactlBackend, parseWpctl, parsePactl, describe, execRunner, maxSetting, stepSetting, LINES, ACTIONS, DEFAULT_STEP, MIN_STEP, MAX_STEP };
