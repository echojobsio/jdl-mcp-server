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

// Returned to the AI as the tool error, so it is written for the user: what
// happened, what it costs, where to go. Prices: dashboard/billing (2026-11-29).
export const OUT_OF_CREDITS_MESSAGE =
  'This JobDataLake account is out of credits, so the search did not run. ' +
  'Each job search uses 1 credit. To keep searching, buy more credits at ' +
  `${BILLING_URL} (packs start at $50 for 100,000 credits). ` +
  'Please pass this on to the user with the link.';

// Claude's one-click "Add custom connector" link (claude.com/docs/connectors/
// building/directory-vs-custom). It opens the dialog prefilled with our
// sign-in address, /claude; the user clicks Add and signs in, and from then on
// every call runs on their own account's key. Why: the directory listing says
// "No sign-in required", so a directory install can never sign in (2026-12-11).
export const CLAUDE_CONNECT_URL =
  'https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=JobDataLake&connectorUrl=' +
  encodeURIComponent('https://mcp.jobdatalake.com/claude');

const CONNECT_STEPS =
  `connect a free JobDataLake account (1,000 credits included). In Claude: ${CLAUDE_CONNECT_URL} ` +
  '(click Add, then sign in). Other apps: get an API key at https://www.jobdatalake.com/register. ' +
  'Please show the user this link.';

// Shown when the shared free pool is used up for the day.
export const DAILY_LIMIT_MESSAGE = `Daily free limit reached. To keep searching, ${CONNECT_STEPS}`;

// Shown to anonymous callers when the hosted server runs with FREE_CALLS=off.
export const CONNECT_MESSAGE = `JobDataLake needs a signed-in account to search. To start, ${CONNECT_STEPS}`;

export class JDLClient {
  private apiKey: string;
  private connectOnly: boolean;

  // connectOnly: answer every call with CONNECT_MESSAGE instead of calling the
  // API (anonymous callers on the hosted server when free calls are off).
  constructor(apiKey: string, opts: { connectOnly?: boolean } = {}) {
    this.apiKey = apiKey;
    this.connectOnly = opts.connectOnly ?? false;
  }

  async request(path: string, params: Record<string, string> = {}): Promise<JDLResponse> {
    if (this.connectOnly) throw new Error(CONNECT_MESSAGE);
    const qs = new URLSearchParams(params).toString();
    const url = `${JDL_API}${path}${qs ? '?' + qs : ''}`;

    const res = await fetch(url, {
      headers: { 'X-API-Key': this.apiKey },
    });

    if (!res.ok) {
      const body = await res.text();
      if (res.status === 401) throw new Error('Invalid JDL API key. Get one at https://www.jobdatalake.com');
      if (res.status === 402) throw new Error(OUT_OF_CREDITS_MESSAGE);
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
