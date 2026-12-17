// Streamable HTTP entry point — the hosted remote server (Cloud Run →
// mcp.jobdatalake.com). Streamable HTTP is the transport recommended by MCP
// hosts including the ChatGPT app/plugin directory.
//
// Stateless: every POST gets a fresh McpServer + transport and nothing
// survives the request. All five tools are read-only and the server never
// pushes to the client, so there is no state worth keeping between requests.
//
// It used to be stateful (session id -> transport, in memory), and that broke
// real clients: any restart, idle reap or request routed to another Cloud Run
// instance left the client holding a session id the server no longer knew,
// and the server answered 400 "no valid session id". The spec only tells
// clients to re-initialize on 404, so they failed outright instead -- the
// Claude connector went dead until a manual reconnect. Held sessions were also
// the memory driver behind the OOM kills. Stateless removes both.
import express, { type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer, MCP_FREE_KEY } from './server.js';
import { AuthConfig, Authenticator, gatedPaths, optionalPaths, parseAuthMode } from './auth.js';
import { FREE_ALLOWANCE } from './client.js';

// --- Auth configuration (see src/auth.ts) -----------------------------------
// AUTH_MODE=off (default) is the pre-OAuth behaviour exactly: nothing gated, no
// metadata served, credentials ignored. Flipping it is a Cloud Run env change;
// the undo is flipping it back.
const parsed = parseAuthMode(process.env.AUTH_MODE);
if (parsed.warning) console.error(parsed.warning);
const authMode = parsed.mode;
const authConfig = new AuthConfig(
  authMode,
  process.env.PUBLIC_BASE_URL || 'https://mcp.jobdatalake.com',
  process.env.OAUTH_INTROSPECT_URL || 'https://api.jobdatalake.com/oauth/introspect',
  process.env.MCP_INTROSPECT_SECRET || undefined,
);
const authenticator = new Authenticator(authConfig, MCP_FREE_KEY);
const gated = new Set(gatedPaths(authMode));
const optional = new Set(optionalPaths(authMode));
if (gated.size && !authConfig.introspectSecret) {
  // Fail closed: gated paths answer 503 (X-API-Key still works) until it is set.
  console.error(`AUTH_MODE=${authMode} but MCP_INTROSPECT_SECRET is unset: gated paths will return 503`);
}

// Key for requests on ungated paths: the operator's key if one is set on the
// service, else the shared anonymous key -- as before OAuth.
const defaultKey = process.env.JDL_API_KEY || MCP_FREE_KEY;

// FREE_CALLS=off: anonymous callers get no free searches; every tool answers
// with how to connect an account (client.ts CONNECT_MESSAGE). Default on.
// A Cloud Run env change; undo is removing it.
const freeCalls = (process.env.FREE_CALLS ?? '').trim().toLowerCase() !== 'off';

// LAZY_AUTH=on (with FREE_CALLS=off): an anonymous `tools/call` on `/` or `/mcp`
// answers HTTP 401 + WWW-Authenticate instead of a tool error inside a 200, so
// Claude shows its sign-in prompt ("Required when the server asks").
// initialize, tools/list and notifications stay anonymous. Why: Anthropic's
// directory team, 2026-12-16 -- since the 12-14 cutover nearly every anonymous
// tool call came back as an error in a 200, which starts no sign-in.
// https://claude.com/docs/connectors/building/lazy-authentication
// Turn on only after the listing is switched to "Required when the server asks":
// a listing that says "no sign-in" refuses a server that 401s. Undo: unset it.
const lazyAuth = (process.env.LAZY_AUTH ?? '').trim().toLowerCase() === 'on';

// Initialize instructions for anonymous sessions under LAZY_AUTH: the model
// should just call the tool, so Claude's sign-in prompt appears.
const LAZY_INSTRUCTIONS = ' Searches need a JobDataLake account. Call the tools directly: the first call asks the user to sign in.';

// True if the JSON-RPC body (one message or a batch) calls a tool.
export function callsTool(body: unknown): boolean {
  const msgs = Array.isArray(body) ? body : [body];
  return msgs.some((m) => !!m && typeof m === 'object' && (m as { method?: unknown }).method === 'tools/call');
}

const app = express();
// Parse any content type the MCP SDK itself accepts as JSON (it checks
// `includes('application/json')`), so an odd Content-Type can't slip a
// tools/call past the LAZY_AUTH gate below.
app.use(express.json({ type: (req) => String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json') }));

// Streamable HTTP requests currently being handled. Stateless, so this falls
// back to zero between requests; a number that only climbs means a leak.
let inFlight = 0;

// OpenAI plugin domain verification for mcp.jobdatalake.com (platform.openai.com
// → Plugins → JobDataLake → MCPs). The token is public by design: OpenAI reads it
// here, plain text, nothing else in the body. Keep it while the plugin is listed.
const OPENAI_APPS_CHALLENGE = 'GvEpMs-3M8ufAK6IKMZNpRWU6pcMsIq__Drey8r5j-I';
app.get('/.well-known/openai-apps-challenge', (_req: Request, res: Response) => {
  res.type('text/plain').send(OPENAI_APPS_CHALLENGE);
});

// Health check for Cloud Run and uptime monitors. Heap and RSS are here because
// the old session leak OOM-killed this service ~80x/day while looking like a
// flaky endpoint from outside. authMode lets the CI smoke check know what the
// deployed revision should answer at the root.
app.get('/health', (_req: Request, res: Response) => {
  const mem = process.memoryUsage();
  res.json({
    status: 'ok',
    authMode,
    freeCalls,
    lazyAuth,
    inFlight,
    authCacheEntries: authenticator.cache.size,
    heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
    rssMb: Math.round(mem.rss / 1024 / 1024),
    uptimeSec: Math.round(process.uptime()),
  });
});

// Protected Resource Metadata (RFC 9728), one document per MCP URL, each naming
// that URL as its `resource`. Not served when auth is off, so an `off` revision
// looks exactly like the pre-OAuth server to clients that probe for it.
if (authMode !== 'off') {
  for (const path of ['/', '/mcp', '/auth-test', '/chatgpt', '/claude']) {
    const prmPath = `/.well-known/oauth-protected-resource${path === '/' ? '' : path}`;
    app.get(prmPath, (_req: Request, res: Response) => {
      res.set('Cache-Control', 'public, max-age=300').json(authConfig.prmBody(path));
    });
  }
}

// Shown on every 401. Scripts and apps that can't run the OAuth sign-in (some
// only support dynamic client registration, which we don't offer) can send a
// user's own API key instead; see README "Apps that can't sign in".
const KEY_HINT = `Apps that cannot sign in can send an API key from a free account (${FREE_ALLOWANCE}, https://www.jobdatalake.com/register) in the X-API-Key header.`;

function rpcError(res: Response, status: number, code: number, message: string, id: unknown) {
  res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: id ?? null });
}

// Serve the Streamable HTTP endpoint at BOTH the root path and /mcp. The
// existing Claude connector (and the Claude directory listing) connect at the
// ROOT of mcp.jobdatalake.com; ChatGPT/newer clients use /mcp. Serving both
// keeps every client working. (Regression fix: an earlier version only served
// /mcp, so root returned 404 and Claude could not connect.)
//
// A client may still send an mcp-session-id it got from the old stateful
// server; stateless transports ignore it, so those clients just keep working.
// `/chatgpt` is served in every mode: with AUTH_MODE=off (the rollback) the
// ChatGPT app keeps working, just without sign-in, instead of getting a 404.
// Same for `/claude`.
const mcpPaths = authMode === 'test' ? ['/', '/mcp', '/auth-test', '/chatgpt', '/claude'] : ['/', '/mcp', '/chatgpt', '/claude'];

// The route's own path, not req.path: Express matches routes case-insensitively
// and ignores a trailing slash, so req.path could be "/MCP" or "/mcp/" and miss
// the gated set.
const handleMcp = (path: string) => async (req: Request, res: Response) => {
  const id = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? req.body.id : null;
  let apiKey = defaultKey;
  if (gated.has(path) || optional.has(path)) {
    const isOptional = optional.has(path);
    let auth;
    try {
      auth = isOptional
        ? await authenticator.authenticateOptional(req, path)
        : await authenticator.authenticate(req, path);
    } catch (err: any) {
      console.error('auth check failed:', err?.name ?? 'error');
      // Optional paths promised to work without sign-in: our bug must not 401 them.
      auth = isOptional ? { kind: 'ok' as const, apiKey: MCP_FREE_KEY } : { kind: 'unavailable' as const };
    }
    if (auth.kind === 'unauthorized') {
      res.set('WWW-Authenticate', authConfig.challenge(path, auth.invalid));
      rpcError(res, 401, -32001, auth.invalid ? `Invalid or expired token. Sign in again. ${KEY_HINT}` : `Sign in to JobDataLake to use this server. ${KEY_HINT}`, id);
      return;
    }
    if (auth.kind === 'unavailable') {
      rpcError(res, 503, -32603, 'Sign-in is temporarily unavailable. Try again shortly.', id);
      return;
    }
    apiKey = auth.apiKey;
  }

  // A signed-in user whose token fell back to the anonymous key (introspection
  // outage) must not be told to sign in. Only our access tokens (`jdlat_`) fall
  // back that way; any other header (junk, the public anonymous key) is anonymous,
  // so it can't be used to dodge FREE_CALLS=off.
  const authz = req.headers.authorization;
  // Same rule as authenticateOptional: "Bearer" ignores case, the token prefix doesn't.
  const signedIn = typeof authz === 'string' && /^bearer\s+/i.test(authz)
    && authz.replace(/^bearer\s+/i, '').trim().startsWith('jdlat_');
  const connectOnly = !freeCalls && apiKey === MCP_FREE_KEY && !signedIn;
  if (connectOnly && lazyAuth && optional.has(path) && callsTool(req.body)) {
    // Same shape as Anthropic's lazy-auth example (error + description included).
    res.set('WWW-Authenticate', `${authConfig.challenge(path, true)}, error_description="Authentication required for this tool"`);
    rpcError(res, 401, -32001, `Sign in to JobDataLake to use this tool. ${KEY_HINT}`, id);
    return;
  }
  const server = createServer(apiKey, {
    connectOnly,
    signedIn,
    connectInstructions: lazyAuth && optional.has(path) ? LAZY_INSTRUCTIONS : undefined,
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  inFlight++;
  res.on('close', () => {
    inFlight--;
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('MCP request failed:', err);
    if (!res.headersSent) {
      rpcError(res, 500, -32603, 'Internal server error', null);
    }
  }
};
for (const path of mcpPaths) app.post(path, handleMcp(path));

// No sessions means no server->client stream to open (GET) and nothing to
// terminate (DELETE). 405 is the spec's answer for both.
const methodNotAllowed = (_req: Request, res: Response) => {
  res.status(405).set('Allow', 'POST').json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed.' },
    id: null,
  });
};
app.get(mcpPaths, methodNotAllowed);
app.delete(mcpPaths, methodNotAllowed);

// --- Legacy SSE transport: retired 2026-11-28 --------------------------------
// The Claude connector never used it (Cloud Run logs, 7 days: ~16 requests to
// /sse from scripts vs 2,752 Claude POSTs to / in one day), and it could not
// carry the OAuth gate cleanly. 410 tells scripts where to go instead.
const gone = (_req: Request, res: Response) => {
  res.status(410).json({
    error: 'gone',
    message: 'The SSE transport is retired. Use Streamable HTTP (POST) at the URL below.',
    url: `${authConfig.baseUrl}/`,
  });
};
app.all(['/sse', '/messages'], gone);

const port = parseInt(process.env.PORT || '8080', 10);
app.listen(port, () => {
  console.log(`JobDataLake MCP server (Streamable HTTP) listening on :${port}, AUTH_MODE=${authMode}`);
});
