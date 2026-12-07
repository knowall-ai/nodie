/**
 * Settings → People: one section for faces, voices and who they belong to, with the guided set-up
 * as its one obvious entry point. Source-level checks of the wiring (settings.html, settings.js,
 * preload.js, main.js); the wording and row model are tested in settings-copy.test.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { addressedIntent } = require('../../modules/spoken-controls');

const html = fs.readFileSync('settings.html', 'utf8');
const js = fs.readFileSync('settings.js', 'utf8');
const main = fs.readFileSync('main.js', 'utf8');
const preload = fs.readFileSync('preload.js', 'utf8');
const people = html.slice(html.indexOf('id="sec-people"'), html.indexOf('id="sec-appearance"'));

test('People is the first section, in the main list, with the set-up button first', () => {
    assert.ok(html.indexOf('id="sec-people"') < html.indexOf('<div class="section"', html.indexOf('id="sec-people"') + 1), 'first section of the page');
    assert.ok(html.indexOf('id="sec-people"') < html.indexOf('class="section"', 0) + 40, 'nothing comes before it');
    assert.doesNotMatch(people.slice(0, people.indexOf('>')), /data-tv-group|data-tv-hide/, 'not under Advanced, and shown on the TV');
    const controls = [...people.matchAll(/<(button|input|select)\b[^>]*id="([^"]+)"/g)].map(m => m[2]);
    assert.equal(controls[0], 'enrol-person', 'the remote lands on "Set up face and voice"');
    assert.deepEqual(controls, ['enrol-person', 'people-enabled', 'room', 'people-split', 'face-enabled', 'speaker-enabled', 'people-forget'], 'one switch, the room, the split switches behind a button, one Forget everyone');
    // The separate switches sit behind a button the remote can reach (not <details>, not desktop-only).
    assert.match(people, /<button id="people-split" type="button" class="people-split" aria-expanded="false" aria-controls="people-split-box">Only faces or only voices<\/button>\s*<div id="people-split-box" class="people-advanced" hidden>/);
    assert.doesNotMatch(people.replace(/<!--[^]*?-->/g, ''), /<details|data-tv-hide/);
    assert.match(js, /el\('people-split'\)\.onclick = \(\) => \{[^]*?box\.hidden = !open;[^]*?el\('face-enabled'\)\.focus\(\)/);
});

test('the helper text names the spoken ways in, and they still work', () => {
    assert.match(people, /"Nodie, learn my face and voice" or "Nodie, get to know me"/);
    assert.equal(addressedIntent('Nodie, learn my face and voice'), 'enrol-both');
    assert.equal(addressedIntent('Nodie, get to know me'), 'enrol-both');
    assert.match(people, /no photos and no recordings, only on this computer/);
    assert.match(people, /Setting someone up turns recognition on\./, 'says the set-up switches recognition on');
    const text = people.replace(/<!--[^]*?-->/g, '').replace(/<[^>]+>/g, ' ');
    assert.doesNotMatch(text, /\bprofiles?\b|enrol|biometric|embedding/i, 'no jargon');
});

test('one switch turns faces and voices on or off together; Forget everyone asks first', () => {
    // Shown on only when both are, so a press while one is off turns both on.
    assert.match(js, /const on = faces\.enabled && voices\.enabled;\s*el\('people-enabled'\)\.checked = on;/);
    assert.match(js, /el\('people-enabled'\)\.onchange = async \(\) => \{[^]*?Promise\.all\(\[api\.faceEnabled\(on\), api\.speakerEnabled\(on\)\]\)/);
    assert.match(js, /el\('people-forget'\)\.onclick = async \(\) => \{\s*if \(await ui\.confirm\("Forget everyone\?[^"]*", 'Forget everyone', 'Keep'\)\)/, 'confirmation, with Keep the safe default');
    assert.match(js, /Promise\.all\(\[api\.faceForget\(\), api\.speakerForget\(\)\]\)/);
    // Forgetting one person asks first too.
    assert.match(js, /\['Forget this person', async \(\) => \{\s*if \(await ui\.confirm\(`Forget \$\{row\.name\}\?/);
});

test('rows: a person shows face and voice ticks and, when known, a memory count; unmatched rows offer "This is…"', () => {
    assert.match(js, /tick\('Face', row\.face\), tick\('Voice', row\.voice\)/);
    assert.match(js, /textContent: yes \? `\$\{label\} ✓` : `No \$\{label\.toLowerCase\(\)\} yet`/, 'not learned yet is neutral, not a red cross');
    assert.doesNotMatch(js, /✗/);
    assert.match(js, /if \(memories\) details\.append/, 'no count, no badge (never "0" for unknown)');
    assert.match(js, /if \(result\?\.status === 'connected'\) counts = result\.counts/, 'counts only from a connected memory');
    assert.match(js, /actions\.push\(\['This is…'/);
    assert.match(js, /button\.setAttribute\('aria-label', copy\.personSummary\(row\)\)/, 'the ticks are also said in words');
    // Memory names stay off the shared TV screen.
    assert.match(js, /if \(row\.memory && !tvLayout\(\)\) actions\.push\(\['See what Nodie remembers'/);
    assert.match(js, /if \(!tvLayout\(\) && links\.memoryAvailable && links\.memories\.length\) actions\.push\(\[row\.memory \? 'Change linked memories' : 'Link to memories'/, 'choosing a memory (which lists memory names) is desktop only');
    // And main.js sends no memory names to the shared-screen layouts at all.
    assert.match(main, /handle\('person-options',[^]*?if\(launchMode!=='compact'\)memories=\[\];\s*return \{people:registry\.people/);
});

test('IPC: rename, forget and memory counts are Settings-only', () => {
    for (const [method, channel] of [['renamePerson', 'person-rename'], ['forgetPerson', 'person-forget'], ['memoryPersonCounts', 'memory-person-counts']]) {
        assert.match(preload, new RegExp(`${method}:[^\\n]*ipcRenderer\\.invoke\\('${channel}'`));
        const at = main.indexOf(`handle('${channel}'`);
        assert.ok(at > 0, channel);
        // The handler's own closing `,true);` (settingsOnly) comes before the next handler.
        const body = main.slice(at, main.indexOf(',true);', at));
        assert.ok(!body.slice(1).includes('handle('), `${channel} is Settings-only`);
    }
    assert.match(main, /handle\('person-rename',\(id,name\)=>identityChange\(\(\)=>personEdits\.renamePerson\(personStores\(\),id,name\)\),true\);/, 'serialised with other identity changes (behaviour: person-edits.test.js)');
    assert.match(main, /handle\('person-forget',id=>identityChange\(\(\)=>personEdits\.forgetPerson\(personStores\(\),id\)\),true\);/);
    assert.match(main, /const personStores=\(\)=>\(\{faces:faces\.store,voices:speakerRecognition\.store,people,unlink:unlinkPeople,/);
    // The memory link is the explicit one in the person links, never a name guess.
    assert.match(main, /memoryOverview\.personCounts\(\(await people\.read\(\)\)\.people\.filter\(p=>p\.memory\)\.map\(p=>\(\{personId:p\.id,memory:p\.memory\}\)\)\)/);
    // Matching a face to someone keeps their memory link even while memory is offline.
    assert.match(main, /if\(choice\.memoryId!==null&&existing\?\.memory\?\.id===choice\.memoryId\)memory=existing\.memory;/);
});

test('"open faces" and "open voices" open People', () => {
    assert.equal(addressedIntent('Nodie, open faces'), 'settings-faces');
    assert.equal(addressedIntent('Nodie, open the people settings'), 'settings-voices');
    const start = main.indexOf('const SETTINGS_SECTIONS'), end = main.indexOf('if (settingsWindow && !settingsWindow.isDestroyed())', start);
    const showSettings = new Function(`${main.slice(start, end)} return section; }; return showSettings;`)();
    assert.equal(showSettings('faces'), 'people');
    assert.equal(showSettings('voices'), 'people');
    assert.equal(showSettings('people'), 'people');
    assert.equal(showSettings(null), null);
    assert.throws(() => showSettings('updates'), /Unknown settings section/);
    assert.throws(() => showSettings('__proto__'), /Unknown settings section/);
});
