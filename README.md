# JobDataLake MCP Server

Search **1,000,000+ enriched job listings** from 20,000+ companies directly from Claude, Cursor, Windsurf, or any MCP-compatible AI tool.

**Free to start.** Every search runs on a JobDataLake account. A free account (Google or email) includes 100 credits a month, and 1 credit is one job search. The hosted connector signs you in; the npm package takes your API key.

## Quick Start

1. Create a free account at [jobdatalake.com/register](https://www.jobdatalake.com/register) and copy your API key.
2. Add it to your Claude Code or Claude Desktop MCP config:

```json
{
  "mcpServers": {
    "jobdatalake": {
      "command": "npx",
      "args": ["-y", "@jobdatalake/mcp-server"],
      "env": {
        "JDL_API_KEY": "jdl_your_key_here"
      }
    }
  }
}
```

Without `JDL_API_KEY` the server still starts and lists its tools, but every tool replies with how to get a key. Then ask:

> "Find me remote senior React jobs paying over $150k"

> "Entry level data science jobs posted this week"

> "Jobs at Anthropic paying over $200k"

### Hosted connector (Claude, ChatGPT)

In Claude, use the [one-click link](https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=JobDataLake&connectorUrl=https%3A%2F%2Fmcp.jobdatalake.com%2Fclaude) (it adds `https://mcp.jobdatalake.com/claude`; click Add, then sign in). In ChatGPT, use the JobDataLake app. Searches then use your account's credits. Without a signed-in account, the tools reply with how to connect one.

### Apps that can't sign in (scripts, Codex, Cursor)

Searches on the hosted server need an account. If your client can't complete the sign-in, send your own API key ([free account at jobdatalake.com](https://www.jobdatalake.com/register), 100 credits a month) as a header:

```json
{
  "mcpServers": {
    "jobdatalake": {
      "url": "https://mcp.jobdatalake.com/mcp",
      "headers": { "X-API-Key": "jdl_your_key_here" }
    }
  }
}
```

Or run the npm package locally with `JDL_API_KEY` set (Quick Start above).

## Tools

### `search_jobs`
Search and filter jobs by keyword, skills, salary, remote type, seniority, location, date, and more.

**Filters:**
- `query` — keyword search (title, company, skills)
- `skills` — AND filter: `Python,AWS,Kubernetes` (all must match)
- `salary_min` / `salary_max` — in USD (accepts full dollars, e.g. 150000)
- `remote_type` — `fully_remote`, `hybrid`, `on_site`
- `seniority` — `Entry`, `Mid Level`, `Senior`, `Staff`, `Principal`, `Manager`, `Director`, `C Level`
- `location` — city, country, or continent (`Europe`, `Asia`, `Latin America`, `Scandinavia`, etc.)
- `countries` — ISO codes: `US,GB,DE`
- `job_function` — `eng`, `data`, `design`, `sales`, `marketing`, `product`, etc.
- `employment_type` — `full_time`, `part_time`, `contract`, `internship`
- `posted_within` — `24h`, `7d`, `30d`
- `sort_by` — `posted_at:desc`, `salary_max_usd:desc`, `salary_min_usd:asc`
- `company` — filter by domain: `stripe.com`

### `get_job`
Get full details for a specific job including description, requirements, salary, and apply link. Use the `job_handle` ID from search results.

### `get_company`
Get company profile — industry, size, funding, career page. Accepts domain (`stripe.com`) or handle.

### `get_filter_options`
Discover available filter values with job counts. Great for exploring what's in the dataset.

### `find_similar_jobs`
Find jobs similar to a given listing using AI vector similarity. Available for remote + tech jobs.

## Pricing

Every call uses your account's credits, whether you sign in (hosted connector) or send an API key (npm package, scripts). 1 credit = 1 job search.

- Free: 100 credits a month
- Builder: $50/month for 100,000 credits
- Growth: $200/month for 1,000,000 credits
- Enterprise: [talk to us](mailto:mg@jobdatalake.com)

Monthly plans, cancel anytime. Prices exclude tax. Plans and upgrades: [jobdatalake.com/dashboard/billing](https://www.jobdatalake.com/dashboard/billing).

## Data

- 1M+ active job listings from 20,000+ companies
- 40+ ATS platforms (Greenhouse, Lever, Workday, Ashby, etc.)
- Updated hourly
- AI-enriched: salary (USD), skills, seniority, remote policy, job function
- Sub-100ms search responses

## Example Queries

| Query | What it does |
|-------|-------------|
| "Remote Python jobs over $150k" | Skills + salary + remote filter |
| "Jobs at Stripe" | Company filter |
| "Entry level data science" | Seniority filter |
| "New remote jobs today" | Date + remote filter |
| "React AND TypeScript jobs in Europe" | Multi-skill AND + continent |
| "Highest paying remote jobs" | Salary sort |
| "What skills are most in demand?" | Filter options tool |

## License

MIT — see [LICENSE](LICENSE).

## Support

- Questions: mg@jobdatalake.com
- GitHub: [github.com/echojobsio/jdl-mcp-server](https://github.com/echojobsio/jdl-mcp-server)
- Website: [jobdatalake.com](https://www.jobdatalake.com)
