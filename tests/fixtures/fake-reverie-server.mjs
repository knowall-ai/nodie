// A stand-in for Reverie's MCP server in tests: one tool, stdio, and a timer that keeps it alive like a real
// server's database driver and file watchers would (so it does not exit just because nothing is pending).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
// Like Reverie 0.5.x: any argument other than "serve" is refused.
if (process.argv.length > 2 && process.argv[2] !== 'serve') { console.error('Usage: reverie [serve]'); process.exit(2); }
const server = new McpServer({ name: 'fake-reverie', version: '0.0.0' });
server.tool('search_memories', async () => ({ content: [{ type: 'text', text: '' }] }));
setInterval(() => {}, 60000);
await server.connect(new StdioServerTransport());
