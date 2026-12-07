/** Sofa Launcher on the TV. */
const { defineConnection } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'sofa', name: 'Sofa Launcher', description: 'Lets Nodie change what is on the TV, and answer the remote’s microphone button.', doc: 'docs/SOFA-SCREEN.adoc',
    status: { probe: 'sofa' }
});
