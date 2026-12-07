/**
 * Guided enrolment flow: the step state machine, the words shown on screen and the parsing of a
 * spoken name. Pure functions with no DOM, so the flow is unit-tested in Node and reused by
 * modules/enrolment-overlay.js.
 *
 * consent → face → voice → name → confirm → saving → done. A name that belongs to someone the
 * new samples do not resemble goes to `replace` instead of `confirm`: an explicit question whose
 * safe answer is to change the name. Back at any step closes the guide and the caller discards
 * whatever was captured (nothing is saved before `saved`).
 *
 * A redo (Settings → People → "Redo face" / "Redo voice") is consent → face (or voice) → saving →
 * done: the person is already known, so there is no name step, and the save replaces their old
 * samples. A failed save ends on `done` with an error, and their old samples are kept.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.NodieEnrolmentFlow = api;
})(typeof window !== 'undefined' ? window : globalThis, () => {
    const MODES = ['face', 'voice', 'both'];
    const nameOK = n => typeof n === 'string' && n.trim().length > 0 && n.trim().length <= 40 && !/[\p{Cc}\p{Cf}]/u.test(n);

    /** @param options.redo  true to learn this one half again for a person already known */
    function create(mode, { redo = false } = {}) {
        if (!MODES.includes(mode) || (redo && mode === 'both')) throw new Error('Invalid enrolment mode');
        return { step: 'consent', want: { face: mode !== 'voice', voice: mode !== 'face' }, got: { face: false, voice: false }, name: null, known: false, mismatch: [], replace: false, redo: redo === true, result: null, error: null };
    }
    const afterCapture = s => s.want.voice && !s.got.voice && s.step !== 'voice' ? 'voice' : 'name';

    /** @returns the next state; an event that does not apply to the current step returns it unchanged. */
    function transition(state, event, detail) {
        const s = { ...state, want: { ...state.want }, got: { ...state.got }, error: null };
        switch (event) {
        case 'back':
            // Saving cannot be interrupted half-way; everywhere else Back leaves and discards.
            return state.step === 'saving' ? state : { ...s, step: 'closed' };
        case 'start':
            return state.step === 'consent' ? { ...s, step: s.want.face ? 'face' : 'voice' } : state;
        case 'captured':
            if (state.step !== 'face' && state.step !== 'voice') return state;
            s.got[state.step] = true;
            // A redo saves as soon as its one capture is done: the person was chosen in Settings.
            return { ...s, step: state.redo ? 'saving' : afterCapture(state) };
        case 'skip': {
            if (state.step !== 'face' && state.step !== 'voice') return state;
            const other = state.step === 'face' ? 'voice' : 'face';
            // Skipping is only offered while something else is, or will be, learned.
            if (!(state.want[other] && (state.got[other] || state.step === 'face'))) return state;
            s.want[state.step] = false;
            return { ...s, step: afterCapture(state) };
        }
        case 'name': {
            // detail: the name, or { name, known, mismatch } from the main process's check.
            const info = typeof detail === 'string' ? { name: detail } : detail || {};
            if (state.step !== 'name' || !nameOK(info.name)) return state;
            const mismatch = (Array.isArray(info.mismatch) ? info.mismatch : []).filter(kind => kind === 'face' || kind === 'voice');
            return { ...s, step: mismatch.length ? 'replace' : 'confirm', name: info.name.trim(), known: Boolean(info.known) || mismatch.length > 0, mismatch, replace: false };
        }
        case 'rename':
            return state.step === 'confirm' || state.step === 'replace' ? { ...s, step: 'name', name: null, known: false, mismatch: [], replace: false } : state;
        case 'save':
            // Only the replace screen can ask for someone's saved face or voice to be replaced.
            return state.step === 'confirm' || state.step === 'replace' ? { ...s, step: 'saving', replace: state.step === 'replace' } : state;
        case 'saved':
            return state.step === 'saving' ? { ...s, step: 'done', result: detail } : state;
        case 'mismatch': {
            // The save found the mismatch itself (the stores changed since the check).
            if (state.step !== 'saving') return state;
            const mismatch = (Array.isArray(detail?.mismatch) ? detail.mismatch : []).filter(kind => kind === 'face' || kind === 'voice');
            return mismatch.length ? { ...s, step: 'replace', name: nameOK(detail.name) ? detail.name.trim() : state.name, known: true, mismatch, replace: false } : state;
        }
        case 'failed':
            if (state.step === 'saving' && state.redo) return { ...s, step: 'done', result: null, error: String(detail || 'That could not be saved.') };
            return state.step === 'saving' ? { ...s, step: state.replace ? 'replace' : 'confirm', replace: false, error: String(detail || 'That could not be saved.') } : state;
        default:
            return state;
        }
    }
    const canSkip = state => transition(state, 'skip') !== state;
    /** The progress trail shown along the top, for the steps this run includes. */
    const trail = state => [['consent', 'Privacy'], ...(state.want.face ? [['face', 'Face']] : []), ...(state.want.voice ? [['voice', 'Voice']] : []), ...(state.redo ? [] : [['name', 'Name']])];

    const NodieNames = (typeof window !== 'undefined' && window.NodieName) || require('./name-variants');
    const WRAPPERS = new RegExp(String.raw`^(?:(?:hi|hello|hey|okay|ok|um+|uh+|er+|well|so|oh|yes|yeah)[\s,.!]+)*(?:${NodieNames.NAME_SOURCE}[\s,.!]+)?(?:(?:you can |please |just )?call me|my name is|my name's|the name is|the name's|name's|i am called|i'm called|they call me|i am|i'm|im|it is|it's|its|this is)\s+`, 'i');
    /**
     * A name from a short spoken answer to "What should I call you?": "Ben", "I'm Ben",
     * "My name is Mary Jane." Anything that does not look like a name returns null and the
     * person is simply asked again; whatever is returned still needs OK on the confirm screen.
     */
    function nameFromSpeech(text) {
        if (typeof text !== 'string' || text.length > 200) return null;
        let name = text.normalize('NFC').trim().replace(/[\s.,!?;:…]+$/u, '');
        name = name.replace(WRAPPERS, '').replace(/^(?:hi|hello|hey|okay|ok|um+|uh+|er+|yes|yeah)[\s,.!]+/i, '').replace(/[\s,]+(?:please|thanks|thank you)$/i, '').trim();
        const words = name.split(/\s+/);
        if (!name || name.length > 40 || words.length > 3 || !/^[\p{L}][\p{L}\p{M}'’\-]*(?:\s[\p{L}][\p{L}\p{M}'’\-]*)*$/u.test(name)) return null;
        // Speech that is plainly not a name: fillers, refusals and questions back to Nodie.
        if (words.some(w => /^(?:what|who|why|how|where|when|is|are|do|does|did|can|the|a|an|not|no|nope|don't|dont|you|your|me|my|i|it|this|that|nothing|nobody|anything|sorry|pardon|cancel|stop|back|skip)$/i.test(w) || NodieNames.NAME_WORDS.includes(w.toLowerCase()))) return null;
        return words.map(w => w === w.toLocaleLowerCase() ? w[0].toLocaleUpperCase() + w.slice(1) : w).join(' ');
    }

    /** Sentences read aloud for the voice sample: short, everyday, with varied sounds. */
    const PHRASES = [
        'Hello Nodie, it’s me. I’d like you to remember my voice.',
        'Today I might ask about the weather, some music, or what to cook for dinner.',
        'Thanks for listening. Now you know who is talking.'
    ];
    /**
     * Head poses, always named from the person's own point of view: "your left" is the way they turn
     * their head, which (facing the screen) is the left of the screen, and in the mirrored preview their
     * picture turns that way too. The arrow points the same way. The main process checks the matching
     * sign of the measured turn (POSE_SIGN in lib/enrolment.js); a unit test pins all three together.
     */
    const FACE_PROMPT = { front: 'Look straight at the screen', left: 'Turn your head slowly to your left', right: 'Now turn slowly to your right' };
    /** The head went the opposite way from the one asked for. */
    const WRONG_WAY = { left: 'That’s your right. Turn the other way, to your left', right: 'That’s your left. Turn the other way, to your right' };
    /** Short labels for the pose ticks along the bottom, and the word by the on-screen target. */
    const POSE_LABEL = { front: 'Straight', left: 'Your left', right: 'Your right' };
    /**
     * What the screen shows for a pose: which side of the screen the arrow and target sit on
     * ('left' / 'right', or null for straight ahead) and the words beside them.
     */
    const poseCue = pose => ({ pose: POSE_LABEL[pose] ? pose : 'front', arrow: pose === 'left' ? 'left' : pose === 'right' ? 'right' : null, label: POSE_LABEL[pose] || POSE_LABEL.front });
    const FACE_GUIDANCE = {
        'no-face': 'I can’t see a face yet — look at the screen',
        multiple: 'Only one person in view please',
        closer: 'Move a little closer',
        centre: 'Move your face into the outline',
        'hold-still': 'Hold still',
        'look-straight': 'Now look straight at the screen',
        'too-far': 'Not quite so far — turn back a little',
        different: 'Only one person please — that looked like someone else',
        captured: 'Got it',
        done: 'All done'
    };
    const VOICE_GUIDANCE = {
        quiet: 'I can’t hear you yet — a little louder',
        multiple: 'One voice at a time please',
        short: 'Keep going',
        different: 'That sounded like someone else — one voice please',
        captured: 'Lovely — keep going',
        done: 'All done'
    };
    /** Words for a face reply ({ code, pose }): the reason a frame was not used, else the pose asked for. */
    /** A face too dark to learn: what is said depends on whether the room's lights could be turned up. */
    const DARK = { brightening: 'It’s a bit dark — I’m turning the lights up', brightened: 'Still a bit dark — turn to face the light', none: 'It’s a bit dark — could you turn a light on?' };
    const faceGuidance = reply => {
        if (reply?.code === 'dark') return DARK[reply.lights] || DARK.none;
        if (reply?.code === 'wrong-way') return WRONG_WAY[reply.pose] || FACE_PROMPT[reply.pose] || FACE_PROMPT.front;
        // 'turn' (not far enough yet) and no reason at all both repeat what this pose asks for.
        return (reply?.code !== 'turn' && FACE_GUIDANCE[reply?.code]) || FACE_PROMPT[reply?.pose] || FACE_PROMPT.front;
    };
    /** The outline's colour: 'good' (green) only while a usable face is inside it, else 'neutral' (white). */
    const outlineState = reply => reply?.state === 'ready' && (reply.usable === true || reply.done === true) ? 'good' : 'neutral';
    const voiceGuidance = reply => VOICE_GUIDANCE[reply?.code] || 'Use your normal voice';

    return { MODES, create, transition, canSkip, trail, nameOK, nameFromSpeech, PHRASES, FACE_PROMPT, WRONG_WAY, POSE_LABEL, poseCue, FACE_GUIDANCE, VOICE_GUIDANCE, DARK, faceGuidance, voiceGuidance, outlineState };
});
