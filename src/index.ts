#!/usr/bin/env node

// stdio entry point — used by the npm package (@jobdatalake/mcp-server) for
// local clients like Claude Desktop and Claude Code. The hosted remote uses
// http.ts instead. Both share the same tools via createServer().
//
// Needs the user's own JDL_API_KEY (free account: 100 credits a month). Without
// one, initialize and tools/list still work so clients can list the tools, but
// every tool answers with how to get a key and the API is never called. The
// shared anonymous key counts as no key: the package can't sign in, and the API
// refuses that key after the 2026-12 pricing cutover.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer, INSTRUCTIONS_STDIO_NO_KEY, MCP_FREE_KEY } from './server.js';
import { API_KEY_MESSAGE } from './client.js';

const apiKey = (process.env.JDL_API_KEY ?? '').trim();
const hasOwnKey = apiKey !== '' && apiKey !== MCP_FREE_KEY;
const server = createServer(apiKey, { connectOnly: !hasOwnKey, connectMessage: API_KEY_MESSAGE, connectInstructions: INSTRUCTIONS_STDIO_NO_KEY });
const transport = new StdioServerTransport();
await server.connect(transport);
