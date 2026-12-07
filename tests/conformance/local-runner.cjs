/**
 * Runs one call through an integration's local-voice path (the in-process code the Electron app
 * uses) in a bare Node process, for the parity check. argv: fixture id, tool name, JSON args,
 * JSON { base, secret }. Prints the result as JSON.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

(async () => {
    const [id, name, args, context] = process.argv.slice(2);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-conformance-local-'));
    try {
        const fixtures = fs.readdirSync(path.join(__dirname, 'fixtures')).filter(f => f.endsWith('.cjs')).map(f => require(`./fixtures/${f}`));
        const call = fixtures.find(f => f.id === id).local({ ...JSON.parse(context), dir });
        process.stdout.write(JSON.stringify(await call(name, JSON.parse(args))));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})().catch(() => { process.stdout.write('null'); process.exitCode = 1; });
