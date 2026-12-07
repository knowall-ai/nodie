/** Sofa Launcher on the TV. */
const { defineConnection } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'sofa', order: 70, name: 'Sofa Launcher', description: 'Lets Nodie change what is on the TV, and answer the remote’s microphone button.', doc: 'docs/SOFA-SCREEN.adoc',
    status: { probe: 'sofa' },
    copy: {
        connected: 'Nodie can change what is on the TV and hears its microphone button.',
        labels: { 'no-socket': 'Not found' },
        details: { 'no-socket': "Sofa Launcher isn't running on this computer.", 'voice-off': "Sofa Launcher is here, but the service for its microphone button isn't running. Restart Nodie." }
    }
});
