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

export class JDLClient {
  private apiKey: string;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  async request(path: string, params: Record<string, string> = {}): Promise<JDLResponse> {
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
          throw new Error('Daily free limit reached (500/day). Sign up free at https://www.jobdatalake.com for your own API key (1,000 credits included)');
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

  async getJob(handle: string, params: Record<string, string> = {}) {
    return this.request(`/v1/jobs/${encodeURIComponent(handle)}`, params);
  }

  async getCompany(handle: string) {
    return this.request(`/v1/companies/${encodeURIComponent(handle)}`);
  }
}
