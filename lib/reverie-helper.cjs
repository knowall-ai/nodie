/**
 * Runs Reverie's MCP server (argv[2], an ES module) as Nodie's child, and makes sure it never outlives Nodie: it exits
 * when its parent goes away (the parent pid changes or no longer exists, checked every second) or when its stdin, the
 * MCP pipe from Nodie, closes. Without this, each Nodie restart left one Reverie server running, each holding inotify
 * instances until the user's limit ran out.
 */
const { pathToFileURL } = require('node:url');
// Nodie's pid as Nodie gave it (NODIE_PARENT_PID): reading process.ppid here would be too late if Nodie died while
// this was starting (it would already be the reaper's pid).
const given = Number(process.env.NODIE_PARENT_PID), parent = Number.isInteger(given) && given > 1 ? given : process.ppid;
const gone = () => { if (process.ppid !== parent) return true; try { process.kill(parent, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };
const watch = setInterval(() => { if (gone()) process.exit(0); }, Number(process.env.NODIE_HELPER_WATCH_MS) || 1000);
watch.unref();
process.stdin.once('end', () => process.exit(0));
process.stdin.once('close', () => process.exit(0));
const target = process.argv[2];
if (!target) process.exit(2);
// As if the server had been started directly: Reverie rejects any argument but "serve".
process.argv = [process.argv[0], target];
import(pathToFileURL(target).href).catch(() => process.exit(1));
