const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// A tiny DOM: just enough for DebugStream to build its rows with createElement/textContent.
function setup(options) {
    const el = tag => ({
        tag, className: '', dataset: {}, hidden: false, children: [], text: '', listeners: {},
        get textContent() { return this.text + this.children.map(child => child.textContent).join(''); },
        set textContent(value) { this.text = String(value); this.children = []; },
        append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } },
        remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); },
        replaceChildren() { this.children = []; },
        addEventListener(name, handler) { this.listeners[name] = handler; },
        setAttribute(name, value) { (this.attrs ||= {})[name] = value; },
        matches(selector) { return selector === ':focus' && this.focused === true; },
        find(name) { return this.className === name ? this : this.children.map(child => child.find(name)).find(Boolean); }
    });
    const ids = { 'debug-stream': el('aside'), 'debug-lines': el('ol'), 'debug-count': el('span'), 'control-debug': el('button'), 'debug-clear': el('button') };
    ids['debug-stream'].hidden = true;
    Object.assign(ids['debug-stream'], { scrollTop: 0, scrollHeight: 900, clientHeight: 300 });
    let now = new Date(2026, 11, 7, 9, 5, 3).getTime(), feed;
    const context = {
        document: { getElementById: id => ids[id], createElement: el },
        window: { nodie: { onDebugEvent: callback => { feed = callback; } }, addEventListener() {} },
        Date: class extends Date { static now() { return now; } }, JSON, String, Set, module: { exports: {} }
    };
    vm.runInNewContext(fs.readFileSync('modules/debug-stream.js', 'utf8'), context);
    const { DebugStream } = context.module.exports;
    const stream = new DebugStream(options);
    const row = index => { const li = ids['debug-lines'].children.at(index); return { li, source: li.find('debug-source').textContent, time: li.find('debug-time').textContent, tag: li.find('debug-level'), text: li.find('debug-text').textContent, json: li.find('debug-json')?.textContent }; };
    return { DebugStream, stream, ids, row, feed: event => feed(event), tick: ms => { now += ms; }, on: () => ids['control-debug'].listeners.click() };
}

test('nothing is recorded until Debug is switched on; the button and panel carry the state', () => {
    const { stream, ids, on } = setup();
    stream.add('Heard', 'hello');
    assert.equal(ids['debug-lines'].children.length, 0);
    on();
    assert.equal(ids['debug-stream'].hidden, false);
    assert.deepEqual(ids['control-debug'].attrs, { 'aria-pressed': 'true', 'aria-label': 'Debug on' });
    stream.add('Heard', 'hello');
    assert.equal(ids['debug-lines'].children.length, 1);
    assert.equal(ids['debug-count'].textContent, '1 event');
});

test('a row is source chip, fixed-width 24-hour time, then the text on its own line', () => {
    const { stream, row, on } = setup(); on();
    stream.add('Camera', 'Fresh image supplied to conversation model');
    const { li, source, time, tag, text } = row(0);
    assert.equal(source, 'Camera'); assert.equal(time, '09:05:03'); assert.equal(text, 'Fresh image supplied to conversation model');
    assert.equal(tag.hidden, true); assert.equal(li.dataset.level, undefined); assert.equal(li.dataset.kind, undefined);
});

test('streamed speech is appended to its row; a different source or a pause starts a new one', () => {
    const { stream, row, ids, tick, on } = setup(); on();
    stream.event({ type: 'conversation.item.input_audio_transcription.delta', delta: 'what is' });
    stream.event({ type: 'conversation.item.input_audio_transcription.delta', delta: 'the weather' });
    assert.equal(ids['debug-lines'].children.length, 1);
    assert.equal(row(0).text, 'what is the weather'); assert.equal(row(0).li.dataset.kind, 'heard');
    stream.event({ type: 'response.text.delta', delta: 'Wet.' });
    assert.equal(row(1).source, 'Said'); assert.equal(row(1).li.dataset.kind, 'said');
    tick(4000); stream.event({ type: 'response.text.delta', delta: 'Later.' });
    assert.equal(ids['debug-lines'].children.length, 3); assert.equal(ids['debug-count'].textContent, '3 events');
});

test('problems are tagged in words: from an explicit level, or read from the source and text', () => {
    const { DebugStream, stream, row, feed, on } = setup(); on();
    stream.add('Lip sync', 'Connection failed: ECONNREFUSED');
    assert.equal(row(0).li.dataset.level, 'error'); assert.equal(row(0).tag.hidden, false); assert.equal(row(0).tag.textContent, 'Error');
    stream.add('Error', 'socket closed');
    assert.equal(row(1).li.dataset.level, 'error'); assert.equal(row(1).tag.hidden, true, 'the chip already says Error');
    feed({ source: 'TTS', text: 'first audio took 1,840 ms', level: 'warn' });
    assert.equal(row(2).li.dataset.level, 'warn'); assert.equal(row(2).tag.textContent, 'Warning');
    assert.equal(DebugStream.level('Heard', 'it failed with an error'), '', 'spoken words are not a problem report');
    assert.equal(DebugStream.level('Journal', 'calendar: Dentist — reminder (uncertain)'), '');
    assert.equal(DebugStream.level('Net', 'reconnecting in 2 s'), 'warn');
});

test('a JSON payload is set apart from the words and re-spaced so it wraps between values', () => {
    const { DebugStream, stream, row, on } = setup(); on();
    stream.add('Tool', 'get_weather {"location":"Dublin, IE","hourly":[{"t":"13:00"}],"ok":true}');
    assert.equal(row(0).li.find('debug-text').text, 'get_weather');
    assert.equal(row(0).json, '{"location": "Dublin, IE", "hourly": [{"t": "13:00"}], "ok": true}');
    assert.deepEqual([...DebugStream.split('speaker [Ben] said {not json')], ['speaker [Ben] said {not json', '']);
    assert.deepEqual([...DebugStream.split('plain words')], ['plain words', '']);
});

test('the log follows the newest row unless it has focus; Clear empties it; old rows are dropped', () => {
    const { stream, ids, on } = setup({ limit: 3 }); on();
    const panel = ids['debug-stream'];
    stream.add('A', 'one');
    assert.equal(panel.scrollTop, 900); assert.equal(panel.dataset.above, 'true');
    panel.focused = true; panel.scrollTop = 100; stream.add('A', 'two');
    assert.equal(panel.scrollTop, 100, 'not moved while being read'); assert.equal(panel.dataset.below, 'true');
    for (const text of ['three', 'four']) stream.add('A', text);
    assert.equal(ids['debug-lines'].children.length, 3); assert.equal(ids['debug-count'].textContent, '3 events');
    ids['debug-clear'].listeners.click();
    assert.equal(ids['debug-lines'].children.length, 0); assert.equal(ids['debug-count'].textContent, '0 events');
});

test('the panel markup keeps what remote navigation and the module rely on', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    assert.match(html, /<aside id="debug-stream" aria-label="Live debug stream" tabindex="-1" data-remote-scroll hidden>/);
    assert.match(html, /<button id="debug-clear" type="button" aria-label="Clear debug stream">Clear<\/button>/);
    assert.match(html, /<ol id="debug-lines"><\/ol>/, 'no whitespace inside, so the :empty state shows');
    assert.match(html, /id="debug-count"/);
});
