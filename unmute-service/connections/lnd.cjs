/**
 * Lightning node (LND): read-only channel, balance and payment totals over REST, trusting only the
 * node's own certificate. Settings keeps only the REST address and the *paths* of the macaroon and
 * tls.cert: both files are read when a call is made, so neither is ever stored in Nodie's settings.
 * Local voice offers the lightning_summary tool (lib/lightning.js), which answers with amounts only
 * on the desktop window or to a recognised person allowed to hear money (Settings → People).
 */
const { defineConnection, httpAddress, fail } = require('./helpers.cjs');
const nodes = () => require('../../lib/node-connections');
const DEFAULT_URL = 'https://127.0.0.1:8080';
const LIGHTNING_ENTRY = () => ({ command: 'node', args: ['/app/nodie/lightning-readonly.cjs'], env: {} });

/**
 * A connection saved by an earlier build (pasted macaroon and certificate). A read-only macaroon works as
 * before. One that can do more is kept out of every call (lib/node-connections.js lndClient refuses it),
 * and Settings shows the row as needing fixing (copy.details) instead of quietly dropping it.
 */
function legacy(input) {
    const macaroon = String(input.macaroon || '').trim(), certificate = String(input.certificate || '').trim();
    try { nodes().macaroonBytes(macaroon); } catch { fail('bad-macaroon'); }
    if (!/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$/.test(certificate) || certificate.length > 8192) fail('bad-certificate');
    const url = String(input.url || '').trim() || DEFAULT_URL;
    return { url: httpAddress(url, ['https:']), macaroon: nodes().macaroonBytes(macaroon).toString('hex'), certificate, legacy: true };
}

module.exports = defineConnection({
    id: 'lnd', order: 100, name: 'Lightning node', description: 'Lets Nodie tell you about your Lightning node: channels, balances and payment totals. Read only: it can never pay or create invoices.', doc: 'docs/LIGHTNING.adoc',
    fields: [
        { key: 'url', kind: 'address', label: 'REST address', placeholder: DEFAULT_URL, help: `Leave blank for ${DEFAULT_URL}.` },
        { key: 'macaroonPath', kind: 'text', label: 'Macaroon file', placeholder: '~/.lnd/nodie-readonly.macaroon', help: 'The full path of a read-only macaroon (see the guide to bake one). Nodie reads it when she needs it and never copies it.', maxLength: 512, required: true },
        { key: 'certificatePath', kind: 'text', label: 'TLS certificate file', placeholder: '~/.lnd/tls.cert', help: "The full path of the node's tls.cert.", maxLength: 512, required: true }
    ],
    status: { probe: 'node', timeoutState: 'unreachable', file: 'nodeStatusFile', freshMs: 5 * 60 * 1000, checked: data => data?.lightning?.state === 'checked' },
    copy: {
        // A macaroon saved by an earlier build that can do more than read: Nodie won't use it.
        details: { 'not-read-only': 'The saved macaroon can do more than read, so Nodie will not use it. Save the path of a read-only macaroon (see the guide).' },
        feed: true, notSetUp: "Nodie hasn't seen a node on this computer.",
        results: {
            'not-read-only': 'Not saved: that macaroon can do more than read. Bake a read-only one (see the guide).',
            'bad-macaroon': "That file doesn't look like a macaroon.",
            'macaroon-file': "Nodie can't read the macaroon file. Check the full path.",
            'certificate-file': "Nodie can't read the certificate file. Check the full path.",
            tls: "The node's certificate doesn't match. Check the tls.cert path."
        }
    },
    // Unmute: the bridge holds no credentials; it asks Nodie over the shared socket (lightning-tool.cjs).
    // The setup scripts add it when NODIE_LIGHTNING_DIR is set (the compose overlay mounts that folder);
    // Settings adds it when the node is saved.
    bridge: {
        server: 'lightning', entry: 'lightning-readonly.cjs', compose: 'compose.lightning.yml',
        tools: () => ['lightning_summary'],
        prepare: getConfig => getConfig('NODIE_LIGHTNING_DIR') ? LIGHTNING_ENTRY() : null,
        serverEntry: () => LIGHTNING_ENTRY()
    },
    local: {
        option: 'lightning',
        create: ctx => require('../../lib/lightning').createLightningSkill(ctx),
        topic: (text, history) => require('../../lib/lightning').requiresLightning(text, history)
    },
    settings: {
        testBeforeSave: true,
        // Earlier builds saved the macaroon (hex, in the keyring) and tls.cert themselves. Such a connection
        // keeps working until file paths are saved, which replace it. Never shown, never saved again.
        legacySecrets: [{ key: 'macaroon', kind: 'secret' }, { key: 'certificate', kind: 'certificate' }],
        normalise(input) {
            const macaroonPath = String(input.macaroonPath || '').trim(), certificatePath = String(input.certificatePath || '').trim();
            if (!macaroonPath && !certificatePath && (input.macaroon || input.certificate)) return legacy(input);
            if (!nodes().credentialPath(macaroonPath)) fail('macaroon-file');
            if (!nodes().credentialPath(certificatePath)) fail('certificate-file');
            const url = String(input.url || '').trim() || DEFAULT_URL;
            return { url: httpAddress(url, ['https:']), macaroonPath, certificatePath };
        },
        // One getinfo with the files as they are now (also the status check). Its reply is discarded:
        // nothing from it, such as the node's alias, is logged or shown.
        async test(config, { request, checked } = {}) {
            try { await nodes().lndClient(config, { ...(request ? { request } : {}), ...(checked ? { checked } : {}) }).get('/v1/getinfo'); }
            catch (error) { fail(error.code || 'unreachable'); }
        }
    }
});
