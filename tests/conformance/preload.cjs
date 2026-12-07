/**
 * Test-only preload for the conformance suite (node --require). Never used in production.
 *  - CONFORMANCE_DNS: {"host": ["first address", "every later address"]} — the first lookup of a
 *    host answers the first address, any later lookup the second (a DNS-rebinding attacker).
 *  - CONFORMANCE_PORTS: {"host": port} — an https request to that host goes to this local port
 *    instead of 443, so a fixed internet API can be faked.
 *  - CONFORMANCE_ROUTES: ["public address", ...] — a test-only router: a connection to one of these
 *    addresses (an IP literal in the URL, or a DNS answer) reaches 127.0.0.1 instead. Checks use it
 *    so that anything that skips the host check lands on the fake service and is seen there.
 *  - CONFORMANCE_REPORT + CONFORMANCE_SCRUB: at exit, write which variables with those prefixes
 *    are still in the environment (they must have been read and removed).
 * Required as a module, install()/uninstall() apply the same DNS and port patches in-process.
 */
const fs = require('node:fs');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');

const original = { lookup: dns.lookup, promisesLookup: dns.promises.lookup, request: https.request, httpRequest: http.request };
let installed = false;

function install({ dnsMap = {}, ports = {}, routes = [] } = {}) {
    if (installed) uninstall();
    installed = true;
    const seen = new Map();
    const answer = host => {
        const entry = dnsMap[String(host).toLowerCase()];
        if (!entry) return null;
        const n = (seen.get(host) || 0) + 1; seen.set(host, n);
        const address = n === 1 ? entry[0] : entry[1];
        return { address, family: address.includes(':') ? 6 : 4 };
    };
    dns.lookup = function lookup(host, options, callback) {
        const cb = typeof options === 'function' ? options : callback;
        const hit = answer(host);
        if (!hit) return original.lookup.call(dns, host, options, callback);
        if (options && typeof options === 'object' && options.all) return process.nextTick(cb, null, [hit]);
        process.nextTick(cb, null, hit.address, hit.family);
    };
    dns.promises.lookup = async function lookup(host, options) {
        const hit = answer(host);
        if (!hit) return original.promisesLookup.call(dns.promises, host, options);
        return options && options.all ? [hit] : hit;
    };
    const routed = address => routes.includes(address) ? '127.0.0.1' : address;
    // Route answers of whatever lookup the connection uses (the kit's pinned one included).
    const routeLookup = base => function lookup(host, opts, cb) {
        const callback = typeof opts === 'function' ? opts : cb;
        const options = typeof opts === 'function' ? {} : opts;
        return base(host, options, (error, address, family) => {
            if (error) return callback(error);
            if (Array.isArray(address)) return callback(null, address.map(a => routes.includes(a.address) ? { address: '127.0.0.1', family: 4 } : a));
            callback(null, routed(address), routes.includes(address) ? 4 : family);
        });
    };
    const wrap = (module, originalRequest) => function request(url, options, callback) {
        if (!(url instanceof URL)) return originalRequest.call(module, url, options, callback);
        let target = new URL(url), opts = { ...(options || {}) };
        const host = target.hostname.replace(/^\[|\]$/g, '');
        if (routes.includes(host)) target.hostname = '127.0.0.1';
        const port = ports[host];
        if (module === https && port && (!target.port || target.port === '443')) {
            target.port = String(port);
            opts = { ...opts, servername: host, headers: { ...(opts.headers || {}), host } };
        }
        if (routes.length) opts.lookup = routeLookup(opts.lookup || dns.lookup);
        return originalRequest.call(module, target, opts, callback);
    };
    https.request = wrap(https, original.request);
    http.request = wrap(http, original.httpRequest);
}
function uninstall() {
    dns.lookup = original.lookup; dns.promises.lookup = original.promisesLookup; https.request = original.request; http.request = original.httpRequest;
    installed = false;
}

if (process.env.CONFORMANCE_PRELOAD === '1') {
    const parse = name => { try { return JSON.parse(process.env[name] || '{}'); } catch { return {}; } };
    const routes = parse('CONFORMANCE_ROUTES');
    install({ dnsMap: parse('CONFORMANCE_DNS'), ports: parse('CONFORMANCE_PORTS'), routes: Array.isArray(routes) ? routes : [] });
    const report = process.env.CONFORMANCE_REPORT;
    const prefixes = (process.env.CONFORMANCE_SCRUB || '').split(',').filter(Boolean);
    for (const key of Object.keys(process.env)) if (key.startsWith('CONFORMANCE_')) delete process.env[key];
    if (report) process.on('exit', () => {
        try { fs.writeFileSync(report, JSON.stringify({ remaining: Object.keys(process.env).filter(key => prefixes.some(p => key.startsWith(p))) })); } catch { /* the test reports a missing file */ }
    });
}

module.exports = { install, uninstall };
