/**
 * Test-only preload for the conformance suite (node --require). Never used in production.
 *  - CONFORMANCE_DNS: {"host": ["first address", "every later address"]} — the first lookup of a
 *    host answers the first address, any later lookup the second (a DNS-rebinding attacker).
 *  - CONFORMANCE_PORTS: {"host": port} — an https request to that host goes to this local port
 *    instead of 443, so a fixed internet API can be faked.
 *  - CONFORMANCE_REPORT + CONFORMANCE_SCRUB: at exit, write which variables with those prefixes
 *    are still in the environment (they must have been read and removed).
 * Required as a module, install()/uninstall() apply the same DNS and port patches in-process.
 */
const fs = require('node:fs');
const dns = require('node:dns');
const https = require('node:https');

const original = { lookup: dns.lookup, promisesLookup: dns.promises.lookup, request: https.request };
let installed = false;

function install({ dnsMap = {}, ports = {} } = {}) {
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
    https.request = function request(url, options, callback) {
        const target = url instanceof URL ? url : null;
        const port = target && ports[target.hostname];
        if (port && (!target.port || target.port === '443')) {
            const moved = new URL(target); moved.port = String(port);
            return original.request.call(https, moved, { ...options, servername: target.hostname, headers: { ...(options?.headers || {}), host: target.hostname } }, callback);
        }
        return original.request.call(https, url, options, callback);
    };
}
function uninstall() {
    dns.lookup = original.lookup; dns.promises.lookup = original.promisesLookup; https.request = original.request;
    installed = false;
}

if (process.env.CONFORMANCE_PRELOAD === '1') {
    const parse = name => { try { return JSON.parse(process.env[name] || '{}'); } catch { return {}; } };
    install({ dnsMap: parse('CONFORMANCE_DNS'), ports: parse('CONFORMANCE_PORTS') });
    const report = process.env.CONFORMANCE_REPORT;
    const prefixes = (process.env.CONFORMANCE_SCRUB || '').split(',').filter(Boolean);
    for (const key of Object.keys(process.env)) if (key.startsWith('CONFORMANCE_')) delete process.env[key];
    if (report) process.on('exit', () => {
        try { fs.writeFileSync(report, JSON.stringify({ remaining: Object.keys(process.env).filter(key => prefixes.some(p => key.startsWith(p))) })); } catch { /* the test reports a missing file */ }
    });
}

module.exports = { install, uninstall };
