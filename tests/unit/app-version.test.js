const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('the TV shows a subtle version number that matches package.json', () => {
    const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    assert.match(version, /^[0-9][0-9A-Za-z.+-]{0,30}$/, 'the renderer only shows versions of this shape');
    assert.match(fs.readFileSync('main.js', 'utf8'), /handle\('app-version', \(\) => app\.getVersion\(\)\)/);
    assert.match(fs.readFileSync('preload.js', 'utf8'), /appVersion: \(\) => ipcRenderer\.invoke\('app-version'\)/);
    assert.match(fs.readFileSync('index.html', 'utf8'), /<div id="app-version" aria-hidden="true" hidden><\/div>/);
    const css = fs.readFileSync('renderer.css', 'utf8');
    assert.match(css, /#app-version \{ display: none; \}/, 'hidden in the compact window');
    assert.match(css, /body\.fullscreen #app-version:not\(\[hidden\]\) \{[^}]*bottom:[^}]*right:|body\.fullscreen #app-version:not\(\[hidden\]\) \{[^}]*right:[^}]*bottom:/, 'bottom right on the TV layout');
});
