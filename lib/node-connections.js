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
const https = require('node:https');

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

function bitcoinClient({ url, username, password }, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
    const auth = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');
    async function post(method, params) {
        let response;
        try {
            response = await fetchImpl(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '1.0', id: 'nodie', method, params }) });
        } catch (error) { throw new NodeConnectionError(error?.name === 'TimeoutError' ? 'timeout' : 'unreachable'); }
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

const READ_PATHS = Object.freeze(['/v1/getinfo', '/v1/channels', '/v1/balance/channels']);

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

function lndClient({ url, macaroon, certificate }, { request = https.request, timeoutMs = TIMEOUT_MS, lookup = null } = {}) {
    if (!readOnlyMacaroon(macaroon)) throw new NodeConnectionError('not-read-only');
    const hex = macaroonBytes(macaroon).toString('hex');
    const base = new URL(url);
    return {
        get(path) {
            if (!READ_PATHS.includes(path)) return Promise.reject(new NodeConnectionError('not-allowed'));
            return new Promise((resolve, reject) => {
                const target = new URL(path, base);
                let finished = false;
                const settle = (fn, value) => { if (finished) return; finished = true; clearTimeout(deadline); fn(value); };
                // `lookup`: the addresses the private-host check approved (no DNS rebinding in between).
                const req = request(target, { method: 'GET', ca: certificate, headers: { 'Grpc-Metadata-macaroon': hex, Accept: 'application/json' }, timeout: timeoutMs, ...(lookup ? { lookup } : {}) }, res => {
                    let size = 0; const chunks = [];
                    res.on('data', chunk => { size += chunk.length; if (size > MAX_BODY) { req.destroy(); settle(reject, new NodeConnectionError('bad-reply')); } else chunks.push(chunk); });
                    res.on('end', () => {
                        if (res.statusCode === 401 || res.statusCode === 403) return settle(reject, new NodeConnectionError('refused-credentials'));
                        if (res.statusCode !== 200) return settle(reject, new NodeConnectionError('bad-reply'));
                        try { settle(resolve, JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { settle(reject, new NodeConnectionError('bad-reply')); }
                    });
                });
                // One deadline for the whole request: `timeout` alone only notices a silent socket.
                const deadline = setTimeout(() => { req.destroy(); settle(reject, new NodeConnectionError('timeout')); }, timeoutMs);
                req.on('timeout', () => { req.destroy(); settle(reject, new NodeConnectionError('timeout')); });
                req.on('error', error => settle(reject, new NodeConnectionError(/CERT|SELF_SIGNED|altname|certificate/i.test(String(error?.code || error?.message)) ? 'tls' : 'unreachable')));
                req.end();
            });
        }
    };
}

module.exports = { NodeConnectionError, WHITELIST_PROBE, readCapped, READ_METHODS, READ_PATHS, RPC_WHITELIST_LINES, bitcoinClient, lndClient, macaroonPermissions, readOnlyMacaroon, macaroonBytes };
