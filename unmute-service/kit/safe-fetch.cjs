/**
 * The only way an integration touches the network.
 *
 *  - Network policy first (kit/hosts.cjs): local network only unless the owner opted in or the
 *    integration names its internet hosts. The connection is then pinned to exactly the addresses
 *    that passed the check, so a second DNS answer cannot rebind it elsewhere.
 *  - Redirects are refused.
 *  - One deadline covers DNS, connect, headers and body.
 *  - The body is streamed against a byte cap and the connection is cut as soon as it passes it;
 *    nothing is buffered first and checked afterwards.
 *  - Optional TLS trust for self-signed services (custom CA, optionally pinned by fingerprint).
 *  - Errors are KitError with a fixed code, never a URL, body or credential:
 *    bad-url, bad-request, bad-check, remote-host, private-host, insecure-remote, dns-failed,
 *    timeout, aborted, too-large, redirect, http-<status>, tls, network, invalid-response,
 *    unexpected-type.
 *
 * There is no option that skips the policy: `checked` must be a result the kit itself produced
 * (checkHost / checkedEndpoint) for the same host. Test fakes go through kit/testing.cjs, and are
 * honoured only in a process that loaded it (tests): see kit/seams.cjs.
 */
const http = require('node:http');
const https = require('node:https');
const { checkHost, approvalOf } = require('./hosts.cjs');
const { SEAMS, state: seamState, fakesIn } = require('./seams.cjs');

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_BYTES = 1_000_000;
// Error names matching fetch's and #158's interim lib/pinned-fetch.js, for callers that test error.name.
const NAMES = { timeout: 'TimeoutError', aborted: 'AbortError', 'too-large': 'TooLarge', redirect: 'RedirectError' };

class KitError extends Error {
    constructor(code, extra) { super(code); this.code = code; this.name = NAMES[code] || 'KitError'; if (extra) Object.assign(this, extra); }
}

/**
 * One overall time budget for a tool call. Pass it to every request and the intent check;
 * `left()` bounds each of them and nothing starts after it has run out.
 */
function deadline(ms = DEFAULT_TIMEOUT_MS, parent) {
    const at = Date.now() + ms;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new KitError('timeout')), ms);
    timer.unref?.();
    const onParent = () => controller.abort(new KitError('aborted'));
    if (parent?.aborted) onParent(); else parent?.addEventListener?.('abort', onParent, { once: true });
    return {
        at,
        signal: controller.signal,
        left: () => Math.max(0, at - Date.now()),
        expired: () => controller.signal.aborted || Date.now() >= at,
        cancel: () => { clearTimeout(timer); parent?.removeEventListener?.('abort', onParent); }
    };
}

const statusError = status => new KitError(`http-${status}`, { status });
const tlsError = error => /CERT|SELF_SIGNED|altname|certificate|fingerprint|TLS|SSL/i.test(String(error?.code || '') + ' ' + String(error?.message || ''));

function lowerHeaders(headers = {}) {
    const out = {};
    for (const [key, value] of Object.entries(headers)) if (value !== undefined && value !== null) out[key.toLowerCase()] = String(value);
    return out;
}
function response(status, headers, bytes) {
    return {
        status, ok: status >= 200 && status < 300, headers,
        bytes,
        text: () => bytes.toString('utf8'),
        json: () => { try { return JSON.parse(bytes.toString('utf8')); } catch { throw new KitError('invalid-response'); } }
    };
}

/** Real transport: node:http(s) with the pinned lookup, no agent reuse, streamed cap. */
function nodeRequest(url, { method, headers, body, maxBytes, lookup, tls, acceptStatus, requestImpl }, abortSignal) {
    return new Promise((resolve, reject) => {
        const secure = url.protocol === 'https:';
        const request = requestImpl || (secure ? https.request : http.request);
        let settled = false, res;
        const finish = (fn, value) => {
            if (settled) return; settled = true;
            abortSignal.removeEventListener('abort', onAbort);
            if (fn === reject) { req?.destroy?.(); res?.destroy?.(); }
            fn(value);
        };
        const onAbort = () => finish(reject, abortSignal.reason instanceof KitError ? abortSignal.reason : new KitError('aborted'));
        const tlsOptions = secure && tls ? {
            ...(tls.ca ? { ca: tls.ca } : {}),
            ...(tls.fingerprint256 ? { checkServerIdentity: (_host, cert) => (cert?.fingerprint256 || '').toUpperCase() === String(tls.fingerprint256).toUpperCase() ? undefined : Object.assign(new Error('certificate fingerprint mismatch'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }) } : {}),
            rejectUnauthorized: true
        } : {};
        let req;
        // An invalid header or method throws synchronously: report a code, never the header.
        try { req = request(url, { method, headers, agent: false, ...(lookup ? { lookup } : {}), ...tlsOptions }, onResponse); }
        catch { return finish(reject, new KitError('bad-request')); }
        function onResponse(incoming) {
            res = incoming;
            const status = res.statusCode;
            if (status >= 300 && status < 400) return finish(reject, new KitError('redirect'));
            if (!(status >= 200 && status < 300) && !(acceptStatus === 'any' || acceptStatus.includes(status))) return finish(reject, statusError(status));
            const resHeaders = res.headers || {};
            if (Number(resHeaders['content-length']) > maxBytes) return finish(reject, new KitError('too-large'));
            const chunks = []; let size = 0;
            res.on('data', chunk => {
                size += chunk.length;
                if (size > maxBytes) return finish(reject, new KitError('too-large'));
                chunks.push(chunk);
            });
            res.on('end', () => finish(resolve, response(status, lowerHeaders(resHeaders), Buffer.concat(chunks))));
            res.on('aborted', () => finish(reject, new KitError('network')));
            res.on('close', () => finish(reject, new KitError('network'))); // no-op once 'end' settled
            res.on('error', () => finish(reject, new KitError('network')));
        }
        req.on('error', error => finish(reject, abortSignal.aborted ? abortSignal.reason : new KitError(tlsError(error) ? 'tls' : 'network')));
        if (abortSignal.aborted) return onAbort();
        abortSignal.addEventListener('abort', onAbort, { once: true });
        if (body !== undefined && body !== null) req.write(body);
        req.end();
    });
}

/** Test seam: the same rules over an injected WHATWG fetch (no pinning). */
async function fetchRequest(url, { method, headers, body, maxBytes, acceptStatus, fetchImpl }, abortSignal) {
    let res;
    try { res = await fetchImpl(url.toString(), { method, headers, ...(body !== undefined && body !== null ? { body } : {}), redirect: 'error', signal: abortSignal }); }
    catch { throw abortSignal.aborted ? abortSignal.reason : new KitError('network'); }
    const status = res.status;
    if (status >= 300 && status < 400) throw new KitError('redirect');
    if (!(status >= 200 && status < 300) && !(acceptStatus === 'any' || acceptStatus.includes(status))) throw statusError(status);
    const get = name => res.headers?.get?.(name) ?? null;
    if (Number(get('content-length')) > maxBytes) throw new KitError('too-large');
    let bytes;
    try {
        if (res.body?.getReader) {
            const reader = res.body.getReader(), chunks = [];
            let size = 0;
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                size += value.byteLength;
                if (size > maxBytes) { reader.cancel().catch(() => {}); throw new KitError('too-large'); }
                chunks.push(Buffer.from(value));
            }
            bytes = Buffer.concat(chunks);
        } else {
            bytes = Buffer.from(String(await res.text()), 'utf8');
            if (bytes.length > maxBytes) throw new KitError('too-large');
        }
    } catch (error) { throw error instanceof KitError ? error : abortSignal.aborted ? abortSignal.reason : new KitError('network'); }
    const headerList = {};
    res.headers?.forEach?.((value, key) => { headerList[key.toLowerCase()] = value; });
    if (!res.headers?.forEach) for (const key of ['content-type', 'content-length', 'x-transmission-session-id']) if (get(key) !== null) headerList[key] = get(key);
    return response(status, headerList, bytes);
}

/**
 * safeFetch(url, options) → { status, ok, headers, bytes, text(), json() }
 *   method, headers, body          the request (body: string or Buffer)
 *   deadline                       a kit deadline(); the request gets at most deadline.left()
 *   timeoutMs                      a per-request ceiling inside the deadline (default 8 s)
 *   signal                         an extra AbortSignal (the caller's turn)
 *   maxBytes                       body cap, enforced while streaming (default 1 MB)
 *   allowRemote, allowHosts,       network policy (kit/hosts.cjs checkHost); allowRemote is the
 *   httpsForRemote                 owner's switch, passed in by the caller; a host it lets through
 *                                  that is outside the home network is reached over https only
 *                                  (httpsForRemote defaults to true; false is an explicit opt-out)
 *   checked                        a genuine result of checkHost/checkedEndpoint for this host
 *                                  (Settings checks once, then calls): connect with its pin
 *   accept                         sets the Accept header
 *   acceptStatus                   statuses besides 2xx returned instead of thrown (array or 'any')
 *   tls                            { ca, fingerprint256 } for a self-signed service
 */
async function safeFetch(input, options = {}) {
    const { method = 'GET', body, deadline: dl, signal, timeoutMs, maxBytes = DEFAULT_MAX_BYTES, allowRemote = false, allowHosts = [], httpsForRemote = true, checked, accept, acceptStatus = [], tls } = options;
    const { fetchImpl, requestImpl, lookup } = fakesIn(options);
    const budget = Math.min(Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_TIMEOUT_MS, dl ? dl.left() : Infinity);
    if (!(budget > 0) || dl?.expired()) throw new KitError('timeout');
    if (signal?.aborted) throw new KitError('aborted');
    // The clock starts before DNS: one timer for the whole request.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new KitError('timeout')), budget);
    const parents = [signal, dl?.signal].filter(Boolean);
    const onParent = event => controller.abort(event?.target?.reason instanceof KitError ? event.target.reason : new KitError('aborted'));
    for (const parent of parents) { if (parent.aborted) onParent({ target: parent }); else parent.addEventListener('abort', onParent, { once: true }); }
    try {
        let url;
        try { url = new URL(String(input)); } catch { throw new KitError('bad-url'); }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new KitError('bad-url');
        let connectLookup = null;
        if (checked !== undefined) {
            // Checked earlier by the kit, for this very host: connect to what that check approved.
            const approval = approvalOf(checked);
            if (!approval || approval.host !== url.hostname.replace(/^\[|\]$/g, '').toLowerCase()) throw new KitError('bad-check');
            if (approval.httpsOnly && url.protocol !== 'https:') throw new KitError('insecure-remote');
            connectLookup = approval.lookup;
        } else {
            const race = new Promise((_, reject) => { if (controller.signal.aborted) reject(controller.signal.reason); else controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }); });
            const result = await Promise.race([checkHost(url, { allowRemote, allowHosts, httpsForRemote, ...(lookup ? { lookup } : {}) }), race]);
            if (result.refusal) throw new KitError(['bad-url', 'dns-failed', 'private-host', 'insecure-remote'].includes(result.refusal) ? result.refusal : 'remote-host');
            connectLookup = result.lookup;
        }
        const headers = { ...(accept ? { Accept: accept } : {}), ...(options.headers || {}) };
        if (body !== undefined && body !== null && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) headers['Content-Length'] = Buffer.byteLength(body);
        const spec = { method, headers, body, maxBytes, lookup: connectLookup, tls, acceptStatus, requestImpl, fetchImpl };
        return await (fetchImpl ? fetchRequest(url, spec, controller.signal) : nodeRequest(url, spec, controller.signal));
    } finally {
        clearTimeout(timer);
        for (const parent of parents) parent.removeEventListener('abort', onParent);
    }
}

/** safeFetch plus a strict JSON parse (invalid-response on anything else). */
async function safeJson(input, options = {}) {
    return (await safeFetch(input, { accept: 'application/json', ...options })).json();
}

/**
 * A fetch-compatible function over safeFetch, for code written against fetch (probes, the Bitcoin
 * Core client): every status is returned (ok false for non-2xx); errors keep fetch-like names
 * (TimeoutError, TooLarge, RedirectError) and carry the kit code.
 */
function fetchLike(defaults = {}) {
    return async (input, init = {}) => {
        const res = await safeFetch(input, { ...defaults, method: init.method || 'GET', headers: init.headers || {}, body: init.body, signal: init.signal, acceptStatus: 'any' })
            .catch(error => { if (error.code === 'aborted') error.name = 'TimeoutError'; throw error; });
        return { ok: res.ok, status: res.status, body: null, headers: { get: name => res.headers[String(name).toLowerCase()] ?? null }, text: async () => res.text(), json: async () => res.json() };
    };
}

/**
 * Drop-in for #158's lib/pinned-fetch.js: fetchLike bound to one genuine check result (from
 * checkedEndpoint), so the connection goes only to the host and addresses that were approved.
 * Anything else (a bare lookup function, null) is refused when the fetch is made.
 */
function pinnedFetch(checked, { timeoutMs = 5000, maxBytes = 1024 * 1024, ...rest } = {}) {
    if (!approvalOf(checked)) throw new KitError('bad-check');
    return fetchLike({ timeoutMs, maxBytes, checked, ...transportFor(fakesIn(rest)) });
}

const MAGIC = {
    'image/jpeg': bytes => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
    'image/png': bytes => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    'image/gif': bytes => bytes.subarray(0, 4).toString('latin1') === 'GIF8',
    'image/webp': bytes => bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP'
};
/**
 * A binary download (a camera snapshot): safeFetch, then the declared content type and the
 * file's own first bytes must both be one of `types`. Resolves { type, bytes }; otherwise
 * KitError('unexpected-type'). Supported types: image/jpeg, image/png, image/gif, image/webp.
 */
async function safeBinary(input, { types = ['image/jpeg', 'image/png'], ...options } = {}) {
    for (const type of types) if (!MAGIC[type]) throw new TypeError(`safeBinary: unsupported type ${type}`);
    const res = await safeFetch(input, { accept: types.join(', '), ...options });
    const declared = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!types.includes(declared) || !MAGIC[declared](res.bytes)) throw new KitError('unexpected-type');
    return { type: declared, bytes: res.bytes };
}

/**
 * What an integration forwards to safeFetch from its own fetchImpl / lookup / requestImpl options:
 * the fakes a unit test gave it, or {} in any process that never loaded kit/testing.cjs (Nodie and
 * every bridge). `...kit.transportFor({ fetchImpl, lookup })` is therefore safe to leave in production code.
 */
function transportFor({ fetchImpl, requestImpl, lookup } = {}) {
    if (!seamState.enabled) return {};
    const given = Object.fromEntries(Object.entries({ fetchImpl, requestImpl, lookup }).filter(([, value]) => value));
    return Object.keys(given).length ? { [SEAMS]: given } : {};
}

module.exports = { transportFor, KitError, deadline, safeFetch, safeJson, safeBinary, fetchLike, pinnedFetch, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_BYTES };
