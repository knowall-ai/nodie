/**
 * A minimal fetch for Settings → Connections that connects only to the addresses the private-host
 * check approved (lib/doorbell.js checkedEndpoint: no DNS rebinding between the check and the
 * connection). Never follows redirects, reads at most `maxBytes` of the body and has one overall
 * deadline. Returns a fetch-like { ok, status, text() }.
 */
const http = require('node:http');
const https = require('node:https');

class PinnedFetchError extends Error { constructor(name) { super(name); this.name = name; } }

function pinnedFetch(lookup, { timeoutMs = 5000, maxBytes = 1024 * 1024, requestImpl } = {}) {
    return (input, options = {}) => new Promise((resolve, reject) => {
        const url = new URL(String(input));
        const request = requestImpl || (url.protocol === 'https:' ? https.request : http.request);
        let done = false;
        const finish = (fn, value) => { if (done) return; done = true; clearTimeout(deadline); options.signal?.removeEventListener?.('abort', onAbort); fn(value); };
        const req = request(url, { method: options.method || 'GET', headers: options.headers || {}, ...(lookup ? { lookup } : {}) }, res => {
            const chunks = []; let size = 0;
            res.on('data', chunk => {
                size += chunk.length;
                if (size > maxBytes) { req.destroy(); return finish(reject, new PinnedFetchError('TooLarge')); }
                chunks.push(chunk);
            });
            res.on('end', () => {
                const body = Buffer.concat(chunks).toString('utf8');
                // A redirect is a refusal here, as with fetch's redirect: 'error'.
                if (res.statusCode >= 300 && res.statusCode < 400) return finish(reject, new PinnedFetchError('RedirectError'));
                finish(resolve, { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: null, text: async () => body });
            });
            res.on('error', error => finish(reject, error));
        });
        const deadline = setTimeout(() => { req.destroy(); finish(reject, new PinnedFetchError('TimeoutError')); }, timeoutMs);
        const onAbort = () => { req.destroy(); finish(reject, new PinnedFetchError('TimeoutError')); };
        options.signal?.addEventListener?.('abort', onAbort, { once: true });
        req.on('error', error => finish(reject, error));
        if (options.body) req.write(options.body);
        req.end();
    });
}

module.exports = { pinnedFetch };
