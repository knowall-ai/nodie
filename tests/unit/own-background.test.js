const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SofaScreen, parseBackgroundRequest, ownerAnswer } = require('../../lib/sofa-screen');
const { OwnBackground, parseTheme, resolveOwn, ownChoices } = require('../../lib/own-background');
const { LocalVoice } = require('../../lib/local-voice');
const themes = require('../../lib/themes');
const { validateSettingsPatch, normalize } = require('../../lib/config-schema');
// On Windows a socket path is not a named pipe, so listen fails with EACCES.
const socketSkip = process.platform === 'win32' ? "Sofa Launcher's control socket is a Unix socket ($XDG_RUNTIME_DIR/sofa-launcher/control.sock), Linux only" : false;
// Never read a real Sofa now-playing report or socket from the developer's session.
process.env.XDG_RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sofa-runtime-'));

const SOFA_IDS = ['midnight', 'near-black', 'nebula', 'planet', 'snowy-night', 'fairy-lights', 'tree-glow'];
const sofaOptions = SOFA_IDS.map(id => ({ id, name: id.replace(/-/g, ' ').replace(/^./, c => c.toUpperCase()) }));

/** A fake Sofa 0.9.19 control socket: list (with a home/app screen) and background. */
async function fakeSofa({ screen = 'home' } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sofa-test-'));
    fs.chmodSync(dir, 0o700);
    const file = path.join(dir, 'control.sock');
    const state = { screen, value: 'midnight' }, requests = [];
    const server = net.createServer(socket => {
        let buffer = '';
        socket.on('data', chunk => {
            buffer += chunk;
            if (!buffer.includes('\n')) return;
            const message = JSON.parse(buffer.slice(0, buffer.indexOf('\n')));
            requests.push(message);
            let reply = { ok: true };
            if (message.cmd === 'list') reply = { ok: true, tiles: [{ appId: 'netflix', name: 'Netflix', type: 'app', running: state.screen === 'app' }], screen: state.screen, pip: null };
            else if (message.cmd === 'background' && message.value === undefined) reply = { ok: true, value: state.value, options: sofaOptions };
            else if (message.cmd === 'background') state.value = message.value;
            socket.end(JSON.stringify(reply) + '\n');
        });
        socket.on('error', () => {});
    });
    await new Promise(resolve => server.listen(file, resolve));
    fs.chmodSync(file, 0o600);
    return { file, state, requests, sets: () => requests.filter(r => r.cmd === 'background' && r.value !== undefined).map(r => r.value), close: () => new Promise(resolve => server.close(() => { fs.rmSync(dir, { recursive: true, force: true }); resolve(); })) };
}
/** Her settings in memory, saved through the real settings validation (as main's saveSettings does). */
function ownLook({ theme = 'standard', backdrop = 'snow', here = true, failSave = false } = {}) {
    const settings = { THEME: theme, CHRISTMAS_BACKDROP: backdrop }, saves = [];
    const own = new OwnBackground({
        settings: () => normalize({ ...settings }),
        save: async patch => { if (failSave) throw new Error('disk full'); validateSettingsPatch(patch); saves.push(patch); Object.assign(settings, patch); },
        here: () => here,
        now: () => new Date(2026, 6, 1) // July: Automatic shows Standard
    });
    return { own, settings, saves, setHere: value => { here = value; } };
}
const noSofa = () => path.join(os.tmpdir(), 'no-such-sofa', 'control.sock');

test('own background: her choices and themes come from lib/themes.js', () => {
    const fromThemes = themes.options().filter(o => o.id === 'background').flatMap(o => o.choices.map(c => c.id));
    assert.deepEqual(ownChoices().map(c => c.id), fromThemes);
    assert.ok(ownChoices().every(c => c.key === 'CHRISTMAS_BACKDROP' && c.theme === 'christmas'));
    const id = text => resolveOwn(text).choice?.id;
    assert.equal(id('christmas scene'), 'scene');
    assert.equal(id('snowy evening by the tree'), 'scene');
    assert.equal(id('the tree'), 'scene');
    assert.equal(id('snowy night'), 'snow');
    assert.equal(id('falling snow'), 'flakes');
    assert.equal(id('snowflakes'), 'flakes');
    assert.deepEqual(resolveOwn('christmas'), { themeOnly: 'christmas' });
    assert.ok(resolveOwn('nebula').none);
    assert.ok(resolveOwn('fairy lights').none);
});

test('own background: parsing tells her background and theme from Sofa\'s', () => {
    const parse = text => parseBackgroundRequest(text, { own: true });
    for (const [text, owner, request] of [
        ['Nodie, change your background to the Christmas scene', 'own', { kind: 'set', target: 'christmas scene' }],
        ['Nodie, put your Christmas background on', 'own', { kind: 'set', target: 'christmas' }],
        ['Nodie, use your snowy night background', 'own', { kind: 'set', target: 'snowy night' }],
        ["Nodie, change Nodie's background to falling snow", 'own', { kind: 'set', target: 'falling snow' }],
        ['Nodie, switch to your standard theme', 'own', { kind: 'theme', value: 'standard' }],
        ['Nodie, change your theme to automatic', 'own', { kind: 'theme', value: 'automatic' }],
        ['Nodie, Christmas theme', 'own', { kind: 'theme', value: 'christmas' }],
        ['Nodie, make yourself Christmassy', 'own', { kind: 'theme', value: 'christmas' }],
        ["Nodie, what's your background?", 'own', { kind: 'current' }],
        ["Nodie, change Sofa's background to nebula", 'sofa', { kind: 'set', target: 'nebula' }],
        ['Nodie, change the launcher background to planet', 'sofa', { kind: 'set', target: 'planet' }],
        ['Nodie, change the home screen background to planet', 'sofa', { kind: 'set', target: 'planet' }],
        ['Nodie, change the TV background to planet', 'sofa', { kind: 'set', target: 'planet' }],
        ['Nodie, next menu background', 'sofa', { kind: 'next' }],
        ['Nodie, what background is on the TV?', 'sofa', { kind: 'current' }],
        ['Nodie, change the background to snowy night', null, { kind: 'set', target: 'snowy night' }],
        ['Nodie, put the Christmas background on', null, { kind: 'set', target: 'christmas' }],
        ['Nodie, next background', null, { kind: 'next' }]
    ]) assert.deepEqual(parse(text), { owner, request }, text);
    assert.deepEqual(parseBackgroundRequest('switch to your standard theme', { own: true, addressed: true }).request, { kind: 'theme', value: 'standard' }, 'push-to-talk needs no name');
    for (const text of ['switch to your standard theme', 'Nodie, the background noise is loud', 'Nodie, I love your theme', 'Nodie, the theme tune is great', "Nodie, don't change your theme", 'Nodie, if you change your theme to Christmas', 'Nodie, say "Christmas theme"', 'Nodie, what theme park should we visit'])
        assert.equal(parse(text), null, text);
    assert.equal(parseTheme('make yourself useful'), null);
    // Without her settings every background request stays Sofa's (as before).
    assert.deepEqual(parseBackgroundRequest('Nodie, change your background to nebula'), { owner: 'sofa', request: { kind: 'set', target: 'nebula' } });
});

test('own background: setting it saves through the settings path; on Standard it turns the Christmas theme on and says so', async () => {
    const look = ownLook();
    assert.deepEqual(await look.own.run({ kind: 'set', target: 'snowy night' }), { status: 'done', say: 'Christmas theme on, with the snowy night.', note: 'I changed my own background or theme.' });
    assert.deepEqual(look.saves, [{ THEME: 'christmas', CHRISTMAS_BACKDROP: 'snow' }]);
    assert.equal((await look.own.run({ kind: 'set', target: 'falling snow' })).say, 'Falling snow it is.');
    assert.deepEqual(look.saves.at(-1), { CHRISTMAS_BACKDROP: 'flakes' });
    assert.equal((await look.own.run({ kind: 'next' })).say, 'Snowy evening by the tree it is.');
    assert.equal((await look.own.run({ kind: 'current' })).say, "I'm on my Christmas theme, with the snowy evening by the tree.");
    assert.equal((await look.own.run({ kind: 'list' })).say, 'My christmas backgrounds are Snowy night, Falling snow and Snowy evening by the tree.');
    assert.equal((await look.own.run({ kind: 'theme', value: 'christmas' })).say, 'My Christmas theme is already on.');
    assert.equal((await look.own.run({ kind: 'theme', value: 'standard' })).say, 'Standard theme on.');
    assert.equal((await look.own.run({ kind: 'current' })).say, "I'm on my Standard theme.");
    assert.equal((await look.own.run({ kind: 'set', target: 'christmas' })).say, 'Christmas theme on, with the snowy evening by the tree.');
    assert.equal((await look.own.run({ kind: 'theme', value: 'automatic' })).say, "Automatic theme on, so it's Standard for now.");
    assert.equal((await look.own.run({ kind: 'set', target: 'unicorns' })).status, 'not-found');
    assert.equal(look.settings.THEME, 'automatic');
    // Automatic outside the season shows Standard, so a Christmas background switches the theme to Christmas.
    assert.equal((await look.own.run({ kind: 'set', target: 'the tree' })).say, 'Christmas theme on, with the snowy evening by the tree.');
    const broken = ownLook({ failSave: true });
    assert.deepEqual(await broken.own.run({ kind: 'theme', value: 'christmas' }), { status: 'error', say: "I couldn't change my look just now.", note: 'I answered a request about my own background.' });
});

test('routing: "your" is hers, "Sofa\'s" / launcher / TV is Sofa\'s; a name only one has goes there without asking', { skip: socketSkip }, async () => {
    const sofa = await fakeSofa({ screen: 'home' });
    try {
        const look = ownLook({ here: false });
        const screen = new SofaScreen({ file: sofa.file, own: look.own });
        assert.equal((await screen.voiceCommand('Nodie, change your background to the Christmas scene')).say, 'Christmas theme on, with the snowy evening by the tree.');
        assert.deepEqual(sofa.sets(), []);
        assert.equal((await screen.voiceCommand("Nodie, change Sofa's background to snowy night")).say, 'Snowy night it is.');
        assert.deepEqual(sofa.sets(), ['snowy-night']);
        assert.equal(look.saves.length, 1);
        // Only Sofa has fairy lights and nebula: Sofa's, even while she is on screen.
        look.setHere(true);
        assert.equal((await screen.voiceCommand('Nodie, change the background to fairy lights')).say, 'Fairy lights it is.');
        assert.equal((await screen.voiceCommand('Nodie, nebula background')).say, 'Nebula it is.');
        // Only she has falling snow: hers, even while she is away and Sofa's home is showing.
        look.setHere(false);
        assert.equal((await screen.voiceCommand('Nodie, use the falling snow background')).say, 'Falling snow it is.');
        assert.deepEqual(sofa.sets(), ['snowy-night', 'fairy-lights', 'nebula']);
        assert.equal((await screen.voiceCommand('Nodie, switch to your standard theme')).say, 'Standard theme on.');
    } finally { await sofa.close(); }
});

test('routing: a name both have follows the screen (hers while on screen, Sofa\'s at home while away), else asks "Mine or Sofa\'s?"', { skip: socketSkip }, async () => {
    const sofa = await fakeSofa({ screen: 'home' });
    let clock = 1000;
    try {
        const look = ownLook({ here: true });
        const screen = new SofaScreen({ file: sofa.file, own: look.own, now: () => clock });
        assert.equal((await screen.voiceCommand('Nodie, change the background to snowy night')).say, 'Christmas theme on, with the snowy night.');
        assert.deepEqual(sofa.sets(), []);
        look.setHere(false);
        assert.equal((await screen.voiceCommand('Nodie, Christmas background')).say, 'Snowy night it is.');
        assert.deepEqual(sofa.sets(), ['snowy-night']);
        assert.equal((await screen.voiceCommand('Nodie, next background')).say, 'Fairy lights it is.', 'away at home: Sofa\'s');
        // Away while an app is showing: unknown, so ask.
        sofa.state.screen = 'app';
        const asked = await screen.voiceCommand('Nodie, put the Christmas background on');
        assert.equal(asked.say, "Mine or Sofa's?");
        assert.equal(asked.status, 'ambiguous');
        assert.ok(screen.followUpPending());
        assert.equal((await screen.voiceCommand('yours')).say, 'My Christmas theme is already on.');
        await screen.voiceCommand('Nodie, change the background to snowy night');
        assert.equal((await screen.voiceCommand("Sofa's please")).say, 'Snowy night it is.');
        assert.deepEqual(sofa.sets(), ['snowy-night', 'fairy-lights', 'snowy-night']);
        // Negated answers re-ask once, then drop; "no" cancels; unrelated talk is not an answer; the question expires.
        await screen.voiceCommand('Nodie, change the background to snowy night');
        assert.equal((await screen.voiceCommand('not yours')).say, 'OK, which one then?');
        assert.equal((await screen.voiceCommand("not Sofa's either")).say, "OK, I'll leave it.");
        assert.deepEqual(await screen.voiceCommand('yours'), { handled: false }, 'the question is gone');
        await screen.voiceCommand('Nodie, change the background to snowy night');
        assert.equal((await screen.voiceCommand('no')).say, "OK, I'll leave it.");
        await screen.voiceCommand('Nodie, change the background to snowy night');
        assert.deepEqual(await screen.voiceCommand('what time is it'), { handled: false });
        assert.deepEqual(await screen.voiceCommand('yours'), { handled: false });
        await screen.voiceCommand('Nodie, change the background to snowy night');
        clock += 30000;
        assert.deepEqual(await screen.voiceCommand('yours'), { handled: false }, 'expired');
        assert.deepEqual(sofa.sets(), ['snowy-night', 'fairy-lights', 'snowy-night'], 'nothing else sent');
    } finally { await sofa.close(); }
});

test('ownerAnswer: short answers only; negation never picks', () => {
    for (const text of ['yours', 'mine', 'your one', "Nodie's", 'the first one']) assert.deepEqual(ownerAnswer(text), { owner: 'own' }, text);
    for (const text of ["Sofa's", 'sofa', 'the TV', 'the launcher', 'the second one']) assert.deepEqual(ownerAnswer(text), { owner: 'sofa' }, text);
    for (const text of ['not yours', "don't do Sofa's", 'not the first one', 'not that one']) assert.deepEqual(ownerAnswer(text), { rejected: true }, text);
    for (const text of ['no', 'neither', 'never mind']) assert.deepEqual(ownerAnswer(text), { cancel: true }, text);
    for (const text of ['what time is it', "don't open Netflix", 'turn the lights on in the kitchen please now']) assert.deepEqual(ownerAnswer(text), {}, text);
});

test('without Sofa every background request is hers; unrelated talk and unknown bare names reach the model', async () => {
    const look = ownLook({ here: false });
    const screen = new SofaScreen({ file: noSofa(), own: look.own });
    assert.equal((await screen.voiceCommand('Nodie, change the background to snowy night')).say, 'Christmas theme on, with the snowy night.');
    assert.equal((await screen.voiceCommand('Nodie, what backgrounds are there?')).say, 'My christmas backgrounds are Snowy night, Falling snow and Snowy evening by the tree.');
    const saved = look.saves.length;
    for (const text of ['Nodie, the background noise is loud', 'Nodie, I love your theme', 'Nodie, unicorn background', 'switch to your standard theme'])
        assert.deepEqual(await screen.voiceCommand(text), { handled: false }, text);
    assert.equal(look.saves.length, saved);
    // "Sofa's" with no Sofa: the model answers, as for other screen commands.
    assert.deepEqual(await screen.voiceCommand("Nodie, change Sofa's background to nebula"), { handled: false });
});

test('voice service (push-to-talk) and local voice: changed by the app with no model turn', async () => {
    const look = ownLook();
    const screen = new SofaScreen({ file: noSofa(), own: look.own });
    assert.equal((await screen.voiceCommand('make yourself Christmassy', { addressed: true })).say, 'Christmas theme on, with the snowy night.');
    const chats = [];
    const values = { VOICE_MODE: 'local', LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://ollama', LOCAL_LLM_MODEL: 'test' };
    const voice = new LocalVoice({ config: (key, fallback) => values[key] ?? fallback, sofaScreen: screen, fetchImpl: async (url, options) => {
        if (url.includes('transcriptions')) return Response.json({ text: 'Nodie, switch to your standard theme' });
        if (url.includes('/api/chat')) { chats.push(JSON.parse(options.body)); return Response.json({ message: { content: 'Hello.' } }); }
        const wav = Buffer.alloc(64); wav.write('RIFF', 0); return new Response(wav);
    } });
    const result = await voice.converse(new Uint8Array(200));
    assert.equal(result.reply, 'Standard theme on.');
    assert.deepEqual(result.action, { kind: 'sofa', action: 'background', status: 'done' });
    assert.equal(result.note, 'I changed my own background or theme.');
    assert.equal(chats.length, 0);
    assert.deepEqual(look.saves.at(-1), { THEME: 'standard' });
});

test('main saves her look through the same settings path as the Settings page', () => {
    const main = fs.readFileSync('main.js', 'utf8');
    assert.match(main, /const saveSettings = settings => \{\n\s+let stage = 'validation';\n\s+try \{\n\s+validateSettingsPatch\(settings\);/);
    assert.match(main, /handle\('save-settings', settings => saveSettings\(settings\), true\);/);
    assert.match(main, /sofaScreen\.own = new \(require\('\.\/lib\/own-background'\)\.OwnBackground\)\(\{\n\s+settings: \(\) => config\(\),\n\s+save: patch => saveSettings\(patch\),/);
});

test('review: while "Mine or Sofa\'s?" waits, only a complete selection answers it; other speech runs nothing', { skip: socketSkip }, async () => {
    for (const text of ['what do you mean', 'are you there', 'turn off the TV', 'yours is nice', 'sofa is comfy']) assert.deepEqual(ownerAnswer(text), {}, text);
    for (const text of ['mine', 'yours', 'your one', "Nodie's", 'Nodie, yours please', "it's mine", 'the first one']) assert.deepEqual(ownerAnswer(text), { owner: 'own' }, text);
    for (const text of ["Sofa's", 'Sofa', "the TV's", 'the launcher', 'the home screen', 'the second one', "Sofa's please"]) assert.deepEqual(ownerAnswer(text), { owner: 'sofa' }, text);
    for (const text of ['not yours', "not Sofa's either", "don't do Sofa's", 'not the first one', 'not that one']) assert.deepEqual(ownerAnswer(text), { rejected: true }, text);
    const sofa = await fakeSofa({ screen: 'app' });
    try {
        const look = ownLook({ here: false });
        const screen = new SofaScreen({ file: sofa.file, own: look.own });
        for (const text of ['what do you mean', 'are you there', 'turn off the TV']) {
            assert.equal((await screen.voiceCommand('Nodie, change the background to snowy night')).say, "Mine or Sofa's?");
            assert.deepEqual(await screen.voiceCommand(text), { handled: false }, text);
            assert.deepEqual(await screen.voiceCommand('yours'), { handled: false }, `${text}: the question ended`);
        }
        assert.deepEqual(look.saves, []);
        assert.deepEqual(sofa.sets(), []);
        await screen.voiceCommand('Nodie, change the background to snowy night');
        assert.equal((await screen.voiceCommand("the TV's")).say, 'Snowy night it is.');
        await screen.voiceCommand('Nodie, change the background to snowy night');
        assert.equal((await screen.voiceCommand('Nodie, yours please')).say, 'Christmas theme on, with the snowy night.');
    } finally { await sofa.close(); }
});

test('review: owner questions ("does Sofa have", "have you got", "Sofa\'s background") parse before owner words are removed', { skip: socketSkip }, async () => {
    const parse = text => parseBackgroundRequest(text, { own: true });
    assert.deepEqual(parse('Nodie, what backgrounds does Sofa have?'), { owner: 'sofa', request: { kind: 'list' } });
    assert.deepEqual(parse('Nodie, what backgrounds has the launcher got?'), { owner: 'sofa', request: { kind: 'list' } });
    assert.deepEqual(parse('Nodie, what backgrounds have you got?'), { owner: 'own', request: { kind: 'list' } });
    assert.deepEqual(parse('Nodie, what backgrounds do you have?'), { owner: 'own', request: { kind: 'list' } });
    assert.deepEqual(parse("Nodie, what's Sofa's background?"), { owner: 'sofa', request: { kind: 'current' } });
    const sofa = await fakeSofa({ screen: 'home' });
    try {
        const screen = new SofaScreen({ file: sofa.file, own: ownLook({ here: true }).own });
        assert.equal((await screen.voiceCommand('Nodie, what backgrounds does Sofa have?')).say, "There's Midnight, Near black, Nebula, Planet, Snowy night and 2 more.");
        assert.equal((await screen.voiceCommand('Nodie, what backgrounds have you got?')).say, 'My christmas backgrounds are Snowy night, Falling snow and Snowy evening by the tree.');
        assert.equal((await screen.voiceCommand("Nodie, what's Sofa's background?")).say, 'This is Midnight.');
    } finally { await sofa.close(); }
});
