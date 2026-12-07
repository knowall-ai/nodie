/**
 * Legacy entry point, kept only because generated/mcp.json files written before the rename
 * still start /app/nodie/reverie-readonly.cjs. Despite the old name this was never read-only:
 * it runs the same bridge as reverie-bridge.cjs, including the gated save_memory tool.
 * Re-run prepare-memory.cjs to point the configuration at reverie-bridge.cjs directly.
 */
const bridge = require('./reverie-bridge.cjs');
if (require.main === module) bridge.run().catch(() => { process.stderr.write('Memory bridge failed\n'); process.exitCode = 1; });
module.exports = bridge;
