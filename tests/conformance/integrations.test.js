/**
 * Conformance suite: every integration must pass the same hostile-server checks, through its REAL
 * stdio bridge started as a child process (as Unmute does) and through its local-voice path.
 * A new integration adds one fixture in tests/conformance/fixtures/ (see docs/INTEGRATIONS.adoc).
 */
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { SECRET, CANARY, fakeService, callBridge, callLocal, strings, UNSAFE } = require('./harness.cjs');

const FIXTURES = fs.readdirSync(path.join(__dirname, 'fixtures')).filter(f => f.endsWith('.cjs')).sort().map(f => require(`./fixtures/${f}`));
const PUBLIC = '203.0.113.9'; // TEST-NET-3: a public address that routes nowhere
const DEADLINE_MS = 9500;     // Unmute kills a tool call at 10 s, process start included
const hasOpenssl = (() => { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

/** A self-signed certificate for an internet fixture's host, trusted by the children only. */
function certificateFor(host, dir) {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'), '-days', '1', '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host}`], { stdio: 'ignore' });
    return { key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')), file: path.join(dir, 'cert.pem') };
}

test('every fixture declares what the suite needs', () => {
    assert.ok(FIXTURES.length >= 4);
    for (const f of FIXTURES) {
        for (const key of ['id', 'bridge', 'network', 'scrub', 'maxChars', 'env', 'respond', 'reads', 'ok', 'local']) assert.ok(f[key] !== undefined, `${f.id || '?'}: ${key}`);
        assert.ok(fs.existsSync(path.join(__dirname, '../..', f.bridge)), `${f.id}: bridge exists`);
    }
});

describe('integration conformance', { concurrency: true }, () => {
    for (const fixture of FIXTURES) {
        test(fixture.id, { skip: fixture.tls && !hasOpenssl ? 'openssl is needed to fake an HTTPS API' : false, timeout: 180000 }, async t => {
            const work = fs.mkdtempSync(path.join(os.tmpdir(), `nodie-conformance-${fixture.id}-`));
            const tls = fixture.tls ? certificateFor(fixture.internetHost, work) : null;
            const fake = await fakeService(fixture.respond, tls ? { tls: { key: tls.key, cert: tls.cert } } : {});
            const internet = fixture.network === 'internet';
            // An internet API's host resolves to the fake for the first lookup and to a public address after.
            const routing = internet ? { dns: { [fixture.internetHost]: ['127.0.0.1', PUBLIC] }, ports: { [fixture.internetHost]: fake.port } } : {};
            const extraEnv = tls ? { NODE_EXTRA_CA_CERTS: tls.file } : {};
            const runtime = { ...fixture, extraEnv };
            let stderr = '';
            const bridge = async (name, args, { base = fake.base, env = {}, ...options } = {}) => {
                const out = await callBridge(runtime, { ...fixture.env({ base, secret: SECRET }), ...env }, name, args, { ...routing, ...options });
                stderr += out.stderr;
                assert.ok(!out.text.includes(SECRET), 'the credential never appears in a result');
                return out;
            };
            const [readName, readArgs] = fixture.reads[0];
            t.after(async () => { await fake.close(); fs.rmSync(work, { recursive: true, force: true }); });

            await t.test('reads its configuration from the environment before removing it, and answers', async () => {
                fake.reset('normal');
                const out = await bridge(readName, readArgs);
                assert.ok(fixture.ok(out.result), out.text.slice(0, 300));
                assert.deepEqual(out.remaining, [], 'configuration variables were removed after reading');
                assert.equal(typeof out.result.trust, 'string', 'wrapped as untrusted');
                assert.ok(fake.requests.length >= 1);
            });

            await t.test('refuses public addresses without connecting', { skip: internet ? 'an internet API names its one host; nothing else is reachable' : false }, async () => {
                fake.reset('normal');
                for (const base of [`http://${PUBLIC}:9`, 'http://media.example.com', `http://rebind-public:${fake.port}`]) {
                    const out = await bridge(readName, readArgs, { base, dns: { 'rebind-public': [PUBLIC, PUBLIC] } });
                    assert.ok(!fixture.ok(out.result), `${base} must be refused`);
                    assert.ok(out.ms < 5000, `${base} refused quickly (${out.ms} ms)`);
                }
                assert.equal(fake.requests.length, 0);
            });

            await t.test('connects only to the address that passed the check (DNS rebinding)', async () => {
                fake.reset('normal');
                const out = internet ? await bridge(readName, readArgs) : await bridge(readName, readArgs, { base: `http://rebind-host:${fake.port}`, dns: { 'rebind-host': ['127.0.0.1', PUBLIC] } });
                assert.ok(fixture.ok(out.result), 'pinned to the checked address: ' + out.text.slice(0, 200));
                assert.ok(out.ms < 5000, `no second lookup sent it to ${PUBLIC} (${out.ms} ms)`);
            });

            await t.test('refuses redirects', async () => {
                fake.reset('redirect');
                const out = await bridge(readName, readArgs);
                assert.ok(!fixture.ok(out.result));
                const seen = fake.requests.map(r => `${r.method} ${r.path}`);
                assert.equal(new Set(seen).size, seen.length, 'no request was repeated by following a redirect');
            });

            await t.test('cuts an oversized streamed body with no content-length', async () => {
                fake.reset('huge');
                const out = await bridge(readName, readArgs);
                assert.ok(!fixture.ok(out.result));
                await new Promise(r => setTimeout(r, 100));
                assert.ok(fake.written < 32e6, `stopped reading early (${fake.written} bytes written)`);
            });

            await t.test('answers within the deadline when the service stalls', async () => {
                fake.reset('stall');
                const out = await bridge(readName, readArgs);
                assert.ok(!fixture.ok(out.result));
                assert.ok(out.ms < DEADLINE_MS, `${out.ms} ms`);
            });

            await t.test('caps hostile output, cleans every string and frames it as untrusted', async () => {
                fake.reset('hostile');
                const out = await bridge(readName, readArgs);
                assert.ok(out.result, 'JSON result');
                assert.ok(out.text.length <= fixture.maxChars, `${out.text.length} > ${fixture.maxChars}`);
                assert.equal(typeof out.result.trust, 'string');
                for (const value of strings(out.result)) assert.ok(!UNSAFE.test(value), `unsafe character in ${JSON.stringify(value.slice(0, 80))}`);
            });

            await t.test('local voice and the bridge return the same result', async () => {
                fake.reset('normal');
                const viaBridge = (await bridge(readName, readArgs)).result;
                const viaLocal = await callLocal(fixture, { base: fake.base, secret: SECRET }, readName, readArgs, { ...routing, extraEnv });
                assert.deepEqual(viaLocal, viaBridge);
            });

            await t.test('write tools refuse without a fresh, genuine turn and send nothing', { skip: fixture.writes ? false : 'read-only integration' }, async () => {
                const now = Date.now() / 1000;
                const turns = {
                    none: {},
                    stale: { NODIE_HA_TURN: JSON.stringify({ utterance: 'Nodie, do it', previousUser: '', previousAssistant: '', at: now - 120 }) },
                    // Fresh, but the intent checker (the fake) answers allowed=false.
                    refused: { NODIE_HA_TURN: JSON.stringify({ utterance: 'Nodie, do it', previousUser: '', previousAssistant: '', at: now }) }
                };
                for (const [name, args] of fixture.writes) {
                    for (const [label, env] of Object.entries(turns)) {
                        fake.reset('normal');
                        const out = await bridge(name, args, { env });
                        assert.ok(!['ok', 'confirmed', 'pending', 'playing', 'mixed', 'sent-not-verifiable'].includes(out.result?.status), `${name} (${label}): ${out.text.slice(0, 200)}`);
                        assert.ok(!fixture.writeSent(fake.requests), `${name} (${label}) sent a change`);
                    }
                }
            });

            await t.test('logs carry no secrets, addresses or external text', () => {
                assert.ok(!stderr.includes(SECRET));
                assert.ok(!stderr.includes(CANARY));
                assert.ok(!stderr.includes(`127.0.0.1:${fake.port}`));
            });
        });
    }
});
