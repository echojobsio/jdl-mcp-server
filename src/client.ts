// Overridable so tests can point the server at a local fake API. Read once at
// startup; production never sets it.
const JDL_API = (process.env.JDL_API_BASE_URL || 'https://api.jobdatalake.com').replace(/\/+$/, '');

export interface JDLResponse {
  data: any;
  mcpRemaining?: number;
  // Signed-in / keyed callers: about how many credits the account has left
  // after this call (API header X-Credits-Remaining; absent for internal keys).
  creditsRemaining?: number;
}

export const BILLING_URL = 'https://www.jobdatalake.com/dashboard/billing';
// Free plan allowance shown in every message. Keep in step with the API's FREE_MONTHLY_CREDITS
// (jobdatalake config); if Free changes (runbook R9 kill metric), change it here and republish npm.
export const FREE_MONTHLY_CREDITS = 100;
export const FREE_ALLOWANCE = `${FREE_MONTHLY_CREDITS} credits a month`;
export const REGISTER_URL = 'https://www.jobdatalake.com/register';

// Plan wording for the messages below: monthly plans from the 2026-12 pricing
// cutover (Free 100 credits a month; Builder, the default upgrade, $50/month for
// 100,000). The live upgrade link comes from the API's 402 body.
const FREE_PLAN = `free account, ${FREE_ALLOWANCE}`;
const UPGRADE_PLAN = 'Builder is $50/month for 100,000 credits';

// Returned to the AI as the tool error, so it is written for the user: what
// happened, what it costs, where to go. `body` is the API's 402 JSON when it
// sent one: upgrade_url (the billing page, preselecting a plan for free users),
// plan, free_topup_at (free accounts only).
// API body values are echoed to the AI, so only trusted shapes pass: links on
// our own site (else our constant), a capped message, a date that parses.
const MAX_ECHO = 300;
function ourUrl(v: unknown, fallback: string): string {
  if (typeof v !== 'string') return fallback;
  try {
    const u = new URL(v.trim());
    return u.protocol === 'https:' && u.hostname === 'www.jobdatalake.com' && !u.username && !u.password ? u.toString() : fallback;
  } catch { return fallback; }
}
function isoDay(v: unknown): string {
  if (typeof v !== 'string') return '';
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : '';
}

export function outOfCreditsMessage(body: any = {}): string {
  const url = ourUrl(body?.upgrade_url, BILLING_URL);
  const plan = typeof body?.plan === 'string' ? body.plan : '';
  const topUp = isoDay(body?.free_topup_at);
  let msg = 'This JobDataLake account is out of credits, so the search did not run. Each job search uses 1 credit. ';
  if (plan && plan !== 'free') {
    msg += `This month's plan credits are used up. To keep searching, see the plan options at ${url}. `;
  } else {
    msg += `Free accounts get ${FREE_ALLOWANCE}${topUp ? ` (the next top-up is due ${topUp})` : ''}. ` +
      `To keep searching now, upgrade at ${url} (${UPGRADE_PLAN}). `;
  }
  return msg + 'Please pass this on to the user with the link.';
}

// Claude's one-click "Add custom connector" link (claude.com/docs/connectors/
// building/directory-vs-custom). It opens the dialog prefilled with our
// sign-in address, /claude; the user clicks Add and signs in, and from then on
// every call runs on their own account's key. Why: the directory listing says
// "No sign-in required", so a directory install can never sign in (2026-12-11).
export const CLAUDE_CONNECT_URL =
  'https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=JobDataLake&connectorUrl=' +
  encodeURIComponent('https://mcp.jobdatalake.com/claude');

const CONNECT_STEPS =
  `connect a JobDataLake account (${FREE_PLAN}). In Claude: ${CLAUDE_CONNECT_URL} ` +
  `(click Add, then sign in). Other apps: get an API key at ${REGISTER_URL}. ` +
  'Please show the user this link.';

// Shown when the shared anonymous pool is used up for the day.
export const DAILY_LIMIT_MESSAGE = `Daily free limit reached. To keep searching, ${CONNECT_STEPS}`;

// Shown to anonymous callers when the hosted server runs with FREE_CALLS=off,
// and when the API refuses the anonymous key (401).
export const CONNECT_MESSAGE = `JobDataLake needs a signed-in account to search. To start, ${CONNECT_STEPS}`;

// stdio (npm package) without the user's own JDL_API_KEY: the package can't
// sign in, so the user has to put a key in their MCP config.
export const API_KEY_MESSAGE =
  `JobDataLake needs an API key to search. Create a free account (${FREE_ALLOWANCE}) at ` +
  `${REGISTER_URL}, copy your API key, and set it as JDL_API_KEY in this MCP server's config ` +
  '(the "env" block), then restart the app. Please show the user these steps and the link.';

// 401 from the API. The API's body may carry its own `message` and
// `signup_url` (e.g. a retired key); use them when present.
export function unauthorizedMessage(body: any = {}): string {
  let message = typeof body?.message === 'string' ? body.message.trim() : '';
  if (message.length > MAX_ECHO) message = message.slice(0, MAX_ECHO).trimEnd() + '…';
  const signup = body?.signup_url === undefined ? '' : ourUrl(body.signup_url, REGISTER_URL);
  if (message) return signup && !message.includes(signup) ? `${message} ${signup}` : message;
  if (signup) return `Sign in required. Create a free account (${FREE_ALLOWANCE}): ${signup}`;
  return `Invalid JDL API key. Create a free account (${FREE_ALLOWANCE}) and get a key at ${REGISTER_URL}`;
}

function parseJson(text: string): any {
  try { return JSON.parse(text); } catch { return {}; }
}

export class JDLClient {
  private apiKey: string;
  private connectOnly: boolean;
  private connectMessage: string;
  private anonymous: boolean;
  private signedIn: boolean;

  // connectOnly: answer every call with connectMessage (default CONNECT_MESSAGE)
  // instead of calling the API -- anonymous callers on the hosted server when
  // free calls are off, and the npm package without a key.
  // anonymous: the key is the shared anonymous key, so a 401 means "connect an
  // account", not "your key is wrong". signedIn: a signed-in user who fell back
  // to that key because introspection is down; a 401 then is our outage, and
  // they must not be told to sign in.
  constructor(apiKey: string, opts: { connectOnly?: boolean; connectMessage?: string; anonymous?: boolean; signedIn?: boolean } = {}) {
    this.apiKey = apiKey;
    this.connectOnly = opts.connectOnly ?? false;
    this.connectMessage = opts.connectMessage ?? CONNECT_MESSAGE;
    this.anonymous = opts.anonymous ?? false;
    this.signedIn = opts.signedIn ?? false;
  }

  async request(path: string, params: Record<string, string> = {}): Promise<JDLResponse> {
    if (this.connectOnly) throw new Error(this.connectMessage);
    const qs = new URLSearchParams(params).toString();
    const url = `${JDL_API}${path}${qs ? '?' + qs : ''}`;

    const res = await fetch(url, {
      headers: { 'X-API-Key': this.apiKey },
    });

    if (!res.ok) {
      const body = await res.text();
      if (res.status === 401) {
        if (this.anonymous && this.signedIn) throw new Error('JobDataLake sign-in is temporarily unavailable. Try again shortly.');
        throw new Error(this.anonymous ? CONNECT_MESSAGE : unauthorizedMessage(parseJson(body)));
      }
      if (res.status === 402) throw new Error(outOfCreditsMessage(parseJson(body)));
      if (res.status === 429) {
        // Check if it's MCP daily limit
        if (body.includes('Daily limit')) {
          throw new Error(DAILY_LIMIT_MESSAGE);
        }
        throw new Error('Rate limit exceeded. Wait a moment and try again.');
      }
      throw new Error(`JDL API error ${res.status}: ${body}`);
    }

    const mcpRemainingHeader = res.headers.get('X-MCP-Remaining');
    const mcpRemaining = mcpRemainingHeader ? parseInt(mcpRemainingHeader, 10) : undefined;

    const creditsHeader = res.headers.get('X-Credits-Remaining');
    const creditsRemaining = creditsHeader ? parseInt(creditsHeader, 10) : undefined;

    return {
      data: await res.json(),
      mcpRemaining,
      creditsRemaining: Number.isFinite(creditsRemaining) ? creditsRemaining : undefined,
    };
  }

  async searchJobs(params: Record<string, string>) {
    return this.request('/v1/jobs', params);
  }

  async getJob(handle: string) {
    return this.request(`/v1/jobs/${encodeURIComponent(handle)}`);
  }

  async getCompany(handle: string) {
    return this.request(`/v1/companies/${encodeURIComponent(handle)}`);
  }
}
