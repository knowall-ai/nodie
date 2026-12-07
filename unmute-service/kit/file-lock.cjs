/**
 * Kit-internal: an exclusive lock file for short read → check → write sections shared between
 * processes (fileRateStore in tool.cjs). See the comment on fileRateStore for the guarantees.
 */
const fs = require('node:fs');

const LOCK_WAIT_MS = 300, LOCK_STALE_MS = 5000;
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const token = () => `${process.pid}.${require('node:crypto').randomBytes(12).toString('hex')}`;
const readToken = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

/** Take over a stale lock: true when it was removed (or had already gone), false to refuse. */
function takeOverStale(lock, staleToken) {
    const moved = `${lock}.${token()}.stale`;
    try { fs.renameSync(lock, moved); }
    catch (error) { return error.code === 'ENOENT'; }   // another caller took it over first
    let stillStale = false;
    try { stillStale = readToken(moved) === staleToken && Date.now() - fs.statSync(moved).mtimeMs > LOCK_STALE_MS; } catch { /* unreadable: treat as fresh */ }
    if (stillStale) { try { fs.unlinkSync(moved); } catch { /* removed already */ } return true; }
    // A fresh lock was created between the check and the rename: put it back, never replace one.
    try { fs.linkSync(moved, lock); } catch { /* a newer lock exists; its holder keeps it */ }
    try { fs.unlinkSync(moved); } catch { /* gone */ }
    return true;
}

function withFileLock(file, action) {
    const lock = `${file}.lock`, mine = token(), until = Date.now() + LOCK_WAIT_MS;
    let held = false;
    while (!held) {
        if (Date.now() >= until) return false;
        try {
            const fd = fs.openSync(lock, 'wx', 0o600);
            try { fs.writeSync(fd, mine); } finally { fs.closeSync(fd); }
            held = true;
        } catch (error) {
            if (error.code !== 'EEXIST') return false;
            const seen = readToken(lock);
            let age;
            try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; }   // released meanwhile: try again (the limit is checked first)
            if (seen !== null && age > LOCK_STALE_MS) { if (!takeOverStale(lock, seen)) return false; continue; }
            pause(5);
        }
    }
    try { return action(() => readToken(lock) === mine); }
    finally { if (readToken(lock) === mine) { try { fs.unlinkSync(lock); } catch { /* gone */ } } }
}
module.exports = { withFileLock, takeOverStale, LOCK_WAIT_MS, LOCK_STALE_MS };
