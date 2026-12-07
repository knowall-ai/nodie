/** Reverie memory. Its bridge (reverie-bridge.cjs) is built by prepare-memory.cjs itself. */
const { defineConnection } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'memory', order: 20, name: 'Memory', description: 'Where Nodie keeps what she remembers about you.', doc: 'docs/MEMORY.adoc',
    // Edited by its own form (lib/memory-settings.js), which keeps the password in the keyring.
    editor: 'memory',
    fields: [{ key: 'uri', kind: 'address' }, { key: 'database', kind: 'text' }, { key: 'username', kind: 'text' }, { key: 'password', kind: 'secret' }],
    status: { probe: 'memory', timeoutState: 'unreachable' }
});
