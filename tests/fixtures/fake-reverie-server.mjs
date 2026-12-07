// A stand-in for Reverie's MCP server in tests: one tool, stdio, and a timer that keeps it alive like a real
// server's database driver and file watchers would (so it does not exit just because nothing is pending).
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
const server = new McpServer({ name: 'fake-reverie', version: '0.0.0' });
server.tool('search_memories', async () => ({ content: [{ type: 'text', text: '' }] }));
setInterval(() => {}, 60000);
await server.connect(new StdioServerTransport());
