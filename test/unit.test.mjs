// Pure unit tests — no network, no server, no API quota.
//
// These cover logic that silently corrupts output rather than throwing, which
// is the failure mode integration tests are worst at catching: a salary
// rendered wrong still "returns data" and still looks like a healthy response.
//
// Run: npm test  (builds first, then `node --test test/`)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatSalary, CONTINENT_MAP } from '../dist/server.js';

// The API reports salary in thousands (150 = $150k). formatSalary rejects
// anything outside 10..1000 because the corpus contains non-USD amounts and
// raw annual figures that would render as "$150000k".
test('formatSalary renders a normal range', () => {
  assert.equal(formatSalary(150, 200), '$150k - $200k');
});

test('formatSalary handles a missing bound with ?', () => {
  assert.equal(formatSalary(150, undefined), '$150k - $?k');
  assert.equal(formatSalary(undefined, 200), '$?k - $200k');
});

test('formatSalary reports "Not disclosed" when both bounds are missing', () => {
  assert.equal(formatSalary(undefined, undefined), 'Not disclosed');
});

// The guard that stops raw annual figures rendering as "$150000k".
test('formatSalary rejects out-of-range values as non-USD/absurd', () => {
  assert.equal(formatSalary(150000, 200000), 'Not disclosed', 'raw annual USD must be rejected');
  assert.equal(formatSalary(5, 8), 'Not disclosed', 'below the 10k floor');
  assert.equal(formatSalary(1001, 2000), 'Not disclosed', 'above the 1000k ceiling');
});

// Boundary values: 10 and 1000 are inclusive, so they must render.
test('formatSalary accepts the inclusive bounds 10 and 1000', () => {
  assert.equal(formatSalary(10, 1000), '$10k - $1000k');
});

// A valid bound paired with an invalid one keeps the valid half rather than
// discarding the whole range.
test('formatSalary keeps the valid half of a mixed range', () => {
  assert.equal(formatSalary(150, 999999), '$150k - $?k');
  assert.equal(formatSalary(0, 200), '$?k - $200k');
});

// Zero is falsy and must not render as "$0k".
test('formatSalary treats zero as absent', () => {
  assert.equal(formatSalary(0, 0), 'Not disclosed');
});

// Continent names are a documented feature of the location filter (the server
// instructions advertise "Europe, Asia, Latin America"), so the keys are part
// of the public contract, not an implementation detail.
test('CONTINENT_MAP covers the continents named in the server instructions', () => {
  for (const key of ['europe', 'asia', 'latin america']) {
    assert.ok(CONTINENT_MAP[key], `missing advertised continent: ${key}`);
  }
});

test('CONTINENT_MAP values are comma-separated ISO-3166 alpha-2 codes', () => {
  for (const [name, codes] of Object.entries(CONTINENT_MAP)) {
    for (const code of codes.split(',')) {
      assert.match(code, /^[A-Z]{2}$/, `${name} contains a non-ISO code: ${code}`);
    }
  }
});

// Aliases must not drift apart from the canonical name they mirror.
test('CONTINENT_MAP aliases stay in sync with their canonical entry', () => {
  assert.equal(CONTINENT_MAP['latam'], CONTINENT_MAP['latin america']);
  assert.equal(CONTINENT_MAP['nordics'], CONTINENT_MAP['scandinavia']);
});

// --- auth helpers (src/auth.ts) -------------------------------------------
import { IntrospectionCache, normaliseResource, parseAuthMode } from '../dist/auth.js';

test('IntrospectionCache evicts least-recently-used beyond its bound', () => {
  const c = new IntrospectionCache(2, 60_000);
  const e = { apiKey: 'jdl_x', aud: ['a'], expMs: Date.now() + 3_600_000 };
  c.set('a', e); c.set('b', e);
  c.get('a');            // a is now most recent
  c.set('c', e);         // evicts b
  assert.equal(c.size, 2);
  assert.ok(c.get('a') && c.get('c'));
  assert.equal(c.get('b'), undefined);
});

test('IntrospectionCache holds an entry for min(60 s, token exp)', () => {
  const now = 1_000_000;
  const c = new IntrospectionCache(10, 60_000);
  c.set('short', { apiKey: 'jdl_x', aud: [], expMs: now + 5_000 }, now);
  c.set('long', { apiKey: 'jdl_x', aud: [], expMs: now + 3_600_000 }, now);
  c.set('dead', { apiKey: 'jdl_x', aud: [], expMs: now - 1 }, now);
  assert.ok(c.get('short', now + 4_999));
  assert.equal(c.get('short', now + 5_000), undefined);
  assert.ok(c.get('long', now + 59_999));
  assert.equal(c.get('long', now + 60_000), undefined);
  assert.equal(c.get('dead', now), undefined, 'an already-expired token is never cached');
});

test('normaliseResource strips exactly one trailing slash', () => {
  assert.equal(normaliseResource('https://mcp.jobdatalake.com/'), 'https://mcp.jobdatalake.com');
  assert.equal(normaliseResource('https://mcp.jobdatalake.com/mcp'), 'https://mcp.jobdatalake.com/mcp');
  assert.equal(normaliseResource('https://x//'), 'https://x/');
});

test('parseAuthMode defaults to off and fails closed on unknown values', () => {
  assert.equal(parseAuthMode(undefined).mode, 'off');
  assert.equal(parseAuthMode(' Required ').mode, 'required');
  assert.equal(parseAuthMode('test').mode, 'test');
  const bad = parseAuthMode('on');
  assert.equal(bad.mode, 'required');
  assert.ok(bad.warning);
});

// --- apply links (tracked redirect) ---
import { applyLink, newRef, APPLY_BASE } from '../dist/server.js';

test('applyLink routes through the JobDataLake redirect with ref and source', () => {
  const link = applyLink('acme-rn-x1', 'https://jobs.acme.com/1', 'Ab3_-x9Q', 'chatgpt');
  assert.equal(link, `${APPLY_BASE}/acme-rn-x1?ref=Ab3_-x9Q&src=chatgpt`);
  // The employer URL never rides in the link: the API picks the destination.
  assert.ok(!link.includes('jobs.acme.com'));
});

test('applyLink keeps "no apply URL" empty and falls back to the direct URL without a handle', () => {
  assert.equal(applyLink('acme-rn-x1', '', 'r', 'mcp'), '');
  assert.equal(applyLink('acme-rn-x1', undefined, 'r', 'mcp'), '');
  assert.equal(applyLink('', 'https://jobs.acme.com/1', 'r', 'mcp'), 'https://jobs.acme.com/1');
});

test('applyLink encodes odd handles', () => {
  assert.equal(applyLink('a/b?c', 'https://x.example', 'r', 'mcp'), `${APPLY_BASE}/a%2Fb%3Fc?ref=r&src=mcp`);
});

test('APPLY_REDIRECT=off restores direct links (kill switch)', () => {
  process.env.APPLY_REDIRECT = 'off';
  try {
    assert.equal(applyLink('acme-rn-x1', 'https://jobs.acme.com/1', 'r', 'mcp'), 'https://jobs.acme.com/1');
  } finally {
    delete process.env.APPLY_REDIRECT;
  }
});

test('newRef matches what the API accepts ([A-Za-z0-9_-]{1,32})', () => {
  for (let i = 0; i < 50; i++) assert.match(newRef(), /^[A-Za-z0-9_-]{12}$/);
});
