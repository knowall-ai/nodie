const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parse } = require('../../modules/settings-request');
const { OwnSettings, LINES } = require('../../lib/own-settings');
const { SofaScreen } = require('../../lib/sofa-screen');
const { addressedIntent, SpokenControls } = require('../../modules/spoken-controls');
// On Windows a socket path is not a named pipe, so listen fails with EACCES.
const socketSkip = process.platform === 'win32' ? "Sofa Launcher's control socket is a Unix socket ($XDG_RUNTIME_DIR/sofa-launcher/control.sock), Linux only" : false;
// Never read a real Sofa now-playing report or socket from the developer's session.
process.env.XDG_RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sofa-runtime-'));

const TILES = [{ appId: 'netflix', name: 'Netflix', type: 'app', running: true }, { appId: 'nodie', name: 'Nod.ie', type: 'app', running: true }];
/** A fake Sofa control socket (private 0700 directory, 0600 socket), as in sofa-screen.test.js. */
async function fakeSofa(handler) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sofa-settings-'));
    fs.chmodSync(dir, 0o700);
    const file = path.join(dir, 'control.sock');
    const requests = [];
    const server = net.createServer(socket => {
        let buffer = '';
        socket.on('data', chunk => {
            buffer += chunk;
            if (!buffer.includes('\n')) return;
            const message = JSON.parse(buffer.slice(0, buffer.indexOf('\n')));
            requests.push(message);
            socket.end(JSON.stringify(handler(message)) + '\n');
        });
        socket.on('error', () => {});
    });
    await new Promise(resolve => server.listen(file, resolve));
    fs.chmodSync(file, 0o600);
    return { file, requests, close: () => new Promise(resolve => server.close(() => { fs.rmSync(dir, { recursive: true, force: true }); resolve(); })) };
}
const listReply = (pip = null) => ({ ok: true, tiles: TILES, screen: 'app', pip });

/** A fake desktop: her window (front or not) and the Settings panel, recording the order of events. */
function desktop({ front = true } = {}) {
    const events = [];
    const state = { front, shown: false, showWorks: true };
    return {
        state, events,
        options: {
            front: () => state.front,
            show: () => { events.push(`show:${state.front ? 'front' : 'not-front'}`); if (!state.front) throw new Error('off screen'); if (state.showWorks) state.shown = true; },
            shown: () => state.shown,
            close: () => { events.push('close'); state.shown = false; },
            cancel: () => events.push('cancel'),
            frontMs: 300, shownMs: 200, pollMs: 10, pipPollMs: 40
        }
    };
}

test('settings requests: hers, Sofa\'s, open and close, only when addressed', () => {
    for (const [text, expected] of [
        ['Nodie, open your settings', { action: 'open', owner: 'own' }],
        ['Nodie, open settings', { action: 'open', owner: 'own' }],
        ['Nodie, show me your settings', { action: 'open', owner: 'own' }],
        ['Nodie settings', { action: 'open', owner: 'own' }],
        ["Hey Nodie, can you open Nodie's settings please?", { action: 'open', owner: 'own' }],
        ['Nodie, bring up the settings page', { action: 'open', owner: 'own' }],
        ['Nodie, close your settings', { action: 'close', owner: 'own' }],
        ['Nodie, exit settings', { action: 'close', owner: 'own' }],
        ['Nodie, open Sofa settings', { action: 'open', owner: 'sofa' }],
        ["Nodie, open Sofa's settings", { action: 'open', owner: 'sofa' }],
        ['Nodie, open the launcher settings', { action: 'open', owner: 'sofa' }],
        ['Nodie, show me the Sofa Launcher settings', { action: 'open', owner: 'sofa' }]
    ]) assert.deepEqual(parse(text), expected, text);
    // Sofa's mic button (push-to-talk) and her wake word address her without the name.
    assert.deepEqual(parse('open settings', { addressed: true }), { action: 'open', owner: 'own' });
    assert.deepEqual(parse('close the settings', { addressed: true }), { action: 'close', owner: 'own' });
});

test('negation, quotes, questions, reported speech and other talk are not settings requests', () => {
    for (const text of [
        'open settings', 'open your settings', 'She said Nodie open your settings',
        "Nodie, don't open your settings", 'Nodie, do not open settings', 'Nodie, never open settings',
        'Nodie, "open settings"', 'Nodie, “open your settings”',
        'Nodie, how do I open settings?', 'Nodie, what if I open your settings', 'Nodie, where are your settings?',
        'Nodie, explain your settings', 'Nodie, the settings are wrong', 'Nodie, open Netflix', 'Nodie, open the people settings',
        'Nodie, open settings later', 'Nodie, change your settings to dark'
    ]) assert.equal(parse(text), null, text);
    assert.equal(parse("don't open settings", { addressed: true }), null);
});

test('on screen: the panel opens with no Sofa request and the reply is the real result', async () => {
    const d = desktop({ front: true });
    const result = await new OwnSettings(d.options).run({ action: 'open', owner: 'own' });
    assert.deepEqual([result.status, result.say, result.action], ['done', LINES.opened, 'settings']);
    assert.deepEqual(d.events, ['show:front']);
});

test('not in front: Sofa is asked to bring her forward first, then Settings opens once she is on screen', { skip: socketSkip }, async () => {
    const d = desktop({ front: false });
    const sofa = await fakeSofa(message => {
        // Sofa brings her app forward a moment after the request, as the real launcher does.
        if (message.cmd === 'open') setTimeout(() => { d.events.push('front'); d.state.front = true; }, 50);
        return message.cmd === 'list' ? listReply() : { ok: true };
    });
    try {
        const screen = new SofaScreen({ file: sofa.file });
        const result = await new OwnSettings({ ...d.options, sofa: screen }).run({ action: 'open', owner: 'own' });
        assert.deepEqual(sofa.requests, [{ v: 1, cmd: 'open', appId: 'nodie' }]);
        assert.deepEqual(d.events, ['front', 'show:front'], 'Settings opens only after she is in front');
        assert.equal(result.status, 'done');
        assert.equal(result.say, LINES.opened);
    } finally { await sofa.close(); }
});

test('in Sofa\'s picture-in-picture corner: Settings waits until the corner has really ended', { skip: socketSkip }, async () => {
    const d = desktop({ front: true });
    let pip = { base: 'netflix', inset: 'nodie', focused: 'base' };
    const sofa = await fakeSofa(message => {
        // Her window is visible the whole time (isFront() is true in the corner); only Sofa's pip says otherwise.
        if (message.cmd === 'open') setTimeout(() => { d.events.push('pip-ended'); pip = null; }, 60);
        return message.cmd === 'list' ? listReply(pip) : { ok: true };
    });
    try {
        const result = await new OwnSettings({ ...d.options, sofa: new SofaScreen({ file: sofa.file }) }).run({ action: 'open', owner: 'own' });
        assert.equal(result.status, 'done');
        assert.deepEqual(sofa.requests.slice(0, 2).map(r => r.cmd), ['list', 'open']);
        assert.equal(sofa.requests[1].appId, 'nodie');
        assert.ok(sofa.requests.filter(r => r.cmd === 'list').length >= 2, 'the corner is checked again after the open');
        assert.ok(sofa.requests.filter(r => r.cmd === 'list').length <= 6, 'spaced out for Sofa\'s rate limit');
        assert.deepEqual(d.events, ['pip-ended', 'show:front'], 'Settings opens only after the corner ended');
    } finally { await sofa.close(); }
});

test('no false success: still in the corner when the wait ends, so Settings is not opened', { skip: socketSkip }, async () => {
    const d = desktop({ front: true });
    const sofa = await fakeSofa(message => message.cmd === 'list' ? listReply({ base: 'nodie', inset: 'garden', focused: 'inset' }) : { ok: true });
    try {
        const result = await new OwnSettings({ ...d.options, sofa: new SofaScreen({ file: sofa.file }) }).run({ action: 'open', owner: 'own' });
        assert.deepEqual([result.status, result.say], ['error', LINES['not-front']]);
        assert.deepEqual(d.events, []);
    } finally { await sofa.close(); }
});

test('no false success: Sofa never brings her forward, so Settings is not opened and she says so', { skip: socketSkip }, async () => {
    const d = desktop({ front: false });
    const sofa = await fakeSofa(() => ({ ok: true }));
    try {
        const result = await new OwnSettings({ ...d.options, sofa: new SofaScreen({ file: sofa.file }) }).run({ action: 'open', owner: 'own' });
        assert.equal(result.status, 'error');
        assert.equal(result.say, LINES['not-front']);
        assert.deepEqual(d.events, [], 'Settings is never shown while she is off screen');
        assert.doesNotMatch(result.say, /here are/i);
    } finally { await sofa.close(); }
});

test('no false success: Sofa refuses (locked), or the panel never appears', { skip: socketSkip }, async () => {
    const d = desktop({ front: false });
    const sofa = await fakeSofa(message => message.cmd === 'open' ? { ok: false, error: 'locked' } : listReply());
    try {
        const locked = await new OwnSettings({ ...d.options, sofa: new SofaScreen({ file: sofa.file }) }).run({ action: 'open', owner: 'own' });
        assert.deepEqual([locked.status, locked.say], ['error', LINES.locked]);
        assert.deepEqual(d.events, []);
    } finally { await sofa.close(); }
    const stuck = desktop({ front: true });
    stuck.state.showWorks = false;
    const result = await new OwnSettings(stuck.options).run({ action: 'open', owner: 'own' });
    assert.deepEqual([result.status, result.say], ['error', LINES.failed]);
    assert.deepEqual(stuck.events, ['show:front', 'cancel'], 'the panel that never showed is dropped, so it cannot open later');
});

test('without Sofa: opens only if she is already on screen, otherwise asks to be opened first', async () => {
    const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'no-sofa-')), 'control.sock');
    const away = desktop({ front: false });
    const result = await new OwnSettings({ ...away.options, sofa: new SofaScreen({ file: missing }) }).run({ action: 'open', owner: 'own' });
    assert.deepEqual([result.status, result.say], ['error', LINES['not-here']]);
    assert.deepEqual(away.events, []);
    const here = desktop({ front: true });
    assert.equal((await new OwnSettings({ ...here.options, sofa: new SofaScreen({ file: missing }) }).run({ action: 'open', owner: 'own' })).status, 'done');
});

test("Sofa's settings are not opened and nothing is sent; close reports the real state", { skip: socketSkip }, async () => {
    const d = desktop({ front: true });
    const sofa = await fakeSofa(() => ({ ok: true }));
    try {
        const settings = new OwnSettings({ ...d.options, sofa: new SofaScreen({ file: sofa.file }) });
        const result = await settings.run({ action: 'open', owner: 'sofa' });
        assert.deepEqual([result.status, result.say], ['unsupported', LINES.sofa]);
        assert.equal(sofa.requests.length, 0);
        assert.deepEqual(d.events, []);
        assert.deepEqual((await settings.run({ action: 'close', owner: 'own' })).say, LINES['not-open']);
        assert.deepEqual(d.events, ['close'], 'a panel still loading is dropped too');
        d.events.length = 0;
        await settings.run({ action: 'open', owner: 'own' });
        const closed = await settings.run({ action: 'close', owner: 'own' });
        assert.deepEqual([closed.status, closed.say], ['done', LINES.closed]);
        assert.equal(d.state.shown, false);
    } finally { await sofa.close(); }
});

test('SofaScreen.voiceCommand handles settings before tiles, for Sofa\'s mic (no name) and by name', { skip: socketSkip }, async () => {
    const d = desktop({ front: true });
    const sofa = await fakeSofa(message => message.cmd === 'list' ? listReply() : { ok: true });
    try {
        const screen = new SofaScreen({ file: sofa.file });
        screen.settings = new OwnSettings({ ...d.options, sofa: screen });
        const pushed = await screen.voiceCommand('open settings', { addressed: true });
        assert.deepEqual([pushed.handled, pushed.action, pushed.status], [true, 'settings', 'done']);
        const sofaOwn = await screen.voiceCommand('Nodie, open Sofa settings');
        assert.deepEqual([sofaOwn.handled, sofaOwn.status], [true, 'unsupported']);
        assert.equal(sofa.requests.filter(r => r.cmd === 'open').length, 0, 'never opened as a tile');
        assert.equal((await screen.voiceCommand('Nodie, what are your settings?')).handled, false);
        // Without a runner attached, settings requests still fall through to the model as before.
        assert.equal((await new SofaScreen({ file: sofa.file }).voiceCommand('Nodie, open your settings')).handled, false);
    } finally { await sofa.close(); }
});

test('her window: "Nodie settings" and "close your settings" go to main; the existing open intent is unchanged', async () => {
    assert.equal(addressedIntent('Nodie, open your settings'), 'settings');
    const calls = [];
    global.window = { nodie: { settingsVoiceCommand: async text => { calls.push(text); return { handled: true, status: 'done', say: 'Closed my settings.' }; } } };
    try {
        const notes = [];
        const controls = new SpokenControls({ showNotification: (text, kind) => notes.push([text, kind]) });
        assert.equal(await controls.accept('Nodie, close your settings'), true);
        assert.equal(await controls.accept('Nodie settings'), true);
        assert.deepEqual(calls, ['Nodie, close your settings', 'Nodie settings']);
        assert.deepEqual(notes[0], ['Closed my settings.', 'info']);
        global.window.nodie.settingsVoiceCommand = async () => ({ handled: true, status: 'error', say: LINES['not-here'] });
        assert.equal(await controls.accept('Nodie settings'), true);
        assert.deepEqual(notes.at(-1), [LINES['not-here'], 'error']);
    } finally { delete global.window; }
});

test('her window: every "open your settings" intent goes through the runner; People stays on the direct path', async () => {
    const calls = [], opened = [];
    global.window = { nodie: { settingsVoiceCommand: async text => { calls.push(text); return { handled: true, status: 'done', say: LINES.opened }; }, openSettings: async section => opened.push(section) } };
    try {
        const controls = new SpokenControls({ showNotification: () => {} });
        const phrases = ['Nodie, open your settings', 'Nodie, show me your settings', 'Nodie, open settings', 'Nodie, can you open the settings please', 'Nodie, show settings'];
        for (const text of phrases) {
            assert.equal(addressedIntent(text), 'settings', text);
            assert.ok(parse(text), `the runner's parser covers ${text}`);
            assert.equal(await controls.accept(text), true, text);
        }
        assert.deepEqual(calls, phrases);
        assert.equal(await controls.accept('Nodie, open the people settings'), true);
        assert.deepEqual(opened, ['voices'], 'only the People section uses openSettings directly');
    } finally { delete global.window; }
});

test('no false success: she goes off screen while the panel loads, so it is cancelled unseen', async () => {
    // Main closes the pending panel at ready-to-show when she is no longer on screen: it never becomes visible.
    const d = desktop({ front: true });
    d.options.show = () => { d.events.push('show'); setTimeout(() => { d.state.front = false; }, 20); };
    const result = await new OwnSettings(d.options).run({ action: 'open', owner: 'own' });
    assert.deepEqual([result.status, result.say], ['error', LINES['not-front']]);
    assert.equal(d.state.shown, false);
    assert.deepEqual(d.events, ['show', 'cancel'], 'the loading panel is invalidated, so returning later cannot show it');
    // Shown, but she left before the check: the runner closes it and still reports failure.
    const late = desktop({ front: true });
    late.options.show = () => { late.state.shown = true; late.state.front = false; };
    const second = await new OwnSettings(late.options).run({ action: 'open', owner: 'own' });
    assert.equal(second.status, 'error');
    assert.deepEqual(late.events, ['close', 'cancel']);
    assert.equal(late.state.shown, false);
});

test('main: every panel consults the current guard when ready to show, so an adopted gear panel is covered', () => {
    const main = fs.readFileSync(path.join(__dirname, '../../main.js'), 'utf8');
    // One ready-to-show handler per panel, checking the guard at fire time (no per-request guard to re-install).
    assert.match(main, /if \(!settingsMayShow\(pending\)\) \{.*pending\.destroy\(\); return; \}\n\s*pending\.show\(\);/);
    assert.doesNotMatch(main, /permitted/);
    // The voice request adopts any panel not yet visible, including one the gear button started.
    assert.match(main, /const win = showSettings\(null\);\s*\n(?:\s*\/\/.*\n)*\s*voiceSettings\.pending = win && !win\.isDestroyed\(\) && !win\.isVisible\(\) \? win : null;/);
    assert.match(main, /if \(settingsWindow === pending\) settingsWindow = null;/);
    // The guard itself, evaluated as main does when ready-to-show fires.
    const guard = main.match(/settingsMayShow = (win => [^;]+);/)[1];
    const voiceSettings = { pending: null };
    let here = true;
    const mayShow = new Function('voiceSettings', 'onScreen', `return ${guard};`)(voiceSettings, () => here);
    const gearPanel = {};
    assert.equal(mayShow(gearPanel), true, 'a gear panel nobody adopted shows as before');
    voiceSettings.pending = gearPanel; // adopted by a voice request while still loading
    here = false;
    assert.equal(mayShow(gearPanel), false, 'adopted, and she went off screen before it loaded: not shown');
    here = true;
    assert.equal(mayShow(gearPanel), true);
    voiceSettings.pending = null; here = false;
    assert.equal(mayShow(gearPanel), true, 'not owned by a voice request: the gear/tray behaviour is unchanged');
});

test('local voice mode: settings is a fast command in the voice turn (no model call), and her window does not repeat it', async () => {
    const d = desktop({ front: true });
    const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'no-sofa-')), 'control.sock');
    const screen = new SofaScreen({ file: missing });
    screen.settings = new OwnSettings(d.options);
    const { LocalVoice } = require('../../lib/local-voice');
    const chats = [];
    const values = { VOICE_MODE: 'local', LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://ollama', LOCAL_LLM_MODEL: 'test' };
    const voice = new LocalVoice({ config: (key, fallback) => values[key] ?? fallback, sofaScreen: screen, fetchImpl: async (url, options) => {
        if (url.includes('transcriptions')) return Response.json({ text: 'Nodie, open your settings' });
        if (url.includes('/api/chat')) { chats.push(JSON.parse(options.body)); return Response.json({ message: { content: 'Sure, opening them.' } }); }
        const wav = Buffer.alloc(64); wav.write('RIFF', 0); return new Response(wav);
    } });
    const result = await voice.converse(new Uint8Array(200));
    assert.equal(result.reply, LINES.opened);
    assert.deepEqual(result.action, { kind: 'sofa', action: 'settings', status: 'done' });
    assert.equal(chats.length, 0, 'no model turn');
    assert.deepEqual(d.events, ['show:front']);
    // Her window then sees the transcript: it must not run the request again, and lets the turn's reply play.
    const calls = [];
    global.window = { nodie: { settingsVoiceCommand: async text => { calls.push(text); return { handled: true, status: 'done', say: LINES.opened }; }, openSettings: async section => calls.push(section) } };
    try {
        const controls = new SpokenControls({ localVoice: {}, showNotification: () => {} });
        assert.equal(await controls.accept('Nodie, open your settings'), false);
        assert.equal(await controls.accept('Nodie settings'), false);
        assert.deepEqual(calls, []);
    } finally { delete global.window; }
});

test('a close while an open is waiting on Sofa overtakes it: "OK, I won\'t open them." and Settings never shows', { skip: socketSkip }, async () => {
    const d = desktop({ front: false });
    d.options.frontMs = 1000;
    // A slow Sofa: she comes forward only after the close has arrived.
    const sofa = await fakeSofa(message => { if (message.cmd === 'open') setTimeout(() => { d.state.front = true; }, 150); return message.cmd === 'list' ? listReply() : { ok: true }; });
    try {
        const settings = new OwnSettings({ ...d.options, sofa: new SofaScreen({ file: sofa.file }) });
        const opening = settings.run({ action: 'open', owner: 'own' });
        await new Promise(resolve => setTimeout(resolve, 50));
        const closed = await settings.run({ action: 'close', owner: 'own' });
        assert.deepEqual([closed.status, closed.say], ['ok', LINES['wont-open']]);
        const opened = await opening;
        assert.equal(opened.status, 'cancelled');
        assert.equal(opened.say, LINES.superseded);
        assert.doesNotMatch(opened.say, /settings/i, 'nothing that contradicts the close');
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.ok(!d.events.some(e => e.startsWith('show')), 'Settings never shows after the close');
        assert.ok(d.events.includes('cancel'));
        // The next open works normally.
        assert.equal((await settings.run({ action: 'open', owner: 'own' })).status, 'done');
    } finally { await sofa.close(); }
});

test('a newer open overtakes one still waiting: only the newer one shows and speaks the outcome', { skip: socketSkip }, async () => {
    const d = desktop({ front: false });
    d.options.frontMs = 1000;
    const sofa = await fakeSofa(message => { if (message.cmd === 'open') setTimeout(() => { d.state.front = true; }, 150); return message.cmd === 'list' ? listReply() : { ok: true }; });
    try {
        const settings = new OwnSettings({ ...d.options, sofa: new SofaScreen({ file: sofa.file }) });
        const first = settings.run({ action: 'open', owner: 'own' });
        await new Promise(resolve => setTimeout(resolve, 50));
        const second = await settings.run({ action: 'open', owner: 'own' });
        assert.deepEqual([(await first).status, (await first).say], ['cancelled', LINES.superseded]);
        assert.deepEqual([second.status, second.say], ['done', LINES.opened]);
        assert.deepEqual(d.events.filter(e => e.startsWith('show')), ['show:front'], 'shown once, by the newer request');
        assert.ok(!d.events.includes('cancel'), 'the overtaken open does not drop the newer request\'s panel');
    } finally { await sofa.close(); }
});
