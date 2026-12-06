#!/usr/bin/env node

// stdio entry point — used by the npm package (@jobdatalake/mcp-server) for
// local clients like Claude Desktop and Claude Code. The hosted remote uses
// http.ts instead. Both share the same tools via createServer().
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer, MCP_FREE_KEY } from './server.js';

const server = createServer(process.env.JDL_API_KEY || MCP_FREE_KEY, 'npm');
const transport = new StdioServerTransport();
await server.connect(transport);
