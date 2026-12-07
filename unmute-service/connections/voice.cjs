/** The voice service (Unmute), or local voice on this computer. */
const { defineConnection } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'voice', name: 'Voice service', description: 'Hears you, thinks of a reply and speaks it.', doc: 'docs/UNMUTE.adoc',
    fields: [{ key: 'address', kind: 'address' }],
    status: { probe: 'voice', timeoutState: 'unreachable' }
});
