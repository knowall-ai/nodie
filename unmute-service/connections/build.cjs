#!/usr/bin/env node
/** Writes connections.json from the manifests; `--check` fails if the committed copy is out of date. */
const fs = require('node:fs');
const path = require('node:path');
const file = path.join(__dirname, 'connections.json');
const text = JSON.stringify(require('./index.cjs').describe(), null, 2) + '\n';
if (process.argv.includes('--check')) {
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (current !== text) { console.error('unmute-service/connections/connections.json is out of date: run node unmute-service/connections/build.cjs'); process.exit(1); }
} else fs.writeFileSync(file, text);
