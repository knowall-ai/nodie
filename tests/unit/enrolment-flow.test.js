const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const flow = require('../../modules/enrolment-flow');
const { addressedIntent, SpokenControls } = require('../../modules/spoken-controls');
const { EnrolmentOverlay } = require('../../modules/enrolment-overlay');
const { assessFace, assessVoice } = require('../../lib/enrolment');

const run = (mode, ...events) => events.reduce((state, event) => flow.transition(state, ...[].concat(event)), flow.create(mode));

test('the guide walks consent → face → voice → name → confirm → saving → done', () => {
    assert.throws(() => flow.create('iris'), /Invalid enrolment mode/);
    let s = flow.create('both');
    assert.deepEqual([s.step, s.want], ['consent', { face: true, voice: true }]);
    const steps = [];
    for (const event of ['start', 'captured', 'captured', ['name', ' Ben '], 'save', ['saved', { name: 'Ben' }]]) { s = flow.transition(s, ...[].concat(event)); steps.push(s.step); }
    assert.deepEqual(steps, ['face', 'voice', 'name', 'confirm', 'saving', 'done']);
    assert.deepEqual([s.name, s.got, s.result], ['Ben', { face: true, voice: true }, { name: 'Ben' }]);
    assert.deepEqual(flow.trail(s).map(([id]) => id), ['consent', 'face', 'voice', 'name']);
    assert.equal(run('face', 'start').step, 'face');
    assert.equal(run('face', 'start', 'captured').step, 'name');
    assert.equal(run('voice', 'start').step, 'voice');
    assert.equal(run('voice', 'start', 'captured').step, 'name');
    assert.deepEqual(flow.trail(flow.create('voice')).map(([, label]) => label), ['Privacy', 'Voice', 'Name']);
});

test('Back closes the guide from every step except while saving', () => {
    const paths = { consent: [], face: ['start'], voice: ['start', 'captured'], name: ['start', 'captured', 'captured'], confirm: ['start', 'captured', 'captured', ['name', 'Ben']], done: ['start', 'captured', 'captured', ['name', 'Ben'], 'save', ['saved', {}]] };
    for (const [step, events] of Object.entries(paths)) {
        const state = run('both', ...events);
        assert.equal(state.step, step);
        assert.equal(flow.transition(state, 'back').step, 'closed', step);
    }
    const saving = run('both', 'start', 'captured', 'captured', ['name', 'Ben'], 'save');
    assert.equal(flow.transition(saving, 'back'), saving, 'a save is never abandoned half-way');
});

test('events that do not belong to the current step change nothing', () => {
    const consent = flow.create('both');
    for (const event of ['captured', 'skip', ['name', 'Ben'], 'save', ['saved', {}], 'rename', 'failed', 'nonsense']) assert.equal(flow.transition(consent, ...[].concat(event)), consent, String(event));
    const face = run('both', 'start');
    assert.equal(flow.transition(face, 'start'), face);
    assert.equal(flow.transition(face, 'name', 'Ben'), face, 'no name before something was captured');
    const name = run('both', 'start', 'captured', 'captured');
    for (const bad of ['', '   ', 'x'.repeat(41), 'Ben\u0007', 42, null]) assert.equal(flow.transition(name, 'name', bad), name);
    assert.equal(flow.transition(name, 'save'), name, 'saving needs the confirm screen');
});

test('a step can be skipped only while something else is still learned', () => {
    const face = run('both', 'start');
    assert.equal(flow.canSkip(face), true);
    const skipped = flow.transition(face, 'skip');
    assert.deepEqual([skipped.step, skipped.want], ['voice', { face: false, voice: true }]);
    assert.equal(flow.canSkip(skipped), false, 'voice is now the only thing left');
    assert.deepEqual(flow.trail(skipped).map(([id]) => id), ['consent', 'voice', 'name']);
    const voice = run('both', 'start', 'captured');
    const noVoice = flow.transition(voice, 'skip');
    assert.deepEqual([noVoice.step, noVoice.want, noVoice.got], ['name', { face: true, voice: false }, { face: true, voice: false }]);
    assert.equal(flow.canSkip(run('face', 'start')), false);
    assert.equal(flow.canSkip(run('voice', 'start')), false);
    assert.equal(flow.canSkip(flow.create('both')), false);
});

test('the name can be changed, and a failed save returns to the confirm screen with the reason', () => {
    const confirm = run('both', 'start', 'captured', 'captured', ['name', 'Ben']);
    const renamed = flow.transition(confirm, 'rename');
    assert.deepEqual([renamed.step, renamed.name], ['name', null]);
    const failed = run('both', 'start', 'captured', 'captured', ['name', 'Ben'], 'save', ['failed', 'Nodie already knows 32 faces']);
    assert.deepEqual([failed.step, failed.name, failed.error], ['confirm', 'Ben', 'Nodie already knows 32 faces']);
    assert.equal(flow.transition(failed, 'save').error, null);
});

test('a spoken answer yields a name, or nothing', () => {
    for (const [said, name] of [['Ben', 'Ben'], ['ben.', 'Ben'], ['My name is Ben.', 'Ben'], ["I'm Sarah", 'Sarah'], ['I am mary jane', 'Mary Jane'], ['Call me Jo, please', 'Jo'], ['you can call me Bex!', 'Bex'], ["It's Zoë", 'Zoë'], ['Hi Nodie, my name is Anne-Marie', 'Anne-Marie'], ['um, Tom', 'Tom'], ['This is O’Neil', 'O’Neil'], ['My name\'s McKay', 'McKay'], ['Okay. I am Søren.', 'Søren']])
        assert.equal(flow.nameFromSpeech(said), name, said);
    for (const said of ['', '   ', 'What do you mean?', 'I do not want to', 'no', 'cancel', 'Nodie', 'what', 'my name is', 'Ben 10', 'the quick brown fox jumps', 'I am not telling you', 'who are you', 'x'.repeat(60), null, 7])
        assert.equal(flow.nameFromSpeech(said), null, String(said));
});

test('every reason the main process can give has words on screen', () => {
    const face = { box: [560, 260, 160, 180], vector: Array.from({ length: 128 }, (_, i) => i ? 0 : 1) };
    const frame = (faces, skipped = []) => ({ size: [1280, 720], faces, skipped });
    const codes = new Set(['look-straight', 'too-far', 'different', 'done']);
    for (const f of [frame([]), frame([face, { ...face, box: [200, 260, 160, 180] }]), frame([], [{ box: [1, 1, 20, 20], reason: 'small' }]), frame([{ ...face, box: [20, 260, 160, 180] }]), frame([face])]) codes.add(assessFace(f, { samples: [] }, 1000).code);
    codes.add(assessFace(frame([face]), { samples: [], steady: [640, 350] }, 1000).code);
    for (const code of codes) assert.ok(flow.FACE_GUIDANCE[code], code);
    // 'turn' and 'wrong-way' take their words from the pose (your left / your right).
    for (const pose of ['left', 'right']) for (const code of ['turn', 'wrong-way']) assert.match(flow.faceGuidance({ code, pose }), new RegExp(`your ${pose}`), `${code} ${pose}`);
    assert.ok(codes.has('captured') && codes.has('hold-still') && codes.has('centre') && codes.has('closer') && codes.has('multiple') && codes.has('no-face'));
    for (const code of ['quiet', 'multiple', 'short', 'different', 'captured', 'done']) assert.ok(flow.VOICE_GUIDANCE[code], code);
    assert.equal(assessVoice({ speakers: [] }, { samples: [] }).code, 'quiet');
    assert.equal(flow.faceGuidance({ code: null, pose: 'left' }), flow.FACE_PROMPT.left);
    assert.equal(flow.faceGuidance({ code: 'closer', pose: 'left' }), 'Move a little closer');
    assert.equal(flow.faceGuidance(null), 'Look straight at the screen');
    assert.equal(flow.voiceGuidance(null), 'Use your normal voice');
    assert.equal(flow.PHRASES.length, 3);
    for (const phrase of flow.PHRASES) assert.ok(phrase.length < 90 && phrase.split(' ').length >= 8, phrase);
});

test('"Nodie, learn my face / my voice / who I am" start the guide, only when directly addressed', () => {
    for (const [text, intent] of [
        ['Nodie, learn my face', 'enrol-face'], ['Nodie, add my face', 'enrol-face'], ['Hey Nodie, can you remember my face please', 'enrol-face'], ['Nodie, learn what I look like', 'enrol-face'], ['Nodie, add a face profile', 'enrol-face'],
        ['Nodie, learn my voice', 'enrol-voice'], ['Nodie, add my voice', 'enrol-voice'], ['Nodie, add a voice profile', 'enrol-voice'], ['Nodie, add a speaker profile', 'enrol-voice'], ['Nody, remember what I sound like', 'enrol-voice'],
        ['Nodie, learn who I am', 'enrol-both'], ['Nodie, remember who I am', 'enrol-both'], ['Nodie, learn my face and voice', 'enrol-both'], ['Nodie, learn my voice and my face', 'enrol-both'], ['Nodie, add a person', 'enrol-both'], ['Nodie, add another person', 'enrol-both'], ['Nodie, get to know me', 'enrol-both'], ['Nodie, could you learn who I am?', 'enrol-both'],
        ['Nodie, open the voices settings', 'settings-voices'], ['Nodie, open people', 'settings-voices'], ['Nodie, open the faces settings', 'settings-faces']
    ]) assert.equal(addressedIntent(text), intent, text);
    for (const text of ['learn my face', 'Please learn who I am', 'She said Nodie learn my face', 'Nodie, "learn my face"', 'Nodie, do not learn my face', 'Nodie, what if I said learn my voice', 'Nodie, explain how you learn my face', 'Nodie, learn my', 'Nodie, remember my', 'Nodie, add a speaker', 'Nodie, set up my speaker', "Nodie, remember my wife's birthday", 'Nodie, learn my face tomorrow', 'Nodie, remember who I am talking about', 'Nodie, do you know who I am'])
        assert.equal(addressedIntent(text), null, text);
});

test('a spoken request opens the guide in the right mode, from the microphone transcript only', async () => {
    const opened = [];
    const renderer = { enrolment: { available: true, open: async mode => { opened.push(mode); return true; } } };
    const controls = new SpokenControls(renderer);
    assert.equal(await controls.accept('Nodie, learn who I am'), true);
    assert.equal(await controls.accept('Nodie, learn my voice'), true);
    assert.equal(await controls.accept('Nodie, learn my face'), true);
    assert.deepEqual(opened, ['both', 'voice', 'face']);
    await controls.event({ type: 'response.text.delta', delta: 'Nodie, learn my face' });
    await controls.event({ type: 'response.created' });
    assert.equal(opened.length, 3, 'Nodie’s own words never start it');
    for (const delta of ['Nodie,', 'learn', 'my', 'face']) await controls.event({ type: 'conversation.item.input_audio_transcription.delta', delta });
    assert.equal(await controls.event({ type: 'response.created' }), true);
    assert.equal(opened.at(-1), 'face');
    assert.equal(await new SpokenControls({ enrolment: { available: false } }).accept('Nodie, learn my face'), false, 'left to conversation where the guide cannot run');
    assert.equal(await new SpokenControls({}).accept('Nodie, learn my face'), false);
});

test('while the guide is open speech is not conversation: only the name step listens', () => {
    const overlay = new EnrolmentOverlay({}, { api: {}, flow });
    assert.equal(overlay.active, false); assert.equal(overlay.available, false);
    const went = []; overlay.choose = name => { went.push(['name', name]); };
    overlay.heard = { textContent: '' };
    overlay.state = run('both', 'start', 'captured');
    assert.equal(overlay.active, true);
    for (const delta of ['Hello', 'Nodie']) overlay.voiceEvent({ type: 'conversation.item.input_audio_transcription.delta', delta });
    overlay.voiceEvent({ type: 'response.created' });
    assert.deepEqual(went, [], 'reading the phrases aloud never names anyone');
    overlay.state = run('both', 'start', 'captured', 'captured');
    for (const delta of ['My', 'name', 'is', 'Ben.']) overlay.voiceEvent({ type: 'conversation.item.input_audio_transcription.delta', delta });
    assert.equal(overlay.heard.textContent, '“My name is Ben.”');
    overlay.voiceEvent({ type: 'response.text.delta', delta: 'Priya' });
    overlay.voiceEvent({ type: 'response.created' });
    assert.deepEqual(went, [['name', 'Ben']]);
    overlay.voiceEvent({ type: 'response.created' });
    assert.equal(went.length, 1, 'one utterance, one proposal');
    overlay.voiceEvent({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'What do you mean?' });
    assert.match(overlay.heard.textContent, /didn’t catch a name/);
    overlay.hear('I am Mia'); // local voice mode hands over a finished transcript
    assert.deepEqual(went.at(-1), ['name', 'Mia']);
    const renderer = fs.readFileSync('renderer.js', 'utf8'), local = fs.readFileSync('modules/local-voice-session.js', 'utf8');
    assert.match(renderer, /if\(this\.enrolment\?\.active\)\{\s*this\.enrolment\.voiceEvent\(data\);\s*if\(data\.type==='response\.created'\)this\.controlOnlyResponse=true;\s*if\(!data\.type\.startsWith\('response\.'\)\)return;/);
    assert.ok(local.indexOf('this.renderer.enrolment?.active') < local.indexOf('spokenControls.accept(result.transcript)'), 'local voice hands the transcript to the guide before controls or a reply');
});

test('the guide is wired into the avatar window, Settings and the web allow-list', () => {
    const index = fs.readFileSync('index.html', 'utf8');
    assert.ok(index.indexOf('modules/enrolment-flow.js') < index.indexOf('modules/enrolment-overlay.js'));
    assert.ok(index.indexOf('modules/enrolment-overlay.js') < index.indexOf('src="renderer.js"'));
    assert.match(index, /href="enrolment\.css"/);
    assert.match(fs.readFileSync('settings.html', 'utf8'), /<button id="enrol-person" type="button"[^>]*>Set up face and voice<\/button>/);
    // One entry point, the whole guide (consent, face, voice, name) unchanged.
    assert.match(fs.readFileSync('settings.js', 'utf8'), /el\('enrol-person'\)\.onclick = \(\) => api\.openEnrolment\('both'\)/);
    // Adding the missing half for someone uses the same guide, for just that half.
    assert.match(fs.readFileSync('settings.js', 'utf8'), /\['Add their face', \(\) => api\.openEnrolment\('face'\)/);
    assert.match(fs.readFileSync('settings.js', 'utf8'), /\['Add their voice', \(\) => api\.openEnrolment\('voice'\)/);
    const css = fs.readFileSync('enrolment.css', 'utf8');
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
    for (const file of ['modules/enrolment-flow.js', 'modules/enrolment-overlay.js', 'enrolment.css']) assert.ok(fs.readFileSync('lib/web-server.js', 'utf8').includes(`'${file}'`), file);
});

test('a name that belongs to someone else asks before replacing, with the safe answer first', () => {
    const named = run('both', 'start', 'captured', 'captured');
    const same = flow.transition(named, 'name', { name: 'Ben', known: true, mismatch: [] });
    assert.deepEqual([same.step, same.known, flow.transition(same, 'save').replace], ['confirm', true, false], 'a match is an ordinary confirm and never sends replace');
    const other = flow.transition(named, 'name', { name: 'Ben', known: true, mismatch: ['face', 'bogus'] });
    assert.deepEqual([other.step, other.name, other.mismatch], ['replace', 'Ben', ['face']]);
    assert.equal(flow.transition(other, 'rename').step, 'name');
    assert.equal(flow.transition(other, 'back').step, 'closed');
    const saving = flow.transition(other, 'save');
    assert.deepEqual([saving.step, saving.replace], ['saving', true]);
    assert.equal(flow.transition(saving, 'failed', 'x').step, 'replace', 'a failed replace returns to the question');
    // The stores changed between the check and the save: main reports it, and the question is asked.
    const late = flow.transition(flow.transition(same, 'save'), 'mismatch', { name: 'Ben', mismatch: ['voice'] });
    assert.deepEqual([late.step, late.mismatch, late.replace], ['replace', ['voice'], false]);
    assert.equal(flow.transition(same, 'mismatch', { mismatch: ['face'] }), same, 'only a save can report it');
    assert.equal(flow.trail(other).length, flow.trail(named).length);
});

test('the guide is hard to trip over: focus, timers, microphone, playback and copy', () => {
    const overlay = fs.readFileSync('modules/enrolment-overlay.js', 'utf8'), css = fs.readFileSync('enrolment.css', 'utf8'), main = fs.readFileSync('main.js', 'utf8');
    // One bold white border on focus, no halo or glow (the owner's rule).
    for (const rule of css.match(/[^{}]*:focus[^{}]*\{[^}]*\}/g)) assert.doesNotMatch(rule, /box-shadow/, rule);
    assert.match(css, /\.enrol-button:focus \{ outline: \.2em solid #fff;/);
    // Looking and listening steps focus the guide itself, never Stop; a non-matching name is never focused.
    assert.match(overlay, /this\.capturing \? this\.root : /);
    assert.match(overlay, /if \(hadFocus && match\) this\.chips\.querySelector\('\.enrol-primary'\)/);
    assert.doesNotMatch(overlay, /chips\.querySelector\('button'\)\.focus/);
    assert.match(overlay, /this\.button\('Change the name', \(\) => this\.go\('rename'\), true\), this\.button\(`Replace \$\{name\}’s \$\{what\}`/, 'on the replace question the safe answer is primary');
    // Walk-away timer, restarted only by a key, a face in view or a voice.
    assert.equal(EnrolmentOverlay.IDLE_MS, 90000);
    assert.match(overlay, /if \(reply\.code !== 'no-face'\) this\.touch\(\);/);
    assert.match(overlay, /if \(reply\.code !== 'quiet'\) this\.touch\(\);/);
    assert.match(overlay, /onEnrolmentExpired\?\.\(\(\) => this\.close\(\)\)/);
    // A muted microphone is asked for, like the camera; a playing reply stops; a late open is undone.
    assert.match(overlay, /if \(this\.renderer\?\.controls\?\.microphoneOn\?\.\(\)\) this\.showVoiceLive\(\); else this\.microphoneOff\(\);/);
    assert.match(overlay, /void this\.renderer\?\.stopPlayback\?\.\(\);/);
    assert.match(overlay, /if \(generation !== this\.generation\) \{ if \(borrowed && !this\.active\) this\.api\.windowAction\('restore'\)/);
    assert.match(overlay, /Come within about a metre and a half of the camera/);
    assert.doesNotMatch(overlay, /Sit where you normally would/);
    // Main: reload or crash of the avatar window drops the session; local speech is only transcribed.
    assert.match(main, /for \(const gone of \['did-navigate', 'render-process-gone', 'destroyed'\]\) win\.webContents\.on\(gone, \(\) => enrolment\.cancel\(\)\);/);
    assert.match(main, /voice\.converse\(audio, \{ transcribeOnly: Boolean\(enrolment\.session\), desktop: launchMode === 'compact' \}\)/);
    const localVoiceSource = fs.readFileSync('lib/local-voice.js', 'utf8'), transcribeOnlyAt = localVoiceSource.indexOf('if (transcribeOnly) return { transcript: text, silent: true };');
    assert.ok(transcribeOnlyAt > 0 && ['this.speakerRecognition?.analyse(', 'this.recall(text)', 'localTurnGate('].every(step => localVoiceSource.indexOf(step) > transcribeOnlyAt), 'no speaker analysis, memory, audio gate, model turn, reply or history');
});

test('the walk-away timer closes the guide; a key press restarts it', async () => {
    const overlay = new EnrolmentOverlay({}, { api: {}, flow });
    let closed = 0; overlay.close = () => { closed++; overlay.state = null; };
    const before = EnrolmentOverlay.IDLE_MS; EnrolmentOverlay.IDLE_MS = 60;
    try {
        overlay.state = run('both', 'start');
        overlay.touch();
        await new Promise(resolve => setTimeout(resolve, 40));
        overlay.key({ key: 'ArrowRight', target: null, preventDefault() {}, stopPropagation() {} });
        await new Promise(resolve => setTimeout(resolve, 40));
        assert.equal(closed, 0, 'a key press is activity');
        await new Promise(resolve => setTimeout(resolve, 60));
        assert.equal(closed, 1);
        overlay.state = { ...run('both', 'start', 'captured', 'captured'), step: 'saving' };
        overlay.touch();
        await new Promise(resolve => setTimeout(resolve, 90));
        assert.equal(closed, 1, 'never in the middle of a save');
        overlay.state = null; clearTimeout(overlay.idleTimer);
    } finally { EnrolmentOverlay.IDLE_MS = before; }
});
