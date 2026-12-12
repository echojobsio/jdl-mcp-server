// OAuth gate for the hosted server. Contract: jobdatalake
// docs/2026-11-28-mcp-connector-oauth-plan.md, "Appendix: build contract" -> "MCP server".
//
// The MCP server is only a resource server. Claude/ChatGPT get an access token
// (`jdlat_...`) from the authorization server in the Go API; we exchange it,
// via POST /oauth/introspect, for the signed-in user's connector API key and
// call the API with that key. The access token itself is never forwarded (MCP
// spec: no token passthrough), and neither tokens nor keys are ever logged.
import { createHash } from 'node:crypto';
import type { Request } from 'express';

export type AuthMode = 'off' | 'test' | 'optional' | 'required';
export const SCOPE = 'jobs:read';
export const AUTHORIZATION_SERVER = 'https://api.jobdatalake.com';

// Unknown values fail closed to `required`: a typo in the Cloud Run env must
// not silently leave the gate open. Undo is setting AUTH_MODE=off.
export function parseAuthMode(raw: string | undefined): { mode: AuthMode; warning?: string } {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'off') return { mode: 'off' };
  if (v === 'test' || v === 'optional' || v === 'required') return { mode: v };
  return { mode: 'required', warning: `AUTH_MODE="${raw}" is not off|test|optional|required; treating it as required` };
}

// The paths that require a credential in each mode. `/auth-test` exists only in
// `test` mode, so both clients can be tried end to end while `/` stays anonymous.
// `/chatgpt` is the ChatGPT app's URL: gated whenever auth is on, so the app can
// ship with sign-in while `/` (the current Claude listing) and `/mcp` (Codex and
// scripts) stay open until `required`. Most non-Claude clients actually use `/`:
// 2026-11-28..29 logs had ~1,450 non-Claude POSTs at `/` vs ~110 at `/mcp`.
// `/claude` is the same for Claude: the address our one-click install link
// (client.ts CLAUDE_CONNECT_URL) adds as a custom connector with sign-in, since
// the directory listing on `/` can't sign in.
export function gatedPaths(mode: AuthMode): string[] {
  if (mode === 'test') return ['/auth-test', '/chatgpt', '/claude'];
  if (mode === 'optional') return ['/chatgpt', '/claude'];
  if (mode === 'required') return ['/', '/mcp', '/chatgpt', '/claude'];
  return [];
}

// `optional`: sign-in is used when the client brings it, never demanded. A
// request with no credential gets the shared anonymous key; one with a token or a
// user key is metered on that user's key, as in `required`. Why: the Claude
// directory listing says "No sign-in required", and Claude refuses a listed
// connector whose server answers 401 ("set up as not requiring sign-in, but the
// server asked for sign-in"). `required` (2026-11-29..12-11) blocked every
// directory user that way, while `test` dropped the per-user keys of everyone
// who had signed in. Keep `optional` until the listing's authorization is OAuth.
export function optionalPaths(mode: AuthMode): string[] {
  return mode === 'optional' ? ['/', '/mcp'] : [];
}

export class AuthConfig {
  readonly baseUrl: string;
  constructor(
    readonly mode: AuthMode,
    publicBaseUrl: string,
    readonly introspectUrl: string,
    readonly introspectSecret: string | undefined,
  ) {
    this.baseUrl = publicBaseUrl.replace(/\/+$/, '');
  }

  // `/` -> "https://mcp.jobdatalake.com/" (the URL as listed in the Claude
  // directory, slash included); others -> base + path.
  resourceFor(path: string): string {
    return path === '/' ? `${this.baseUrl}/` : `${this.baseUrl}${path}`;
  }

  prmUrlFor(path: string): string {
    return `${this.baseUrl}/.well-known/oauth-protected-resource${path === '/' ? '' : path}`;
  }

  prmBody(path: string) {
    return {
      resource: this.resourceFor(path),
      authorization_servers: [AUTHORIZATION_SERVER],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ['header'],
      resource_name: 'JobDataLake',
    };
  }

  // RFC 6750 / RFC 9728 challenge. No credential -> no error code; a bad,
  // expired or wrong-audience token -> error="invalid_token", so clients refresh.
  challenge(path: string, invalid: boolean): string {
    let h = `Bearer resource_metadata="${this.prmUrlFor(path)}", scope="${SCOPE}"`;
    if (invalid) h += ', error="invalid_token"';
    return h;
  }
}

// One trailing slash is not significant ("…/" == "…"); everything else is exact.
export function normaliseResource(r: string): string {
  return r.endsWith('/') ? r.slice(0, -1) : r;
}

interface CacheEntry {
  apiKey: string;
  aud: string[];
  expMs: number;
  until: number;
}

// Bounded LRU of successful introspections, keyed by sha256(token) so the raw
// token is never held. Entries live min(60 s, token exp), so a key revoked in
// the dashboard stops working within a minute. Only positive results are
// cached; a failure is never remembered as a success.
export class IntrospectionCache {
  private map = new Map<string, CacheEntry>();
  constructor(private max = 5000, private ttlMs = 60_000) {}

  get size() { return this.map.size; }

  get(hash: string, now = Date.now()): CacheEntry | undefined {
    const e = this.map.get(hash);
    if (!e) return undefined;
    if (e.until <= now) { this.map.delete(hash); return undefined; }
    this.map.delete(hash);
    this.map.set(hash, e);
    return e;
  }

  set(hash: string, e: Omit<CacheEntry, 'until'>, now = Date.now()) {
    const until = Math.min(now + this.ttlMs, e.expMs);
    if (until <= now) return;
    this.map.delete(hash);
    this.map.set(hash, { ...e, until });
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }
}

export type AuthResult =
  | { kind: 'ok'; apiKey: string }
  | { kind: 'unauthorized'; invalid: boolean }
  | { kind: 'unavailable' };

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

let loggedIntrospectFailure = 0;
function logIntrospectProblem(msg: string) {
  // Rate-limited: one line a minute is enough to see an outage without flooding.
  const now = Date.now();
  if (now - loggedIntrospectFailure < 60_000) return;
  loggedIntrospectFailure = now;
  console.error(`introspection: ${msg}`);
}

export class Authenticator {
  readonly cache = new IntrospectionCache();
  constructor(private cfg: AuthConfig, private freeKey: string) {}

  // Resolve the credential on a gated path.
  async authenticate(req: Request, path: string): Promise<AuthResult> {
    const authz = req.headers.authorization;
    const bearer = typeof authz === 'string' && /^bearer\s+/i.test(authz)
      ? authz.replace(/^bearer\s+/i, '').trim()
      : undefined;

    if (bearer !== undefined) return this.fromBearer(bearer, path);

    // A user's own JDL API key (npm/Cursor/scripts) skips OAuth; the API meters
    // it as usual. The public anonymous key is not a credential: accepting it here
    // would let anyone skip sign-in on a gated path.
    const xKey = req.headers['x-api-key'];
    if (xKey !== undefined) {
      const k = (Array.isArray(xKey) ? xKey[0] : xKey).trim();
      if (!k.startsWith('jdl_') || k === this.freeKey) return { kind: 'unauthorized', invalid: true };
      return { kind: 'ok', apiKey: k };
    }

    if (!this.cfg.introspectSecret) return { kind: 'unavailable' };
    return { kind: 'unauthorized', invalid: false };
  }

  // Resolve the credential on an optional path. The rule: anything that is not
  // a real credential is anonymous (shared anonymous key, 200), never a 401/503 -- the
  // Claude directory refuses a "no sign-in" connector that answers 401.
  // - No header, an empty `Bearer `, or a bearer that is not one of our access
  //   tokens (`jdlat_...`) -> anonymous. A directory install never holds one.
  // - A `jdlat_` token that introspection calls expired, revoked or for another
  //   resource -> 401 invalid_token. Only a client that went through our OAuth
  //   holds one, and it refreshes on exactly this answer; falling back to the
  //   anonymous key instead would move every signed-in user onto the shared quota an
  //   hour after sign-in (access tokens live 1 h).
  // - Introspection down, unconfigured or answering garbage -> anonymous.
  // - X-API-Key with a user key -> that key; the public anonymous key, a non-JDL
  //   value, an empty value or an odd array -> anonymous (`/` ignored the
  //   header before sign-in existed).
  async authenticateOptional(req: Request, path: string): Promise<AuthResult> {
    const anonymous: AuthResult = { kind: 'ok', apiKey: this.freeKey };
    const authz = req.headers.authorization;
    const bearer = typeof authz === 'string' && /^bearer\s+/i.test(authz)
      ? authz.replace(/^bearer\s+/i, '').trim()
      : undefined;
    if (bearer !== undefined && bearer.startsWith('jdlat_')) {
      const r = await this.fromBearer(bearer, path);
      return r.kind === 'unavailable' ? anonymous : r;
    }
    const xKey = req.headers['x-api-key'];
    const raw = Array.isArray(xKey) ? xKey[0] : xKey;
    if (typeof raw === 'string') {
      const k = raw.trim();
      if (k.startsWith('jdl_') && k !== this.freeKey) return { kind: 'ok', apiKey: k };
    }
    return anonymous;
  }

  private async fromBearer(token: string, path: string): Promise<AuthResult> {
    if (!this.cfg.introspectSecret) return { kind: 'unavailable' };
    if (!token.startsWith('jdlat_')) return { kind: 'unauthorized', invalid: true };

    const want = normaliseResource(this.cfg.resourceFor(path));
    const hash = sha256(token);
    const now = Date.now();

    let entry: Omit<CacheEntry, 'until'> | undefined = this.cache.get(hash, now);
    if (!entry) {
      const r = await this.introspect(token);
      if (r.kind !== 'ok') return r;
      entry = r.entry;
      this.cache.set(hash, entry, now);
    }
    if (entry.expMs <= now) return { kind: 'unauthorized', invalid: true };
    if (!entry.aud.some((a) => normaliseResource(a) === want)) return { kind: 'unauthorized', invalid: true };
    return { kind: 'ok', apiKey: entry.apiKey };
  }

  private async introspect(token: string):
    Promise<{ kind: 'ok'; entry: Omit<CacheEntry, 'until'> } | { kind: 'unauthorized'; invalid: true } | { kind: 'unavailable' }> {
    let res: globalThis.Response;
    try {
      res = await fetch(this.cfg.introspectUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.cfg.introspectSecret}`,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({ token }).toString(),
        signal: AbortSignal.timeout(5000),
      });
    } catch (err: any) {
      logIntrospectProblem(`request failed (${err?.name ?? 'error'})`);
      return { kind: 'unavailable' };
    }
    // Not 401 to the client: a broken or misconfigured introspection endpoint
    // is our outage, and a 401 would send every client into a re-auth loop.
    if (res.status !== 200) {
      await res.body?.cancel();
      logIntrospectProblem(`status ${res.status}`);
      return { kind: 'unavailable' };
    }
    let body: any;
    try { body = await res.json(); } catch {
      logIntrospectProblem('non-JSON body');
      return { kind: 'unavailable' };
    }
    if (body?.active !== true) return { kind: 'unauthorized', invalid: true };
    if (typeof body.exp !== 'number' || !Number.isFinite(body.exp)) return { kind: 'unauthorized', invalid: true };
    const aud = typeof body.aud === 'string' ? [body.aud] : Array.isArray(body.aud) ? body.aud.filter((a: unknown) => typeof a === 'string') : [];
    if (typeof body.api_key !== 'string' || !body.api_key.startsWith('jdl_')) {
      logIntrospectProblem('active token without a usable api_key');
      return { kind: 'unavailable' };
    }
    return { kind: 'ok', entry: { apiKey: body.api_key, aud, expMs: body.exp * 1000 } };
  }
}
