// OAuth gate tests (src/auth.ts, src/http.ts) for every AUTH_MODE.
//
// Fully local: each built server is pointed at a fake JDL API and a fake
// /oauth/introspect on 127.0.0.1, so these never touch production or spend
// quota. The contract under test is the "MCP server" section of
// jobdatalake/docs/2026-11-28-mcp-connector-oauth-plan.md (build contract).
//
// Run: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { MCP_FREE_KEY } from '../dist/server.js';
import { API_KEY_MESSAGE, CLAUDE_CONNECT_URL, CONNECT_MESSAGE } from '../dist/client.js';

const SECRET = 'test-introspect-secret';
const PUB = 'https://mcp.jobdatalake.com';
const PRM = `${PUB}/.well-known/oauth-protected-resource`;
const CHALLENGE = (prm) => `Bearer resource_metadata="${prm}", scope="jobs:read"`;
const INVALID = (prm) => `${CHALLENGE(prm)}, error="invalid_token"`;

const nowSec = () => Math.floor(Date.now() / 1000);
const TOKENS = {
  jdlat_root: { aud: `${PUB}/`, api_key: 'jdl_user_root' },
  jdlat_root_noslash: { aud: PUB, api_key: 'jdl_user_noslash' },
  jdlat_mcp: { aud: `${PUB}/mcp`, api_key: 'jdl_user_mcp' },
  jdlat_authtest: { aud: `${PUB}/auth-test`, api_key: 'jdl_user_authtest' },
  jdlat_chatgpt: { aud: `${PUB}/chatgpt`, api_key: 'jdl_user_chatgpt' },
  jdlat_claude: { aud: `${PUB}/claude`, api_key: 'jdl_user_claude' },
  jdlat_low: { aud: `${PUB}/chatgpt`, api_key: 'jdl_user_low' },
  jdlat_broke: { aud: `${PUB}/chatgpt`, api_key: 'jdl_user_broke' },
  jdlat_array_aud: { aud: ['https://elsewhere.example', `${PUB}/`], api_key: 'jdl_user_array' },
  jdlat_expired: { aud: `${PUB}/`, api_key: 'jdl_user_expired', exp: () => nowSec() - 10 },
};

// --- fakes -------------------------------------------------------------------

const introspectCalls = []; // { auth, token }
const apiCalls = [];        // { path, key, authorization }

function listen(srv) {
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)));
}

const introspectServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const token = new URLSearchParams(body).get('token');
    introspectCalls.push({ auth: req.headers.authorization, token, ct: req.headers['content-type'] });
    if (req.method !== 'POST' || req.url !== '/oauth/introspect') { res.writeHead(404).end(); return; }
    if (req.headers.authorization !== `Bearer ${SECRET}`) { res.writeHead(401).end('{}'); return; }
    const t = TOKENS[token];
    res.setHeader('content-type', 'application/json');
    if (!t) { res.end(JSON.stringify({ active: false })); return; }
    res.end(JSON.stringify({
      active: true, user_id: 'u1', client_id: 'https://claude.ai/oauth/client.json',
      aud: t.aud, scope: 'jobs:read', exp: t.exp ? t.exp() : nowSec() + 3600, api_key: t.api_key,
    }));
  });
});

const apiServer = http.createServer((req, res) => {
  const key = req.headers['x-api-key'];
  apiCalls.push({ path: req.url, key, authorization: req.headers.authorization });
  res.setHeader('content-type', 'application/json');
  if (key === MCP_FREE_KEY && req.url.includes('EXHAUSTED')) { res.writeHead(429).end('{"error":"Daily limit reached"}'); return; }
  if (key === MCP_FREE_KEY) res.setHeader('X-MCP-Remaining', '499');
  if (key === 'jdl_user_chatgpt') res.setHeader('X-Credits-Remaining', '900');
  if (key === 'jdl_user_low') res.setHeader('X-Credits-Remaining', '12');
  if (key === 'jdl_user_broke') { res.writeHead(402).end('{"error":"insufficient credits"}'); return; }
  // The API's PRICING_V2 bodies (jobdatalake spec §3 B3): 402 with upgrade_url,
  // 401 with message + signup_url (e.g. the retired anonymous key).
  if (key === 'jdl_user_v2free') {
    res.writeHead(402).end(JSON.stringify({ error: 'insufficient credits', credits_remaining: 0, plan: 'free',
      upgrade_url: 'https://www.jobdatalake.com/dashboard/billing?plan=builder', free_topup_at: '2027-01-09T00:00:00Z' }));
    return;
  }
  if (key === 'jdl_user_v2paid') {
    res.writeHead(402).end(JSON.stringify({ error: 'insufficient credits', credits_remaining: 0, plan: 'builder',
      upgrade_url: 'https://www.jobdatalake.com/dashboard/billing' }));
    return;
  }
  if (key === 'jdl_user_retired') {
    res.writeHead(401).end(JSON.stringify({ error: 'sign in required', signup_url: 'https://www.jobdatalake.com/register',
      message: 'Create a free account for 100 credits a month: jobdatalake.com/register' }));
    return;
  }
  if (key === 'jdl_user_v2garbage') {
    res.writeHead(402).end(JSON.stringify({ error: 'insufficient credits', plan: 'free',
      upgrade_url: 'https://evil.example/pay', free_topup_at: 'not-a-date' }));
    return;
  }
  if (key === 'jdl_user_v2lookalike') {
    res.writeHead(402).end(JSON.stringify({ error: 'insufficient credits', plan: 'free',
      upgrade_url: 'https://www.jobdatalake.com.evil.example/x', free_topup_at: 42 }));
    return;
  }
  if (key === 'jdl_user_garbage401') {
    res.writeHead(401).end(JSON.stringify({ error: 'x', message: 'A'.repeat(1000), signup_url: 'javascript:alert(1)' }));
    return;
  }
  if (key === 'jdl_user_bad') { res.writeHead(401).end('{"error":"invalid api key"}'); return; }
  if (key === MCP_FREE_KEY && req.url.includes('RETIRED')) {
    res.writeHead(401).end(JSON.stringify({ error: 'sign in required', signup_url: 'https://www.jobdatalake.com/register',
      message: 'Create a free account for 100 credits a month: jobdatalake.com/register' }));
    return;
  }
  if (req.url.startsWith('/v1/jobs')) {
    res.end(JSON.stringify({ found: 1, jobs: [{ title: 'Fake Engineer', company_name: 'Acme', job_handle: 'acme-fake-engineer-1' }] }));
    return;
  }
  res.writeHead(404).end('{"error":"not found"}');
});

// --- servers under test ------------------------------------------------------

async function freePort() {
  const s = net.createServer();
  const port = await listen(s);
  await new Promise((r) => s.close(r));
  return port;
}

const procs = [];
// freePort() closes its probe socket before the child binds, so with a dozen
// servers starting at once two can race for one port (EADDRINUSE). A child
// that exits during startup is retried on a fresh port.
async function startMcp(env) {
  let lastErr = '';
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = await freePort();
    const proc = spawn('node', ['dist/http.js'], {
      env: {
        PATH: process.env.PATH,
        PORT: String(port),
        JDL_API_KEY: '',
        ...env,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    let exited = false;
    proc.stderr.on('data', (c) => { stderr += c; });
    proc.on('exit', () => { exited = true; });
    procs.push(proc);
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100 && !exited; i++) {
      try { if ((await fetch(`${base}/health`)).ok) return { base, stderr: () => stderr }; } catch { /* starting */ }
      await sleep(100);
    }
    lastErr = stderr;
    proc.kill();
  }
  throw new Error(`server (${JSON.stringify(env)}) did not start: ${lastErr}`);
}

let OFF, TEST, REQ, NOSECRET, DEADINTRO, BADSECRET, OPT, OPTDEAD, OPTOWNER, OPTNOSECRET, OPTNOFREE, OPTNOFREEDEAD, LAZY, LAZYFREE, LAZYDEAD;

before(async () => {
  const introPort = await listen(introspectServer);
  const apiPort = await listen(apiServer);
  const common = {
    JDL_API_BASE_URL: `http://127.0.0.1:${apiPort}`,
    OAUTH_INTROSPECT_URL: `http://127.0.0.1:${introPort}/oauth/introspect`,
    MCP_INTROSPECT_SECRET: SECRET,
  };
  const deadPort = await freePort();
  [OFF, TEST, REQ, NOSECRET, DEADINTRO, BADSECRET, OPT, OPTDEAD, OPTOWNER, OPTNOSECRET, OPTNOFREE, OPTNOFREEDEAD, LAZY, LAZYFREE, LAZYDEAD] = await Promise.all([
    startMcp({ ...common, AUTH_MODE: 'off' }),
    startMcp({ ...common, AUTH_MODE: 'test' }),
    startMcp({ ...common, AUTH_MODE: 'required' }),
    startMcp({ ...common, AUTH_MODE: 'required', MCP_INTROSPECT_SECRET: '' }),
    startMcp({ ...common, AUTH_MODE: 'required', OAUTH_INTROSPECT_URL: `http://127.0.0.1:${deadPort}/oauth/introspect` }),
    startMcp({ ...common, AUTH_MODE: 'required', MCP_INTROSPECT_SECRET: 'wrong-secret' }),
    startMcp({ ...common, AUTH_MODE: 'optional' }),
    startMcp({ ...common, AUTH_MODE: 'optional', OAUTH_INTROSPECT_URL: `http://127.0.0.1:${deadPort}/oauth/introspect` }),
    startMcp({ ...common, AUTH_MODE: 'optional', JDL_API_KEY: 'jdl_owner_key' }),
    startMcp({ ...common, AUTH_MODE: 'optional', MCP_INTROSPECT_SECRET: '' }),
    startMcp({ ...common, AUTH_MODE: 'optional', FREE_CALLS: 'off' }),
    startMcp({ ...common, AUTH_MODE: 'optional', FREE_CALLS: 'off', OAUTH_INTROSPECT_URL: `http://127.0.0.1:${deadPort}/oauth/introspect` }),
    startMcp({ ...common, AUTH_MODE: 'optional', FREE_CALLS: 'off', LAZY_AUTH: 'on' }),
    startMcp({ ...common, AUTH_MODE: 'optional', LAZY_AUTH: 'on' }),
    startMcp({ ...common, AUTH_MODE: 'optional', FREE_CALLS: 'off', LAZY_AUTH: 'on', OAUTH_INTROSPECT_URL: `http://127.0.0.1:${deadPort}/oauth/introspect` }),
  ]);
});

after(() => {
  for (const p of procs) p.kill();
  introspectServer.close();
  apiServer.close();
});

// --- client helpers ----------------------------------------------------------

const INIT = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'auth-test', version: '1' } },
};
const LIST = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };
const SEARCH = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_jobs', arguments: { query: 'engineer', per_page: 1 } } };

async function rpc(base, path, payload, headers = {}) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let json = null;
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
    for (const line of text.split('\n')) {
      if (line.startsWith('data:')) { try { json = JSON.parse(line.slice(5).trim()); break; } catch { /* next */ } }
    }
  } else if (text) {
    try { json = JSON.parse(text); } catch { /* leave null */ }
  }
  return { status: res.status, www: res.headers.get('www-authenticate'), json };
}

const bearer = (t) => ({ authorization: `Bearer ${t}` });
const lastApiKey = () => apiCalls.at(-1)?.key;
const toolText = (r) => r.json?.result?.content?.[0]?.text ?? '';

// --- AUTH_MODE=off: the pre-OAuth server, unchanged ---------------------------

test('off: / and /mcp answer anonymous initialize, no challenge', async () => {
  for (const path of ['/', '/mcp']) {
    const r = await rpc(OFF.base, path, INIT);
    assert.equal(r.status, 200, path);
    assert.equal(r.json?.result?.serverInfo?.name, 'jobdatalake');
    assert.equal(r.www, null);
  }
});

test('off: tool calls use the free key and show the banner; credentials are ignored', async () => {
  const before = introspectCalls.length;
  const r = await rpc(OFF.base, '/', SEARCH, { ...bearer('jdlat_root'), 'x-api-key': 'jdl_own_key' });
  assert.equal(r.status, 200);
  assert.equal(lastApiKey(), MCP_FREE_KEY);
  assert.match(toolText(r), /^📊 499 free calls left today without an account\n\nFound 1 jobs/);
  assert.doesNotMatch(toolText(r), /\b500\b|no signup/i, 'no fixed free allowance is promised');
  assert.equal(introspectCalls.length, before, 'off mode must not introspect');
});

test('off: no protected-resource metadata and no /auth-test', async () => {
  for (const p of ['', '/mcp', '/auth-test']) {
    assert.equal((await fetch(`${OFF.base}/.well-known/oauth-protected-resource${p}`)).status, 404);
  }
  assert.equal((await rpc(OFF.base, '/auth-test', INIT)).status, 404);
  assert.equal((await (await fetch(`${OFF.base}/health`)).json()).authMode, 'off');
});

// --- protected resource metadata ------------------------------------------------

test('PRM bodies: one per MCP URL, resource equals that URL', async () => {
  for (const [p, resource] of [['', `${PUB}/`], ['/mcp', `${PUB}/mcp`], ['/auth-test', `${PUB}/auth-test`], ['/chatgpt', `${PUB}/chatgpt`]]) {
    for (const srv of [TEST, REQ]) {
      const r = await fetch(`${srv.base}/.well-known/oauth-protected-resource${p}`);
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), {
        resource,
        authorization_servers: ['https://api.jobdatalake.com'],
        scopes_supported: ['jobs:read'],
        bearer_methods_supported: ['header'],
        resource_name: 'JobDataLake',
      });
    }
  }
});

// --- AUTH_MODE=test -----------------------------------------------------------

test('test: / and /mcp stay anonymous', async () => {
  for (const path of ['/', '/mcp']) {
    const r = await rpc(TEST.base, path, SEARCH);
    assert.equal(r.status, 200, path);
    assert.equal(lastApiKey(), MCP_FREE_KEY);
  }
});

test('test: /auth-test is gated with the exact challenge', async () => {
  const r = await rpc(TEST.base, '/auth-test', INIT);
  assert.equal(r.status, 401);
  assert.equal(r.www, CHALLENGE(`${PRM}/auth-test`));
  assert.equal(r.json?.jsonrpc, '2.0');
  assert.equal(r.json?.id, 1);
  assert.ok(r.json?.error?.message);
});

test('test: a token for /auth-test reaches the API with the user key', async () => {
  const r = await rpc(TEST.base, '/auth-test', SEARCH, bearer('jdlat_authtest'));
  assert.equal(r.status, 200);
  assert.equal(lastApiKey(), 'jdl_user_authtest');
  assert.match(toolText(r), /^Found 1 jobs/, 'no free banner for a signed-in user');
});

test('test: a token for / is rejected at /auth-test (audience)', async () => {
  const r = await rpc(TEST.base, '/auth-test', INIT, bearer('jdlat_root'));
  assert.equal(r.status, 401);
  assert.equal(r.www, INVALID(`${PRM}/auth-test`));
});

test('test: /chatgpt is gated while / and /mcp stay open', async () => {
  const r = await rpc(TEST.base, '/chatgpt', INIT);
  assert.equal(r.status, 401);
  assert.equal(r.www, CHALLENGE(`${PRM}/chatgpt`));
  const ok = await rpc(TEST.base, '/chatgpt', SEARCH, bearer('jdlat_chatgpt'));
  assert.equal(ok.status, 200);
  assert.equal(lastApiKey(), 'jdl_user_chatgpt');
  const wrong = await rpc(TEST.base, '/chatgpt', INIT, bearer('jdlat_mcp'));
  assert.equal(wrong.status, 401, 'a token for /mcp is not valid at /chatgpt');
});

test('off: /chatgpt is served without sign-in (rollback keeps the app working)', async () => {
  const r = await rpc(OFF.base, '/chatgpt', SEARCH);
  assert.equal(r.status, 200);
  assert.equal(lastApiKey(), MCP_FREE_KEY);
});

test('signed in, plenty of credits: no banner', async () => {
  const r = await rpc(TEST.base, '/chatgpt', SEARCH, bearer('jdlat_chatgpt'));
  assert.match(toolText(r), /^Found 1 jobs/);
});

test('signed in, low credits: warning banner with the billing link', async () => {
  const r = await rpc(TEST.base, '/chatgpt', SEARCH, bearer('jdlat_low'));
  assert.equal(r.status, 200);
  const text = toolText(r);
  assert.match(text, /^⚠️ About 12 JobDataLake credits left on this account\. Manage your plan or upgrade at https:\/\/www\.jobdatalake\.com\/dashboard\/billing\n\n/);
  assert.doesNotMatch(text, /Builder is/, 'no Builder pitch: the user may already be on a paid plan');
  assert.match(text, /\n\nFound 1 jobs/, 'banner is separated from the results');
});

test('signed in, out of credits: tool error says what happened, cost and where to pay', async () => {
  const r = await rpc(TEST.base, '/chatgpt', SEARCH, bearer('jdlat_broke'));
  assert.equal(r.status, 200);
  const result = r.json?.result;
  assert.equal(result?.isError, true);
  const text = result.content[0].text;
  assert.match(text, /out of credits, so the search did not run/);
  assert.match(text, /1 credit/);
  assert.match(text, /https:\/\/www\.jobdatalake\.com\/dashboard\/billing/);
  assert.match(text, /Free accounts get 100 credits a month\./);
  assert.match(text, /Builder is \$50\/month for 100,000 credits/);
  assert.doesNotMatch(text, /packs?\b|1,000 credits/);
});

test('out of credits (PRICING_V2 body): uses upgrade_url and the free top-up date', async () => {
  const r = await rpc(OPT.base, '/', SEARCH, { 'x-api-key': 'jdl_user_v2free' });
  assert.equal(r.status, 200);
  assert.equal(r.json?.result?.isError, true);
  const text = toolText(r);
  assert.ok(text.includes('https://www.jobdatalake.com/dashboard/billing?plan=builder'), text);
  assert.match(text, /next top-up is due 2027-01-09/);
  assert.match(text, /Builder is \$50\/month for 100,000 credits/);
});

test('out of credits on a paid plan: no "free accounts" wording, links the billing page', async () => {
  const r = await rpc(OPT.base, '/', SEARCH, { 'x-api-key': 'jdl_user_v2paid' });
  const text = toolText(r);
  assert.equal(r.json?.result?.isError, true);
  assert.match(text, /plan credits are used up/);
  assert.ok(text.includes('https://www.jobdatalake.com/dashboard/billing.'), text);
  assert.doesNotMatch(text, /Free accounts/);
});

test('401 with a body: the API message and signup_url are passed through', async () => {
  const r = await rpc(OPT.base, '/', SEARCH, { 'x-api-key': 'jdl_user_retired' });
  assert.equal(r.json?.result?.isError, true);
  assert.equal(toolText(r), 'Error: Create a free account for 100 credits a month: jobdatalake.com/register https://www.jobdatalake.com/register');
});

test('402 garbage values: foreign or look-alike links fall back to our billing page; bad dates are omitted', async () => {
  for (const k of ['jdl_user_v2garbage', 'jdl_user_v2lookalike']) {
    const text = toolText(await rpc(OPT.base, '/', SEARCH, { 'x-api-key': k }));
    assert.ok(text.includes('upgrade at https://www.jobdatalake.com/dashboard/billing ('), `${k}: ${text}`);
    assert.doesNotMatch(text, /evil|top-up is due|Invalid Date|not-a-date/, k);
  }
});

test('401 garbage values: message capped at 300 chars, foreign signup_url replaced by ours', async () => {
  const text = toolText(await rpc(OPT.base, '/', SEARCH, { 'x-api-key': 'jdl_user_garbage401' }));
  assert.ok(text.length < 400, `length ${text.length}`);
  assert.ok(text.includes('A'.repeat(300) + '…'));
  assert.ok(!text.includes('A'.repeat(301)));
  assert.doesNotMatch(text, /javascript:/);
  assert.ok(text.endsWith(' https://www.jobdatalake.com/register'), text.slice(-80));
});

test('401 without a message: invalid key, with the free plan and register link', async () => {
  const r = await rpc(OPT.base, '/', SEARCH, { 'x-api-key': 'jdl_user_bad' });
  assert.equal(r.json?.result?.isError, true);
  assert.match(toolText(r), /^Error: Invalid JDL API key\. Create a free account \(100 credits a month\) and get a key at https:\/\/www\.jobdatalake\.com\/register$/);
});

test('anonymous key refused by the API (401): the connect message, with the Claude link', async () => {
  const retired = { ...SEARCH, params: { ...SEARCH.params, arguments: { query: 'RETIRED', per_page: 1 } } };
  const r = await rpc(OPT.base, '/', retired);
  assert.equal(r.status, 200, 'never a transport 401 at / (the Claude directory refuses connectors that 401)');
  assert.equal(r.json?.result?.isError, true);
  assert.equal(toolText(r), `Error: ${CONNECT_MESSAGE}`);
  assert.ok(toolText(r).includes(CLAUDE_CONNECT_URL));
});

test('introspection down + anonymous key refused: a signed-in user is not told to sign in', async () => {
  const retired = { ...SEARCH, params: { ...SEARCH.params, arguments: { query: 'RETIRED', per_page: 1 } } };
  const r = await rpc(OPTDEAD.base, '/', retired, bearer('jdlat_root'));
  assert.equal(r.status, 200);
  assert.equal(lastApiKey(), MCP_FREE_KEY);
  assert.match(toolText(r), /temporarily unavailable/);
  assert.ok(!toolText(r).includes(CLAUDE_CONNECT_URL));
});

test('connect and daily-limit copy: plan wording, no fixed free allowance', () => {
  assert.match(CONNECT_MESSAGE, /free account, 100 credits a month/);
  assert.ok(CONNECT_MESSAGE.includes(CLAUDE_CONNECT_URL));
  for (const m of [CONNECT_MESSAGE, API_KEY_MESSAGE]) {
    assert.doesNotMatch(m, /\b500\b|1,000 credits|packs?\b|no signup/i, m);
  }
});

// --- AUTH_MODE=required -------------------------------------------------------

test('required: no credential -> 401 with the exact challenge per path', async () => {
  for (const [path, prm] of [['/', PRM], ['/mcp', `${PRM}/mcp`], ['/chatgpt', `${PRM}/chatgpt`]]) {
    for (const payload of [INIT, LIST, SEARCH]) {
      const r = await rpc(REQ.base, path, payload);
      assert.equal(r.status, 401, `${path} ${payload.method}`);
      assert.equal(r.www, CHALLENGE(prm));
      assert.equal(r.json?.error?.code, -32001);
      assert.match(r.json?.error?.message, /X-API-Key/, 'the 401 tells clients that cannot sign in what to do');
      assert.match(r.json?.error?.message, /jobdatalake\.com\/register/);
    }
  }
  assert.equal((await rpc(REQ.base, '/auth-test', INIT)).status, 404, '/auth-test exists only in test mode');
});

test('required: case and trailing-slash variants cannot skip the gate', async () => {
  for (const path of ['/MCP', '/mcp/', '/Mcp']) {
    const r = await rpc(REQ.base, path, INIT);
    assert.ok(r.status === 401 || r.status === 404, `${path} returned ${r.status}`);
  }
});

test('required: valid token -> tool call reaches the API with the introspected key', async () => {
  const beforeIntro = introspectCalls.length;
  const r = await rpc(REQ.base, '/', SEARCH, bearer('jdlat_root'));
  assert.equal(r.status, 200);
  assert.equal(r.json?.result?.isError, undefined);
  assert.match(toolText(r), /^Found 1 jobs/);
  const call = apiCalls.at(-1);
  assert.equal(call.key, 'jdl_user_root');
  assert.equal(call.authorization, undefined, 'the access token must never be forwarded to the API');
  const intro = introspectCalls.at(-1);
  assert.equal(intro.auth, `Bearer ${SECRET}`);
  assert.equal(intro.token, 'jdlat_root');
  assert.equal(intro.ct, 'application/x-www-form-urlencoded');
  assert.equal(introspectCalls.length, beforeIntro + 1);
});

test('required: introspection result is cached (keyed by token hash)', async () => {
  await rpc(REQ.base, '/', SEARCH, bearer('jdlat_root'));
  const n = introspectCalls.length;
  for (let i = 0; i < 3; i++) {
    const r = await rpc(REQ.base, '/', LIST, bearer('jdlat_root'));
    assert.equal(r.status, 200);
  }
  assert.equal(introspectCalls.length, n, 'repeat calls within 60 s must hit the cache');
});

test('required: initialize instructions reflect the signed-in key, not the free tier', async () => {
  const r = await rpc(REQ.base, '/', INIT, bearer('jdlat_root'));
  const ins = r.json?.result?.instructions ?? '';
  assert.match(ins, /billed to the signed-in JobDataLake account/);
  assert.doesNotMatch(ins, /1,080,000|updated hourly|no signup/i);
});

test('required: /mcp accepts its own audience and rejects the root one', async () => {
  assert.equal((await rpc(REQ.base, '/mcp', SEARCH, bearer('jdlat_mcp'))).status, 200);
  assert.equal(lastApiKey(), 'jdl_user_mcp');
  const wrong = await rpc(REQ.base, '/mcp', INIT, bearer('jdlat_root'));
  assert.equal(wrong.status, 401);
  assert.equal(wrong.www, INVALID(`${PRM}/mcp`));
  const wrong2 = await rpc(REQ.base, '/', INIT, bearer('jdlat_mcp'));
  assert.equal(wrong2.status, 401);
  assert.equal(wrong2.www, INVALID(PRM));
});

test('required: audience comparison normalises one trailing slash and accepts an aud array', async () => {
  assert.equal((await rpc(REQ.base, '/', SEARCH, bearer('jdlat_root_noslash'))).status, 200);
  assert.equal(lastApiKey(), 'jdl_user_noslash');
  assert.equal((await rpc(REQ.base, '/', SEARCH, bearer('jdlat_array_aud'))).status, 200);
  assert.equal(lastApiKey(), 'jdl_user_array');
});

test('required: inactive, expired and malformed tokens -> 401 invalid_token', async () => {
  for (const t of ['jdlat_unknown_or_revoked', 'jdlat_expired', 'not-a-jdl-token']) {
    const r = await rpc(REQ.base, '/', INIT, bearer(t));
    assert.equal(r.status, 401, t);
    assert.equal(r.www, INVALID(PRM), t);
  }
  assert.ok(!introspectCalls.some((c) => c.token === 'not-a-jdl-token'), 'non-jdlat tokens are rejected without introspection');
});

test('required: X-API-Key with a user key is used directly, no introspection', async () => {
  const n = introspectCalls.length;
  const r = await rpc(REQ.base, '/mcp', SEARCH, { 'x-api-key': 'jdl_own_key' });
  assert.equal(r.status, 200);
  assert.equal(lastApiKey(), 'jdl_own_key');
  assert.equal(introspectCalls.length, n);
});

test('required: the public free key and non-JDL keys are not credentials', async () => {
  for (const k of [MCP_FREE_KEY, 'sk-something-else']) {
    const r = await rpc(REQ.base, '/', INIT, { 'x-api-key': k });
    assert.equal(r.status, 401);
    assert.equal(r.www, INVALID(PRM));
  }
});

test('required: tools/list carries title and _meta.securitySchemes', async () => {
  const r = await rpc(REQ.base, '/', LIST, bearer('jdlat_root'));
  const tools = r.json?.result?.tools ?? [];
  assert.equal(tools.length, 5);
  for (const t of tools) {
    assert.ok(t.title, `${t.name}: no title`);
    assert.deepEqual(t._meta?.securitySchemes, [{ type: 'oauth2', scopes: ['jobs:read'] }]);
    assert.equal(t.annotations?.readOnlyHint, true);
  }
});

test('required: /sse and /messages are 410', async () => {
  assert.equal((await fetch(`${REQ.base}/sse`)).status, 410);
  assert.equal((await fetch(`${REQ.base}/messages`, { method: 'POST' })).status, 410);
});

test('required: nothing held after requests; cache bounded', async () => {
  for (let i = 0; i < 5; i++) {
    await rpc(REQ.base, '/', LIST, bearer('jdlat_root'));
    await rpc(REQ.base, '/', LIST);
  }
  await sleep(50);
  const h = await (await fetch(`${REQ.base}/health`)).json();
  assert.equal(h.authMode, 'required');
  assert.equal(h.inFlight, 0);
  assert.ok(h.authCacheEntries >= 1 && h.authCacheEntries <= 5000, `cache entries: ${h.authCacheEntries}`);
});

test('no token or key ever appears in server logs', async () => {
  for (const srv of [OFF, TEST, REQ, NOSECRET, DEADINTRO, BADSECRET, OPT, OPTDEAD, OPTOWNER, OPTNOSECRET]) {
    const log = srv.stderr();
    assert.doesNotMatch(log, /jdlat_|jdl_user_|jdl_own_key|jdl_owner_key|test-introspect-secret|wrong-secret/);
  }
});

// --- AUTH_MODE=optional: sign-in used when brought, never demanded -------------

test('optional: no credential at / and /mcp -> 200 on the free key, no challenge', async () => {
  for (const path of ['/', '/mcp']) {
    const init = await rpc(OPT.base, path, INIT);
    assert.equal(init.status, 200, path);
    assert.equal(init.www, null, path);
    const r = await rpc(OPT.base, path, SEARCH);
    assert.equal(r.status, 200, path);
    assert.equal(lastApiKey(), MCP_FREE_KEY, path);
  }
  const h = await (await fetch(`${OPT.base}/health`)).json();
  assert.equal(h.authMode, 'optional');
});

test('optional: a valid token uses the signed-in user key at / and /mcp', async () => {
  let r = await rpc(OPT.base, '/', SEARCH, bearer('jdlat_root'));
  assert.equal(r.status, 200);
  assert.equal(lastApiKey(), 'jdl_user_root');
  r = await rpc(OPT.base, '/mcp', SEARCH, bearer('jdlat_mcp'));
  assert.equal(r.status, 200);
  assert.equal(lastApiKey(), 'jdl_user_mcp');
});

test('optional: empty, malformed or non-JDL bearers are anonymous, never 401', async () => {
  for (const h of [{ authorization: 'Bearer ' }, { authorization: 'Bearer' }, { authorization: 'bearer not-ours' }, { authorization: 'Basic abc' }, { Authorization: 'BEARER sk-other' }]) {
    const r = await rpc(OPT.base, '/', SEARCH, h);
    assert.equal(r.status, 200, JSON.stringify(h));
    assert.equal(r.www, null, JSON.stringify(h));
    assert.equal(lastApiKey(), MCP_FREE_KEY, JSON.stringify(h));
  }
});

test('optional: an operator JDL_API_KEY is never spent on anonymous traffic', async () => {
  for (const h of [{}, { authorization: 'Bearer junk' }, { 'x-api-key': '' }]) {
    const r = await rpc(OPTOWNER.base, '/', SEARCH, h);
    assert.equal(r.status, 200);
    assert.equal(lastApiKey(), MCP_FREE_KEY, JSON.stringify(h));
  }
});

test('optional: no introspection secret -> tokens fall back to anonymous, user keys still work', async () => {
  let r = await rpc(OPTNOSECRET.base, '/', SEARCH, bearer('jdlat_root'));
  assert.equal(r.status, 200);
  assert.equal(lastApiKey(), MCP_FREE_KEY);
  r = await rpc(OPTNOSECRET.base, '/mcp', SEARCH, { 'x-api-key': 'jdl_own_key' });
  assert.equal(r.status, 200);
  assert.equal(lastApiKey(), 'jdl_own_key');
});

test('optional: /chatgpt case and trailing-slash variants stay gated', async () => {
  for (const p of ['/CHATGPT', '/chatgpt/', '/ChatGPT']) {
    const r = await rpc(OPT.base, p, INIT);
    assert.equal(r.status, 401, p);
  }
});

test('optional: expired, unknown or wrong-audience tokens -> 401 invalid_token (client refreshes)', async () => {
  for (const [path, t, prm] of [['/', 'jdlat_expired', PRM], ['/', 'jdlat_unknown_or_revoked', PRM], ['/', 'jdlat_mcp', PRM], ['/mcp', 'jdlat_root', `${PRM}/mcp`]]) {
    const r = await rpc(OPT.base, path, INIT, bearer(t));
    assert.equal(r.status, 401, `${path} ${t}`);
    assert.equal(r.www, INVALID(prm), `${path} ${t}`);
  }
});

test('optional: X-API-Key user key is used; free key and non-JDL values fall back to the free key', async () => {
  let r = await rpc(OPT.base, '/', SEARCH, { 'x-api-key': 'jdl_own_key' });
  assert.equal(r.status, 200);
  assert.equal(lastApiKey(), 'jdl_own_key');
  for (const k of [MCP_FREE_KEY, 'sk-something-else']) {
    r = await rpc(OPT.base, '/', SEARCH, { 'x-api-key': k });
    assert.equal(r.status, 200, k);
    assert.equal(lastApiKey(), MCP_FREE_KEY, k);
  }
});

test('optional: /chatgpt stays gated; PRM still served for / and /mcp', async () => {
  const r = await rpc(OPT.base, '/chatgpt', INIT);
  assert.equal(r.status, 401);
  assert.equal(r.www, CHALLENGE(`${PRM}/chatgpt`));
  const ok = await rpc(OPT.base, '/chatgpt', SEARCH, bearer('jdlat_chatgpt'));
  assert.equal(ok.status, 200);
  assert.equal(lastApiKey(), 'jdl_user_chatgpt');
  for (const p of ['', '/mcp']) {
    const res = await fetch(`${OPT.base}/.well-known/oauth-protected-resource${p}`);
    assert.equal(res.status, 200, p);
  }
  assert.equal((await rpc(OPT.base, '/auth-test', INIT)).status, 404);
});

test('optional: introspection down -> a token falls back to the free key, never 401/503', async () => {
  const r = await rpc(OPTDEAD.base, '/', SEARCH, bearer('jdlat_root'));
  assert.equal(r.status, 200);
  assert.equal(r.www, null);
  assert.equal(lastApiKey(), MCP_FREE_KEY);
});

// --- fail closed ----------------------------------------------------------------

test('required without MCP_INTROSPECT_SECRET: gated paths 503, X-API-Key still works, logged once', async () => {
  for (const headers of [{}, bearer('jdlat_root')]) {
    const r = await rpc(NOSECRET.base, '/', INIT, headers);
    assert.equal(r.status, 503);
  }
  assert.equal((await rpc(NOSECRET.base, '/', SEARCH, { 'x-api-key': 'jdl_own_key' })).status, 200);
  assert.equal(lastApiKey(), 'jdl_own_key');
  assert.equal(NOSECRET.stderr().match(/MCP_INTROSPECT_SECRET is unset/g)?.length, 1);
});

test('introspection unreachable or refusing our secret -> 503, never 401', async () => {
  for (const srv of [DEADINTRO, BADSECRET]) {
    const r = await rpc(srv.base, '/', INIT, bearer('jdlat_root'));
    assert.equal(r.status, 503);
    assert.equal(r.www, null);
  }
});

test('serves the OpenAI domain-verification token as bare plain text', async () => {
  const r = await fetch(`${OFF.base}/.well-known/openai-apps-challenge`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /^text\/plain/);
  assert.equal(await r.text(), 'GvEpMs-3M8ufAK6IKMZNpRWU6pcMsIq__Drey8r5j-I');
});

// --- /claude: the sign-in address behind the one-click install link -----------

test('connect link: prefilled Claude dialog for /claude', () => {
  const u = new URL(CLAUDE_CONNECT_URL);
  assert.equal(u.origin + u.pathname, 'https://claude.ai/customize/connectors');
  assert.equal(u.searchParams.get('modal'), 'add-custom-connector');
  assert.equal(u.searchParams.get('connectorName'), 'JobDataLake');
  assert.equal(u.searchParams.get('connectorUrl'), `${PUB}/claude`);
});

test('/claude is gated in test, optional and required; served open when off', async () => {
  for (const srv of [TEST, OPT, REQ]) {
    const r = await rpc(srv.base, '/claude', INIT);
    assert.equal(r.status, 401);
    assert.equal(r.www, CHALLENGE(`${PRM}/claude`));
    const prm = await (await fetch(`${srv.base}/.well-known/oauth-protected-resource/claude`)).json();
    assert.equal(prm.resource, `${PUB}/claude`);
  }
  assert.equal((await rpc(OFF.base, '/claude', SEARCH)).status, 200);
});

test('/claude: a /claude token searches on the user key; other audiences are rejected', async () => {
  const ok = await rpc(OPT.base, '/claude', SEARCH, bearer('jdlat_claude'));
  assert.equal(ok.status, 200);
  assert.equal(lastApiKey(), 'jdl_user_claude');
  assert.equal((await rpc(OPT.base, '/claude', INIT, bearer('jdlat_root'))).status, 401);
  assert.equal((await rpc(OPT.base, '/claude', INIT, bearer('jdlat_chatgpt'))).status, 401);
  assert.equal((await rpc(OPT.base, '/claude', INIT, { 'x-api-key': MCP_FREE_KEY })).status, 401, 'the free key is not a credential');
});

test('daily limit: the tool reply carries the one-click connect link', async () => {
  const exhausted = { ...SEARCH, params: { ...SEARCH.params, arguments: { query: 'EXHAUSTED', per_page: 1 } } };
  const r = await rpc(OPT.base, '/', exhausted);
  assert.equal(r.status, 200);
  assert.ok(r.json?.result?.isError);
  assert.match(toolText(r), /^Error: Daily free limit reached/);
  assert.ok(toolText(r).includes(CLAUDE_CONNECT_URL));
  assert.match(toolText(r), /free account, 100 credits a month/);
});

test('FREE_CALLS=off: anonymous calls get the connect message and never reach the API', async () => {
  assert.equal((await (await fetch(`${OPTNOFREE.base}/health`)).json()).freeCalls, false);
  const before = apiCalls.length;
  const r = await rpc(OPTNOFREE.base, '/', SEARCH);
  assert.equal(r.status, 200, 'initialize/tools still answer, so the directory connector stays connected');
  assert.ok(toolText(r).includes(CLAUDE_CONNECT_URL));
  assert.equal(apiCalls.length, before);
  const own = await rpc(OPTNOFREE.base, '/', SEARCH, bearer('jdlat_root'));
  assert.equal(own.status, 200);
  assert.equal(lastApiKey(), 'jdl_user_root', 'signed-in users are unaffected');
  assert.equal((await rpc(OPTNOFREE.base, '/', INIT)).status, 200);
});

test('FREE_CALLS=off + introspection down: a signed-in user is not told to sign in', async () => {
  const r = await rpc(OPTNOFREEDEAD.base, '/', SEARCH, bearer('jdlat_root'));
  assert.equal(r.status, 200);
  assert.ok(!toolText(r).includes(CLAUDE_CONNECT_URL));
  assert.equal(lastApiKey(), MCP_FREE_KEY, 'falls back to the free pool as before');
});

test('FREE_CALLS=off: junk headers or the public free key do not unlock free searches', async () => {
  const before = apiCalls.length;
  for (const h of [{ authorization: 'x' }, { authorization: 'Bearer nope' }, { authorization: 'Bearer JDLAT_x' }, { 'x-api-key': 'nope' }, { 'x-api-key': MCP_FREE_KEY }]) {
    const r = await rpc(OPTNOFREE.base, '/', SEARCH, h);
    assert.equal(r.status, 200, JSON.stringify(h));
    assert.ok(toolText(r).includes(CLAUDE_CONNECT_URL), JSON.stringify(h));
  }
  assert.equal(apiCalls.length, before);
});

test('anonymous initialize instructions promise no fixed free allowance', async () => {
  for (const base of [OPT.base, OPTNOFREE.base]) {
    const ins = (await rpc(base, '/', INIT)).json?.result?.instructions ?? '';
    assert.ok(ins.length > 100, base);
    assert.doesNotMatch(ins, /\b500\b|no signup|calls\/day/i, base);
  }
  assert.match((await rpc(OPT.base, '/', INIT)).json?.result?.instructions, /free account \(100 credits a month\)/);
});

// --- stdio (npm package, dist/index.js) -----------------------------------------

// Speaks newline-delimited JSON-RPC to a spawned stdio server. Only the local
// fake API is reachable: JDL_API_BASE_URL always points at it.
async function stdioSession(env) {
  const proc = spawn('node', ['dist/index.js'], {
    env: { PATH: process.env.PATH, JDL_API_BASE_URL: `http://127.0.0.1:${apiServer.address().port}`, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  procs.push(proc);
  let buf = '';
  const waiting = new Map();
  proc.stdout.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      waiting.get(msg.id)?.(msg); waiting.delete(msg.id);
    }
  });
  const send = (payload) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`stdio timeout on ${payload.method}`)), 5000);
    waiting.set(payload.id, (m) => { clearTimeout(t); resolve(m); });
    proc.stdin.write(JSON.stringify(payload) + '\n');
  });
  const init = await send(INIT);
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return { init, send, close: () => proc.kill() };
}

test('stdio without JDL_API_KEY: tools list, every tool returns the API-key message, no API call', async () => {
  for (const key of [undefined, '', '  ', MCP_FREE_KEY]) {
    const s = await stdioSession(key === undefined ? {} : { JDL_API_KEY: key });
    try {
      assert.equal(s.init.result?.serverInfo?.name, 'jobdatalake');
      assert.doesNotMatch(s.init.result?.instructions ?? '', /\b500\b|no signup/i);
      assert.match(s.init.result?.instructions ?? '', /JDL_API_KEY/);
      assert.doesNotMatch(s.init.result?.instructions ?? '', /sign-in|sign in/i, 'stdio cannot sign in');
      const list = await s.send(LIST);
      assert.equal(list.result?.tools?.length, 5, `tools/list with key=${JSON.stringify(key)}`);
      const before = apiCalls.length;
      for (const [name, args] of [['search_jobs', { query: 'engineer' }], ['get_job', { job_id: 'x' }], ['get_company', { company: 'stripe.com' }], ['find_similar_jobs', { job_id: 'x' }], ['get_filter_options', {}]]) {
        const r = await s.send({ jsonrpc: '2.0', id: 50, method: 'tools/call', params: { name, arguments: args } });
        assert.equal(r.result?.isError, true, name);
        assert.ok(r.result.content[0].text.includes(API_KEY_MESSAGE), `${name}: ${r.result.content[0].text}`);
      }
      assert.equal(apiCalls.length, before, 'the API is never called without a key');
    } finally { s.close(); }
  }
  assert.match(API_KEY_MESSAGE, /100 credits a month/);
  assert.match(API_KEY_MESSAGE, /JDL_API_KEY/);
});

test('stdio with the user key: calls reach the API on that key', async () => {
  const s = await stdioSession({ JDL_API_KEY: 'jdl_stdio_user' });
  try {
    const r = await s.send(SEARCH);
    assert.ok(!r.result?.isError, JSON.stringify(r));
    assert.match(r.result.content[0].text, /^Found 1 jobs/);
    assert.equal(lastApiKey(), 'jdl_stdio_user');
  } finally { s.close(); }
});

// --- LAZY_AUTH=on: anonymous tool calls ask for sign-in with a real 401 --------

test('lazy: anonymous tools/call at / and /mcp -> 401 + challenge, never reaches the API', async () => {
  for (const path of ['/', '/mcp']) {
    const before = apiCalls.length;
    const r = await rpc(LAZY.base, path, SEARCH);
    assert.equal(r.status, 401, path);
    assert.equal(r.www, `Bearer resource_metadata="https://mcp.jobdatalake.com/.well-known/oauth-protected-resource${path === '/' ? '' : path}", scope="jobs:read", error="invalid_token", error_description="Authentication required for this tool"`, path);
    assert.equal(r.json?.id, 3, path);
    assert.equal(apiCalls.length, before, path);
  }
  const h = await (await fetch(`${LAZY.base}/health`)).json();
  assert.equal(h.lazyAuth, true);
});

test('lazy: initialize, tools/list and notifications stay anonymous 200/202', async () => {
  for (const path of ['/', '/mcp']) {
    for (const p of [INIT, LIST]) {
      const r = await rpc(LAZY.base, path, p);
      assert.equal(r.status, 200, `${path} ${p.method}`);
      assert.equal(r.www, null, `${path} ${p.method}`);
    }
    const n = await rpc(LAZY.base, path, { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(n.status, 202, path);
  }
});

test('lazy: a batch containing a tools/call is challenged', async () => {
  const r = await rpc(LAZY.base, '/', [LIST, SEARCH]);
  assert.equal(r.status, 401);
  assert.ok(r.www?.startsWith('Bearer resource_metadata='));
});

test('lazy: a valid token or user key still searches on that user key', async () => {
  const t = await rpc(LAZY.base, '/', SEARCH, bearer('jdlat_root'));
  assert.equal(t.status, 200);
  assert.equal(lastApiKey(), 'jdl_user_root');
  const k = await rpc(LAZY.base, '/', SEARCH, { 'x-api-key': 'jdl_own_key' });
  assert.equal(k.status, 200);
  assert.equal(lastApiKey(), 'jdl_own_key');
});

test('lazy: junk headers and the public free key are challenged too', async () => {
  for (const h of [bearer('garbage'), { 'x-api-key': MCP_FREE_KEY }, { 'x-api-key': 'not-a-key' }]) {
    const r = await rpc(LAZY.base, '/', SEARCH, h);
    assert.equal(r.status, 401, JSON.stringify(Object.keys(h)));
  }
});

test('lazy: has no effect while free calls are on; /claude unchanged', async () => {
  const r = await rpc(LAZYFREE.base, '/', SEARCH);
  assert.equal(r.status, 200);
  assert.equal(lastApiKey(), MCP_FREE_KEY);
  const c = await rpc(LAZY.base, '/claude', SEARCH);
  assert.equal(c.status, 401);
});

test('lazy off (default): FREE_CALLS=off keeps the 200 connect message', async () => {
  const r = await rpc(OPTNOFREE.base, '/', SEARCH);
  assert.equal(r.status, 200);
  assert.equal(r.www, null);
});

test('lazy: anonymous initialize tells the model to call tools (sign-in comes on the call)', async () => {
  const r = await rpc(LAZY.base, '/', INIT);
  const ins = r.json?.result?.instructions ?? '';
  assert.match(ins, /first call asks the user to sign in/);
  assert.doesNotMatch(ins, /each tool explains/);
});

test('lazy: odd JSON content types are parsed and challenged too', async () => {
  for (const ct of ['application/json-rpc; charset=utf-8', 'text/plain;application/json', 'Application/JSON']) {
    const res = await fetch(`${LAZY.base}/`, {
      method: 'POST',
      headers: { 'content-type': ct, accept: 'application/json, text/event-stream' },
      body: JSON.stringify(SEARCH),
    });
    await res.text();
    assert.notEqual(res.status, 200, ct);
    if (ct !== 'application/json-rpc; charset=utf-8') assert.equal(res.status, 401, ct);
  }
});

test('lazy: path case and trailing slash cannot skip the gate', async () => {
  for (const path of ['/MCP', '/mcp/']) {
    const r = await rpc(LAZY.base, path, SEARCH);
    assert.equal(r.status, 401, path);
  }
});

test('lazy: expired jdlat_ token -> 401 invalid_token (refresh), not the lazy challenge path', async () => {
  const r = await rpc(LAZY.base, '/', SEARCH, bearer('jdlat_expired'));
  assert.equal(r.status, 401);
  assert.match(r.www ?? '', /error="invalid_token"/);
});

test('lazy + introspection down: a signed-in user is neither challenged nor told to sign in', async () => {
  const r = await rpc(LAZYDEAD.base, '/', SEARCH, bearer('jdlat_root'));
  assert.equal(r.status, 200);
  assert.equal(r.www, null);
  assert.ok(!toolText(r).includes(CLAUDE_CONNECT_URL));
  const anon = await rpc(LAZYDEAD.base, '/', SEARCH);
  assert.equal(anon.status, 401, 'anonymous callers are still challenged during the outage');
});

test('lazy: a signed-in initialize gets the normal instructions, not the lazy ones', async () => {
  const r = await rpc(LAZY.base, '/', INIT, bearer('jdlat_root'));
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.json?.result?.instructions ?? '', /first call asks the user to sign in/);
});

test('flag off: odd JSON content types are parsed and served like application/json', async () => {
  const res = await fetch(`${OPT.base}/`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain;application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(SEARCH),
  });
  await res.text();
  assert.equal(res.status, 200);
  assert.equal(lastApiKey(), MCP_FREE_KEY);
});

test('lazy: /claude stays on its own gate (no lazy instructions, normal challenge)', async () => {
  const r = await rpc(LAZY.base, '/claude', INIT);
  assert.equal(r.status, 401);
  assert.doesNotMatch(r.www ?? '', /error_description/);
});
