// TEMP (draft PR only, never merged): finds the test that keeps the Windows `npm test` run from ending.
// The test runner buffers each file's output until the file ends, so a file that never ends shows nothing; this writes
// straight to NODIE_TRACE_FILE instead: every test's start and end, and every 30 s what each still-running test file is
// waiting on (process.getActiveResourcesInfo()). Loaded in each test file's process with NODE_OPTIONS=--require.
const fs = require('node:fs');
const path = require('node:path');

const out = process.env.NODIE_TRACE_FILE;
const file = path.basename(process.argv[1] || '');
if (out && file.endsWith('.test.js') && !process.execArgv.includes('--test')) {
    const write = line => { try { fs.appendFileSync(out, `${new Date().toISOString()} ${process.pid} ${file} ${line}\n`); } catch { /* tracing only */ } };
    const t = require('node:test');
    let current = '(none yet)';
    t.beforeEach(c => { current = c.name; write(`start ${c.name}`); });
    t.afterEach(c => { write(`end ${c.name}`); });
    write('loaded');
    setInterval(() => write(`alive; last started "${current}"; waiting on ${JSON.stringify(process.getActiveResourcesInfo())}`), 30000).unref();
    process.on('exit', code => write(`exit ${code}`));
}
