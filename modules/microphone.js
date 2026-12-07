/**
 * Which microphone Nodie listens through, and the capture constraints for it. All three capture
 * sites (conversation, local voice, voice enrolment) open the microphone through open() here.
 *
 * MICROPHONE_DEVICE (Settings → Microphone) is '' for Automatic (the system default) or a deviceId.
 * A chosen device that is no longer connected falls back to Automatic.
 *
 * PipeWire's echo-cancel node ("Echo-cancelled microphone") already removes the TV's own sound,
 * background noise and level swings, so on that device the browser's echo cancellation, noise
 * suppression and gain control are turned off instead of stacked on top. Every other device keeps
 * the constraints its capture site has always asked for.
 */
(function (root) {
    const ECHO_CANCEL = /echo[\s-]?cancel/i;
    const PROCESSED = { echoCancellation: false, autoGainControl: false, noiseSuppression: false };

    const inputs = devices => (Array.isArray(devices) ? devices : []).filter(device => device && device.kind === 'audioinput');
    const real = device => Boolean(device.deviceId) && !['default', 'communications'].includes(device.deviceId);
    /** Is this the PipeWire echo-cancel node (by its label: labels need a permission grant first)? */
    const isEchoCancel = device => Boolean(device && ECHO_CANCEL.test(device.label || ''));

    /**
     * The device behind the system default, when the list says: Chromium's "default" entry is labelled
     * "Default - <name>" (or shares a groupId with the real device); without one, the first input is
     * the default. Null when it cannot be told (no labels yet).
     */
    function systemDefault(devices) {
        const list = inputs(devices), devicesWithIds = list.filter(real);
        const entry = list.find(device => device.deviceId === 'default');
        if (!entry) return devicesWithIds[0] || (list[0]?.label ? list[0] : null);
        const name = (entry.label || '').replace(/^default\b\s*(?:[-:–]\s*)?/i, '').trim();
        const byName = name && devicesWithIds.find(device => device.label === name);
        if (byName) return byName;
        const byGroup = entry.groupId ? devicesWithIds.filter(device => device.groupId === entry.groupId) : [];
        if (byGroup.length === 1) return byGroup[0];
        return name ? { ...plain(entry), label: name } : null;
    }
    const plain = device => ({ deviceId: device.deviceId, kind: device.kind, label: device.label || '', groupId: device.groupId || '' });

    /**
     * The saved choice against the devices present now.
     * { device, chosen, missing }: device is what will be heard (null when unknown), chosen is true when
     * a particular device will be asked for, missing when the chosen one has gone (Automatic is used).
     */
    function resolve(devices, choice = '') {
        const list = inputs(devices);
        if (choice) {
            const found = list.find(device => device.deviceId === choice);
            if (found) return { device: found, chosen: true, missing: false };
            // Before any permission grant the list carries no ids, so a missing device cannot be told apart.
            if (!list.some(device => device.deviceId)) return { device: null, chosen: true, missing: false };
            return { device: systemDefault(list), chosen: false, missing: true };
        }
        return { device: systemDefault(list), chosen: false, missing: false };
    }

    /** getUserMedia audio constraints for `base` (the capture site's own) and the saved choice. */
    function constraints(base, devices, choice = '') {
        const plan = resolve(devices, choice);
        const audio = { ...base, channelCount: 1 };
        if (plan.chosen) audio.deviceId = plan.device ? { exact: plan.device.deviceId } : { ideal: choice };
        if (isEchoCancel(plan.device)) Object.assign(audio, PROCESSED);
        return { ...plan, audio };
    }

    async function list(mediaDevices) {
        try { return inputs(await mediaDevices?.enumerateDevices?.()); } catch { return []; }
    }
    const savedChoice = () => {
        const value = root.NodieConfig?.MICROPHONE_DEVICE ?? root.CONFIG?.MICROPHONE_DEVICE;
        return typeof value === 'string' ? value : '';
    };

    /** Opens the microphone for a capture site with its `base` constraints, adjusted for the device. */
    async function open(base, { mediaDevices = root.navigator?.mediaDevices, choice = savedChoice() } = {}) {
        let plan = constraints(base, await list(mediaDevices), choice), stream;
        if (plan.missing) console.info('🎤 The chosen microphone is not connected; using the system default');
        try {
            stream = await mediaDevices.getUserMedia({ audio: plan.audio, video: false });
        } catch (error) {
            // Unplugged between the list and the request: the system default rather than no microphone.
            if (!plan.chosen || !['OverconstrainedError', 'NotFoundError'].includes(error?.name)) throw error;
            plan = constraints(base, await list(mediaDevices), '');
            stream = await mediaDevices.getUserMedia({ audio: plan.audio, video: false });
        }
        return track(await correct(stream, plan.audio, mediaDevices), mediaDevices);
    }

    const processingOn = audio => ['echoCancellation', 'autoGainControl', 'noiseSuppression'].some(key => audio[key] !== false);
    const processingOff = settings => settings.echoCancellation === false && settings.autoGainControl !== true && settings.noiseSuppression !== true;

    /**
     * Until the first permission grant the device list has no names, so the echo-cancel node cannot be
     * recognised before opening. Once open, the names exist: if the stream turns out to be on the
     * echo-cancel node with the browser's processing on, turn it off on the track, or failing that
     * reopen once with it off. Never more than one reopen; a replaced stream is always stopped.
     */
    async function correct(stream, audio, mediaDevices) {
        const track = stream?.getAudioTracks?.()[0];
        if (!track || !processingOn(audio)) return stream;
        const settings = track.getSettings?.() || {};
        const devices = await list(mediaDevices);
        const byId = settings.deviceId && devices.find(device => device.deviceId === settings.deviceId && real(device));
        const device = byId || (settings.deviceId === 'default' || !settings.deviceId ? systemDefault(devices) : null);
        if (!isEchoCancel(device) && !isEchoCancel({ label: track.label })) return stream;
        const wanted = { ...audio, ...PROCESSED };
        console.info('🎤 On the echo-cancelled microphone: turning the browser\'s own processing off');
        try {
            await track.applyConstraints(wanted);
            if (processingOff(track.getSettings?.() || {})) return stream;
        } catch { /* not changeable on a live track: reopen below */ }
        stream.getTracks().forEach(each => each.stop());
        try {
            return await mediaDevices.getUserMedia({ audio: wanted, video: false });
        } catch {
            // Could not reopen with it off: as before rather than no microphone.
            return mediaDevices.getUserMedia({ audio, video: false });
        }
    }

    /*
     * The microphone actually capturing, for Settings' "In use" line (not the saved choice, which may be
     * unplugged or not yet switched back to). The newest live stream wins; it is reported to the main
     * process (window.nodie.reportMicrophone) when a stream opens and when its track stops or ends.
     */
    const live = [];
    let reported;
    function report() {
        const now = live.at(-1)?.device || null;
        const text = JSON.stringify(now);
        if (text === reported) return;
        reported = text;
        try { root.nodie?.reportMicrophone?.(now); } catch { /* reporting never breaks capture */ }
    }
    /** What the capturing track is on: a real device id and its name (the default resolved when it can be). */
    function deviceOf(track, devices) {
        const id = track.getSettings?.().deviceId || '';
        const known = devices.find(device => device.deviceId === id && real(device));
        const resolved = known || (!id || id === 'default' ? systemDefault(devices) : null);
        return { deviceId: resolved?.deviceId && resolved.deviceId !== 'default' ? resolved.deviceId : id, label: resolved?.label || track.label || '' };
    }
    async function track(stream, mediaDevices) {
        const audio = stream?.getAudioTracks?.()[0];
        if (!audio) return stream;
        const entry = { audio, device: deviceOf(audio, await list(mediaDevices)) };
        const release = () => { const at = live.indexOf(entry); if (at >= 0) { live.splice(at, 1); report(); } };
        // Every capture site stops its tracks to close the microphone; that is when it stops being in use.
        const stop = audio.stop.bind(audio);
        audio.stop = () => { stop(); release(); };
        audio.addEventListener?.('ended', release);
        if (audio.readyState !== 'ended') { live.push(entry); report(); }
        return stream;
    }
    /** The device the newest live stream is on, or null when Nodie is not listening. */
    const inUse = () => live.at(-1)?.device || null;

    /**
     * While a stream is open: when the saved microphone (re)appears and the stream is not on it (it was
     * unplugged when the stream opened), call `onPreferred` once, about a second after the change settles.
     * The owner reopens through its usual start, which respects mute, presence and pause. One-shot, so it
     * never loops; the returned function stops watching (call it when the stream is stopped).
     */
    function watch(stream, onPreferred, { mediaDevices = root.navigator?.mediaDevices, choice = savedChoice, delay = 1000 } = {}) {
        const audio = stream?.getAudioTracks?.()[0];
        if (!audio || !mediaDevices?.addEventListener) return () => {};
        let timer, done = false;
        const dispose = () => { done = true; clearTimeout(timer); mediaDevices.removeEventListener?.('devicechange', changed); };
        const check = async () => {
            const wanted = choice();
            if (done || !wanted || audio.readyState === 'ended') return;
            const devices = await list(mediaDevices);
            if (done || !devices.some(device => device.deviceId === wanted)) return;
            if (audio.getSettings?.().deviceId === wanted) return;
            dispose();
            console.info('🎤 The chosen microphone is back; switching to it');
            onPreferred();
        };
        function changed() { clearTimeout(timer); timer = setTimeout(() => { check().catch(() => {}); }, delay); }
        mediaDevices.addEventListener('devicechange', changed);
        return dispose;
    }

    /**
     * Settings → Microphone: the picker's options and the line saying which microphone is in use.
     * A chosen microphone that is unplugged keeps its option (so it is used again when it is back),
     * while the line says the system default is being used meanwhile.
     * `sofa`: Nodie runs under Sofa Launcher (Settings' presentation, from main.js's launch mode), which
     * provides the echo-cancelled microphone itself; standalone, scripts/setup-echo-cancel.sh adds one.
     */
    function describe(devices, choice = '', { sofa = false, inUse } = {}) {
        const list = inputs(devices), named = list.filter(real), plan = resolve(list, choice);
        const auto = systemDefault(list);
        const name = (device, index = named.indexOf(device)) => device?.label || (index >= 0 ? `Microphone ${index + 1}` : '');
        const tagged = device => name(device) + (isEchoCancel(device) ? ' (recommended)' : '');
        const options = [{ value: '', text: auto?.label ? `Automatic (system default): ${tagged(auto)}` : 'Automatic (system default)' },
            ...named.map(device => ({ value: device.deviceId, text: tagged(device) }))];
        if (choice && !named.some(device => device.deviceId === choice)) options.push({ value: choice, text: plan.missing ? 'Not connected (chosen microphone)' : 'Chosen microphone' });
        const lines = [];
        // inUse: the device actually capturing (from the avatar window), null when Nodie is not listening,
        // undefined when it cannot be known (then the line says what the choice resolves to).
        const capturing = inUse && typeof inUse === 'object';
        const isAuto = device => Boolean(auto && device && (device.deviceId === auto.deviceId || (device.label && device.label === auto.label)));
        const heard = capturing ? { ...inUse, label: named.find(device => device.deviceId === inUse.deviceId)?.label || inUse.label } : null;
        if (capturing) {
            if (plan.missing) lines.push(heard.label ? `The chosen microphone isn't connected, so Nodie is using the system default: ${heard.label}.` : "The chosen microphone isn't connected, so Nodie is using the system default.");
            else lines.push(`In use: ${heard.label || 'a microphone'}${!plan.chosen && isAuto(heard) ? ' (the system default)' : ''}.`);
        } else {
            const verb = inUse === null ? 'Not listening now. Next time Nodie listens she uses' : 'In use:';
            if (plan.missing) lines.push(auto?.label ? `The chosen microphone isn't connected, so Nodie ${inUse === null ? 'will use' : 'is using'} the system default: ${auto.label}.` : `The chosen microphone isn't connected, so Nodie ${inUse === null ? 'will use' : 'is using'} the system default.`);
            else if (plan.chosen) lines.push(plan.device?.label ? `${verb} ${plan.device.label}.` : `${verb} the chosen microphone.`);
            else lines.push(auto?.label ? `${verb} ${auto.label} (the system default).` : `${verb} the system default.`);
        }
        const recommended = named.find(isEchoCancel);
        if (recommended && !isEchoCancel(capturing ? heard : plan.device)) lines.push(`${recommended.label} is recommended: it stops Nodie hearing herself.`);
        // Only once names are known can "no echo-cancelled microphone" be told.
        if (!recommended && list.some(device => device.label)) lines.push(sofa ? 'Set up echo cancellation (see Sofa → Settings → Microphone).' : 'No echo-cancelled microphone: Nodie may hear herself through loudspeakers.');
        if (list.length && !list.some(device => device.label)) lines.push("Microphone names appear once Nodie has been allowed to use the microphone.");
        if (!list.length) lines.push('No microphone found.');
        return { options, value: choice, status: lines.join(' '), missing: plan.missing };
    }

    const api = { isEchoCancel, systemDefault, resolve, constraints, list, open, describe, watch, inUse };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (root) root.NodieMicrophone = api;
})(typeof window !== 'undefined' ? window : globalThis);
