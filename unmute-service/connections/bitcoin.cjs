/** Bitcoin Core: read-only node status over RPC, with a user bitcoind restricts (rpcwhitelist). */
const { defineConnection, httpAddress, fail, ConnectionError } = require('./helpers.cjs');
const nodes = () => require('../../lib/node-connections');

module.exports = defineConnection({
    id: 'bitcoin', order: 90, name: 'Bitcoin Core', description: 'Lets Nodie tell you how your Bitcoin node is doing. Read only: it can never send or spend.', doc: 'docs/CONNECTIONS.adoc',
    fields: [
        { key: 'url', kind: 'address', label: 'RPC address', placeholder: 'http://bitcoin.local:8332', required: true },
        { key: 'username', kind: 'text', label: 'RPC user', help: 'A read-only user, limited with rpcwhitelist in bitcoin.conf.', required: true },
        { key: 'password', kind: 'secret', label: 'RPC password', required: true }
    ],
    // Saved: one read-only call now. Otherwise the status feed written on this computer.
    status: { probe: 'node', timeoutState: 'unreachable', file: 'nodeStatusFile', freshMs: 5 * 60 * 1000, checked: data => data?.bitcoin?.state === 'checked' },
    copy: {
        feed: true, notSetUp: "Nodie hasn't seen a node on this computer.",
        results: {
            'not-restricted': 'Not saved: this RPC user can do more than read. Limit it with rpcwhitelist in bitcoin.conf (see the guide), restart the node and try again.',
            'not-whitelisted': "The node refused a reading call. Add Nodie's calls to the rpcwhitelist line (see the guide).",
            'rpc-error': 'The node answered with an error. Check that it has finished starting.'
        }
    },
    settings: {
        // Saving runs the test, which must prove bitcoind restricts this user.
        testBeforeSave: true,
        normalise(input) {
            const username = String(input.username || '').trim(), password = String(input.password || '');
            if (!/^[A-Za-z0-9._-]{1,64}$/.test(username) || !password || password.length > 1024 || /[\r\n]/.test(password)) fail('invalid');
            return { url: httpAddress(input.url), username, password };
        },
        // status: a status refresh only reads; the rpcwhitelist check runs on Test and Save.
        async test(config, { fetchImpl, status = false } = {}) {
            const client = nodes().bitcoinClient(config, fetchImpl ? { fetchImpl } : {});
            try {
                await client.call('getblockchaininfo');
                if (!status && !await client.checkRestricted()) fail('not-restricted');
            } catch (error) { if (error instanceof ConnectionError) throw error; fail(error.code === 'forbidden' ? 'not-whitelisted' : error.code || 'unreachable'); }
        }
    }
});
