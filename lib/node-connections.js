/**
 * Read-only clients for a Bitcoin Core node (JSON-RPC) and an LND node (REST), used when the owner
 * adds them in Settings → Connections. Both are strictly read-only:
 *
 *   Bitcoin Core: only READ_METHODS can be called, and saving requires an RPC user that bitcoind
 *   itself restricts with rpcwhitelist (checkRestricted proves it by calling a method that does not
 *   exist: bitcoind checks the whitelist first, so a restricted user gets HTTP 403, an unrestricted
 *   one "method not found". Nothing runs either way).
 *
 *   LND: only a macaroon whose every permission is "read" is accepted (macaroonPermissions decodes
 *   the macaroon's own identifier; the file name is never trusted), and only READ_PATHS are fetched,
 *   over TLS pinned to the node's own certificate.
 *
 * Errors carry fixed codes only, never addresses, credentials or the node's reply text.
 */
const kit = require('../unmute-service/kit/index.cjs');
// Unit-test fakes reach the transport only through kit.transportFor ({} outside tests).
const seams = require('../unmute-service/kit/safe-fetch.cjs').transportFor;

class NodeConnectionError extends Error { constructor(code) { super(code); this.code = code; } }
const TIMEOUT_MS = 5000, MAX_BODY = 2 * 1024 * 1024;

/* ---------- Bitcoin Core ---------- */

/** The only RPC methods Nodie calls. None of them changes the node or touches a wallet. */
const READ_METHODS = Object.freeze(['getblockchaininfo', 'getnetworkinfo', 'getmempoolinfo', 'estimatesmartfee', 'getblockcount', 'uptime']);
/** The bitcoin.conf lines for a read-only RPC user (also in docs/CONNECTIONS.adoc). */
const RPC_WHITELIST_LINES = Object.freeze([
    'rpcauth=nodie:<salt>$<hash>   # from share/rpcauth/rpcauth.py nodie',
    `rpcwhitelist=nodie:${READ_METHODS.join(',')}`,
    'rpcwhitelistdefault=0'
]);

/** The body as text, read as a stream and cut off at MAX_BODY (a wrong address must not fill memory). */
async function readCapped(response, limit = MAX_BODY) {
    const reader = response.body?.getReader?.();
    if (!reader) { const text = await response.text(); if (text.length > limit) throw new NodeConnectionError('bad-reply'); return text; }
    const decoder = new TextDecoder(); let text = '', size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) return text + decoder.decode();
        size += value.byteLength;
        if (size > limit) { reader.cancel().catch(() => {}); throw new NodeConnectionError('bad-reply'); }
        text += decoder.decode(value, { stream: true });
    }
}
/** A method name bitcoind does not have: only used to see whether the whitelist stops it first. */
const WHITELIST_PROBE = 'nodie_whitelist_check';

/**
 * fetchImpl: a fetch-like function (tests, or pinnedFetch from a Settings check). By default the
 * kit's: local network only unless allowRemote, pinned to the checked address, capped, no redirects.
 */
function bitcoinClient({ url, username, password }, { fetchImpl, timeoutMs = TIMEOUT_MS, allowRemote = false } = {}) {
    fetchImpl ||= kit.fetchLike({ allowRemote, timeoutMs, maxBytes: MAX_BODY });
    const auth = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');
    async function post(method, params) {
        let response;
        try {
            response = await fetchImpl(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '1.0', id: 'nodie', method, params }) });
        } catch (error) { throw new NodeConnectionError(error?.name === 'TimeoutError' ? 'timeout' : ['remote-host', 'insecure-remote'].includes(error?.code) ? error.code : error?.code === 'too-large' ? 'bad-reply' : 'unreachable'); }
        if (response.status === 401) throw new NodeConnectionError('refused-credentials');
        if (response.status === 403) throw new NodeConnectionError('forbidden');
        let body;
        try { body = JSON.parse(await readCapped(response)); } catch (error) { throw error instanceof NodeConnectionError ? error : new NodeConnectionError('bad-reply'); }
        if (!body || typeof body !== 'object') throw new NodeConnectionError('bad-reply');
        return body;
    }
    return {
        /** One allowed read. Anything else is refused here, before it reaches the node. */
        async call(method, params = []) {
            if (!READ_METHODS.includes(method)) throw new NodeConnectionError('not-allowed');
            const body = await post(method, params);
            if (body.error) throw new NodeConnectionError('rpc-error');
            return body.result;
        },
        /**
         * Proves bitcoind restricts this user: a call to a method that does not exist must be refused
         * by the whitelist (HTTP 403) before bitcoind looks the method up. An unrestricted user gets
         * "method not found" instead. Nothing is run either way. Only Test and Save use this.
         */
        async checkRestricted() {
            try { await post(WHITELIST_PROBE, []); }
            catch (error) { if (error.code === 'forbidden') return true; throw error; }
            return false;
        }
    };
}

/* ---------- LND ---------- */

/**
 * The only REST paths Nodie fetches, and the only query parameters each may carry (values are whole
 * numbers or true/false). Every one is a GET that reads; none can pay, open, close or sign anything.
 */
const READ_PATHS = Object.freeze(['/v1/getinfo', '/v1/channels', '/v1/channels/pending', '/v1/balance/channels', '/v1/balance/blockchain', '/v1/payments', '/v1/invoices']);
const READ_QUERY = Object.freeze({
    '/v1/payments': Object.freeze(['include_incomplete', 'index_offset', 'max_payments', 'reversed', 'creation_date_start', 'creation_date_end']),
    '/v1/invoices': Object.freeze(['index_offset', 'num_max_invoices', 'reversed', 'pending_only', 'creation_date_start', 'creation_date_end'])
});
const QUERY_VALUE = /^(0|[1-9][0-9]{0,19}|true|false)$/;
/** The query string for an allowed path, or a refusal: unknown keys and free-form values never reach the node. */
function readQuery(path, query) {
    const entries = Object.entries(query || {});
    if (!entries.length) return '';
    const allowed = READ_QUERY[path] || [];
    if (entries.some(([key, value]) => !allowed.includes(key) || !QUERY_VALUE.test(String(value)))) throw new NodeConnectionError('not-allowed');
    return '?' + new URLSearchParams(entries.map(([key, value]) => [key, String(value)])).toString();
}

function varintReader(buffer) {
    let at = 0;
    return {
        get at() { return at; }, set at(value) { at = value; }, done: () => at >= buffer.length,
        varint() {
            let result = 0, shift = 0, byte;
            do {
                if (at >= buffer.length || shift > 35) throw new NodeConnectionError('bad-macaroon');
                byte = buffer[at++]; result += (byte & 0x7f) * 2 ** shift; shift += 7;
            } while (byte & 0x80);
            return result;
        },
        bytes(length) {
            if (at + length > buffer.length) throw new NodeConnectionError('bad-macaroon');
            const out = buffer.subarray(at, at + length); at += length; return out;
        }
    };
}
/** Minimal protobuf reader: { field: [values] } for varint and length-delimited fields. */
function protoFields(buffer) {
    const r = varintReader(buffer), fields = {};
    while (!r.done()) {
        const key = r.varint(), field = Math.floor(key / 8), wire = key & 7;
        let value;
        if (wire === 0) value = r.varint();
        else if (wire === 2) value = r.bytes(r.varint());
        else throw new NodeConnectionError('bad-macaroon');
        (fields[field] ||= []).push(value);
    }
    return fields;
}
/** Accepts hex or base64 (with or without padding). */
function macaroonBytes(text) {
    const value = String(text || '').trim();
    if (/^[0-9a-f]+$/i.test(value) && value.length % 2 === 0) return Buffer.from(value, 'hex');
    if (/^[A-Za-z0-9+/_-]+=*$/.test(value)) return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    throw new NodeConnectionError('bad-macaroon');
}
/**
 * The permissions written into an LND macaroon: [{ entity, actions }]. Reads the binary v2
 * macaroon's identifier, which LND encodes as version byte 3 followed by a MacaroonId protobuf
 * (nonce = 1, storageId = 2, ops = 3 { entity = 1, actions = 2 }).
 */
function macaroonPermissions(text) {
    const bytes = macaroonBytes(text);
    if (bytes.length < 8 || bytes.length > 8192 || bytes[0] !== 2) throw new NodeConnectionError('bad-macaroon');
    const r = varintReader(bytes.subarray(1));
    let identifier = null;
    for (;;) {
        const type = r.varint();
        if (type === 0) break;
        const data = r.bytes(r.varint());
        if (type === 2) identifier = data;
    }
    if (!identifier || identifier[0] !== 3) throw new NodeConnectionError('bad-macaroon');
    const ops = (protoFields(identifier.subarray(1))[3] || []).map(op => {
        const fields = protoFields(op);
        return { entity: Buffer.from(fields[1]?.[0] || []).toString('utf8'), actions: (fields[2] || []).map(a => Buffer.from(a).toString('utf8')) };
    });
    if (!ops.length) throw new NodeConnectionError('bad-macaroon');
    return ops;
}
/** True only when every permission is "read" (the readonly.macaroon). Admin and invoice macaroons can write. */
const readOnlyMacaroon = text => macaroonPermissions(text).every(op => op.actions.length > 0 && op.actions.every(action => action === 'read'));

/* ---------- Credential files (read when a call is made, never kept in settings) ---------- */

const fs = require('node:fs');
const os = require('node:os');
const nodePath = require('node:path');
const MAX_FILE = 8192;
/** An absolute path ("~/" is the home folder). Anything else is refused. */
function credentialPath(value) {
    const text = String(value ?? '').trim();
    if (!text || text.length > 512 || /[\0\r\n]/.test(text)) return null;
    const expanded = text === '~' ? os.homedir() : text.startsWith('~/') ? nodePath.join(os.homedir(), text.slice(2)) : text;
    return nodePath.isAbsolute(expanded) ? nodePath.normalize(expanded) : null;
}
function readSmallFile(file, missing, fsImpl) {
    let stat;
    try { stat = fsImpl.statSync(file); } catch { throw new NodeConnectionError(missing); }
    if (!stat.isFile() || stat.size > MAX_FILE || stat.size === 0) throw new NodeConnectionError(missing);
    try { return fsImpl.readFileSync(file); } catch { throw new NodeConnectionError(missing); }
}
/**
 * The macaroon (as hex) and the TLS certificate from the files the owner named in Settings. Read
 * fresh for each client, so a re-baked or revoked macaroon applies at once and neither is ever
 * stored by Nodie. LND writes the macaroon as binary; a file holding it as hex text works too.
 * Errors are fixed codes only: macaroon-file, certificate-file, bad-macaroon, bad-certificate.
 */
function readCredentialFiles({ macaroonPath, certificatePath }, { fsImpl = fs } = {}) {
    const macFile = credentialPath(macaroonPath), certFile = credentialPath(certificatePath);
    if (!macFile) throw new NodeConnectionError('macaroon-file');
    if (!certFile) throw new NodeConnectionError('certificate-file');
    const macBytes = readSmallFile(macFile, 'macaroon-file', fsImpl);
    const asText = macBytes.toString('latin1').trim();
    const macaroon = /^[0-9a-f]+$/i.test(asText) && asText.length % 2 === 0 ? asText.toLowerCase() : macBytes.toString('hex');
    const certificate = readSmallFile(certFile, 'certificate-file', fsImpl).toString('utf8').trim();
    if (!/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$/.test(certificate)) throw new NodeConnectionError('bad-certificate');
    return { macaroon, certificate };
}

/**
 * LND REST over TLS trusted only through the node's own certificate (kit safeFetch `tls.ca`).
 * checked: the genuine result of a Settings check (kit checkedEndpoint) for this address; without
 * it the kit runs the local-network check itself (allowRemote: the owner's opt-in) and pins to
 * what it checked. request: a unit-test seam (a fake http.request).
 */
function lndClient(config, { request, timeoutMs = TIMEOUT_MS, checked, allowRemote = false, signal, fsImpl } = {}) {
    // Pasted values (older saved connections, tests) are checked now; files are read on the first call.
    const fromFiles = config?.macaroonPath !== undefined || config?.certificatePath !== undefined;
    const pasted = fromFiles ? null : credentials({ macaroon: config?.macaroon, certificate: config?.certificate });
    let loaded = pasted;
    const base = new URL(config.url);
    /**
     * The one request this client can make: a GET to an allowed path. There is no method, body or
     * header parameter, so nothing that changes the node can be expressed through it.
     */
    async function get(path, query) {
        if (!READ_PATHS.includes(path)) throw new NodeConnectionError('not-allowed');
        const search = readQuery(path, query);
        loaded ||= credentials(readCredentialFiles(config, fsImpl ? { fsImpl } : {}));
        let res;
        try {
            res = await kit.safeFetch(new URL(path + search, base), { method: 'GET', headers: { 'Grpc-Metadata-macaroon': loaded.hex, Accept: 'application/json' }, tls: { ca: loaded.certificate }, timeoutMs, maxBytes: MAX_BODY, acceptStatus: 'any', allowRemote, ...(signal ? { signal } : {}), ...(checked ? { checked } : {}), ...seams({ requestImpl: request }) });
        } catch (error) {
            const code = error?.code;
            throw new NodeConnectionError(code === 'tls' ? 'tls' : code === 'timeout' ? 'timeout' : code === 'aborted' ? 'aborted' : code === 'too-large' ? 'bad-reply' : code === 'insecure-remote' ? code : ['remote-host', 'bad-check'].includes(code) ? 'remote-host' : 'unreachable');
        }
        if (res.status === 401 || res.status === 403) throw new NodeConnectionError('refused-credentials');
        if (res.status !== 200) throw new NodeConnectionError('bad-reply');
        try { return res.json(); } catch { throw new NodeConnectionError('bad-reply'); }
    }
    return Object.freeze({ get });
}
/** A read-only macaroon as hex, with its certificate; anything that can write is refused. */
/**
 * The node status client for the Lightning row: the saved node, or null (then node-snapshot.js asks the
 * lnd container). A saved node that can't be used (a macaroon that can do more than read, a key that
 * won't unlock) is never swapped for the container quietly: its calls fail, so the status says unavailable
 * while Settings says what needs fixing.
 */
function savedLndClient({ saved, config, allowRemote = false, build = lndClient }) {
    if (!saved()) return null;
    let failure = new NodeConnectionError('invalid');
    try { const c = config(); if (c) return build(c, { allowRemote }); } catch (error) { failure = error instanceof NodeConnectionError ? error : failure; }
    return Object.freeze({ get: async () => { throw failure; } });
}
function credentials({ macaroon, certificate }) {
    if (!readOnlyMacaroon(macaroon)) throw new NodeConnectionError('not-read-only');
    return { hex: macaroonBytes(macaroon).toString('hex'), certificate };
}

module.exports = { savedLndClient, NodeConnectionError, WHITELIST_PROBE, readCapped, READ_METHODS, READ_PATHS, READ_QUERY, readCredentialFiles, credentialPath, RPC_WHITELIST_LINES, bitcoinClient, lndClient, macaroonPermissions, readOnlyMacaroon, macaroonBytes };
