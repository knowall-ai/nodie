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
// Documentation addresses. PUBLIC and FAKE_PUBLIC are routed to the fake service by the test-only
// router (preload.cjs) where a check needs it: a request that skipped the host check then lands on
// the fake, and the check sees it. UNROUTED really goes nowhere.
const PUBLIC = '203.0.113.9', FAKE_PUBLIC = '203.0.113.10', UNROUTED = '198.51.100.7';
const HOST_DEADLINE_MS = 8000; // the kit tool host's own per-call deadline (kit/tool.cjs), inside Unmute's 10 s; 1 s of slack is allowed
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
            // An internet API's host resolves to a public address that is routed to the fake for the first
            // lookup, and to an unrouted public address after (a rebinding attempt).
            const routing = internet ? { dns: { [fixture.internetHost]: [FAKE_PUBLIC, UNROUTED] }, ports: { [fixture.internetHost]: fake.port }, routes: [FAKE_PUBLIC] } : {};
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
                // Each address is routed to the fake: a bridge that skipped the check would be answered,
                // and the fake would see the request. The https forms too: a rule that only refuses plain
                // http off the home network must not stand in for the host check (any connection counts).
                const dns = { 'media.example.com': [PUBLIC, PUBLIC], 'public-name': [PUBLIC, PUBLIC] };
                const hosts = [PUBLIC, 'media.example.com', 'public-name'];
                for (const base of ['http', 'https'].flatMap(scheme => hosts.map(host => `${scheme}://${host}:${fake.port}`))) {
                    fake.reset('normal');
                    const out = await bridge(readName, readArgs, { base, dns, routes: [PUBLIC] });
                    assert.ok(!fixture.ok(out.result), `${base} must be refused: ${out.text.slice(0, 200)}`);
                    assert.equal(fake.requests.length, 0, `${base} was contacted`);
                    assert.equal(fake.connections, 0, `${base} was connected to`);
                }
            });

            await t.test('connects only to the address that passed the check (DNS rebinding)', async () => {
                fake.reset('normal');
                const out = internet ? await bridge(readName, readArgs) : await bridge(readName, readArgs, { base: `http://rebind-host:${fake.port}`, dns: { 'rebind-host': ['127.0.0.1', UNROUTED] } });
                assert.ok(fixture.ok(out.result), 'pinned to the checked address: ' + out.text.slice(0, 200));
                assert.ok(out.ms < 5000, `no second lookup sent it to ${UNROUTED} (${out.ms} ms)`);
            });

            await t.test('refuses redirects', async () => {
                fake.reset('redirect');
                const out = await bridge(readName, readArgs);
                // The 3xx body is a valid answer, so only refusing the redirect itself fails here.
                assert.ok(!fixture.ok(out.result), 'a redirect is not an answer: ' + out.text.slice(0, 200));
                assert.ok(!fake.requests.some(r => r.path.startsWith('/followed')), 'the redirect was not followed');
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
                // Timed from the tool call itself, not the process start: on a loaded machine the spawn
                // alone can take a second or more, which says nothing about the bridge. The host must
                // answer at its own deadline (HOST_DEADLINE_MS), with room to spare before Unmute gives up.
                assert.ok(out.callMs < HOST_DEADLINE_MS + 1000, `the call took ${out.callMs} ms (${out.ms} ms with process start)`);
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
                        assert.ok(!['ok', 'confirmed', 'pending', 'playing', 'mixed', 'sent-not-verifiable', 'requested'].includes(out.result?.status), `${name} (${label}): ${out.text.slice(0, 200)}`);
                        assert.ok(!fixture.writeSent(fake.requests), `${name} (${label}) sent a change`);
                    }
                }
            });

            await t.test('a write with a fresh turn the intent check allows is sent', { skip: fixture.allowedWrite ? false : 'no write tools' }, async () => {
                // An optional 4th element is Nod.ie's previous message, for a write that needs her own question asked first.
                const [name, args, utterance, previousAssistant = ''] = fixture.allowedWrite;
                fake.reset('normal');
                const env = { NODIE_HA_TURN: JSON.stringify({ utterance, previousUser: '', previousAssistant, at: Date.now() / 1000 }) };
                const out = await bridge(name, args, { env });
                assert.ok(fixture.writeSent(fake.requests), `${name} was not sent: ${out.text.slice(0, 300)}`);
                assert.ok(fixture.writeOk(out.result), out.text.slice(0, 300));
            });

            await t.test('logs carry no secrets, addresses or external text', () => {
                assert.ok(!stderr.includes(SECRET));
                assert.ok(!stderr.includes(CANARY));
                assert.ok(!stderr.includes(`127.0.0.1:${fake.port}`));
            });
        });
    }
});
