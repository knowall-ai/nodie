/** LND: read-only channel and balance status over REST, trusting only the node's own certificate. */
const { defineConnection, httpAddress, fail } = require('./helpers.cjs');
const nodes = () => require('../../lib/node-connections');

module.exports = defineConnection({
    id: 'lnd', order: 100, name: 'Lightning (LND)', description: 'Lets Nodie tell you about your Lightning channels and balances. Read only: it can never pay or create invoices.', doc: 'docs/CONNECTIONS.adoc',
    fields: [
        { key: 'url', kind: 'address', label: 'REST address', placeholder: 'https://lnd.local:8080', required: true },
        { key: 'macaroon', kind: 'secret', label: 'Read-only macaroon', help: 'readonly.macaroon as hex: xxd -ps -u -c 10000 readonly.macaroon. Admin and invoice macaroons are refused.', required: true },
        { key: 'certificate', kind: 'certificate', label: 'TLS certificate', help: "The node's tls.cert (it starts with -----BEGIN CERTIFICATE-----).", required: true }
    ],
    status: { probe: 'node', timeoutState: 'unreachable', file: 'nodeStatusFile', freshMs: 5 * 60 * 1000, checked: data => data?.lightning?.state === 'checked' },
    copy: {
        feed: true, notSetUp: "Nodie hasn't seen a node on this computer.",
        results: {
            'not-read-only': 'Not saved: that macaroon can do more than read. Use readonly.macaroon.',
            'bad-macaroon': "That doesn't look like a macaroon. Paste readonly.macaroon as hex.",
            tls: "The node's certificate doesn't match. Paste its tls.cert again."
        }
    },
    settings: {
        testBeforeSave: true,
        normalise(input) {
            const macaroon = String(input.macaroon || '').trim(), certificate = String(input.certificate || '').trim();
            let readOnly;
            try { readOnly = nodes().readOnlyMacaroon(macaroon); } catch { fail('bad-macaroon'); }
            if (!readOnly) fail('not-read-only');
            if (!/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$/.test(certificate) || certificate.length > 8192) fail('bad-certificate');
            return { url: httpAddress(input.url, ['https:']), macaroon: nodes().macaroonBytes(macaroon).toString('hex'), certificate };
        },
        async test(config, { request, checked } = {}) {
            try { await nodes().lndClient(config, { ...(request ? { request } : {}), ...(checked ? { checked } : {}) }).get('/v1/getinfo'); }
            catch (error) { fail(error.code || 'unreachable'); }
        }
    }
});
