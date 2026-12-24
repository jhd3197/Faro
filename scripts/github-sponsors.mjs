// Run on main with the maintainer's read:user token. Only the public handles
// and their display groups leave this process. Never log the GraphQL response.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Public, opted-in contributions outside GitHub (e.g. Buy Me a Coffee).
const manual = { monthly: [], supporters: [] };

const queries = {
  public: `query PublicSponsors($after: String) {
    viewer {
      login
      page: sponsorshipsAsMaintainer(first: 100, after: $after, includePrivate: false, activeOnly: false) {
        pageInfo { hasNextPage endCursor }
        nodes {
          privacyLevel isActive isOneTimePayment
          sponsorEntity { ... on User { id login } ... on Organization { id login } }
          tier { monthlyPriceInCents }
        }
      }
    }
  }`,
  // This connection also contains private payments. Do not request names here.
  totals: `query SponsorTotals($after: String) {
    viewer {
      login
      page: lifetimeReceivedSponsorshipValues(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { amountInCents sponsor { ... on User { id } ... on Organization { id } } }
      }
    }
  }`,
};

async function pages(query, token, request) {
  const nodes = [];
  const seen = new Set();
  let after = null;
  do {
    const response = await request('https://api.github.com/graphql', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables: { after } }),
    });
    if (!response.ok) throw Error(`GitHub Sponsors request failed (HTTP ${response.status}).`);
    const result = await response.json();
    const viewer = result.data?.viewer;
    const page = viewer?.page;
    if (result.errors?.length || viewer?.login !== 'jhd3197' || !Array.isArray(page?.nodes)
      || typeof page.pageInfo?.hasNextPage !== 'boolean') {
      throw Error('Incomplete sponsor data. Check the maintainer account and read:user permission.');
    }
    nodes.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
    if (!after || seen.has(after)) throw Error('Incomplete sponsor pagination.');
    seen.add(after);
  } while (after);
  return nodes;
}

export async function publicSponsors({ token, previous = [], extras = manual, request = fetch }) {
  if (!token) throw Error('Set the SPONSORS_READ_TOKEN Actions secret with read:user permission.');
  const rows = await pages(queries.public, token, request);
  const payments = await pages(queries.totals, token, request);
  const totals = new Map();
  for (const payment of payments) {
    if (!payment || !Number.isSafeInteger(payment.amountInCents)) throw Error('Incomplete sponsorship totals.');
    if (payment.sponsor?.id) totals.set(payment.sponsor.id, payment.amountInCents);
  }

  const listed = new Set(previous.map(name => name.toLowerCase()));
  const people = new Map();
  function add(login, large) {
    const key = login.toLowerCase();
    if (!people.has(key) || large) people.set(key, { login, large });
  }
  for (const row of rows) {
    if (!row?.privacyLevel) throw Error('Missing sponsorship visibility.');
    if (row.privacyLevel !== 'PUBLIC') continue;
    const { id, login } = row.sponsorEntity ?? {};
    if (!id || !login || typeof row.isActive !== 'boolean' || typeof row.isOneTimePayment !== 'boolean') {
      throw Error('Incomplete public sponsorship.');
    }
    const recurring = !row.isOneTimePayment;
    const rate = row.tier?.monthlyPriceInCents;
    if (recurring && row.isActive && !Number.isSafeInteger(rate)) throw Error('Missing monthly tier.');
    const large = recurring && row.isActive && rate >= 500;
    // A qualifying monthly sponsor keeps a small portrait after cancellation,
    // even after a single month. Retired tiers may no longer be available.
    const former = recurring && !row.isActive && (rate >= 500 || listed.has(login.toLowerCase()));
    if (!totals.has(id) && !large && !former) throw Error('Missing lifetime total for a public sponsor.');
    if (large || former || totals.get(id) >= 1000) add(login, large);
  }
  for (const login of extras.monthly) add(login, true);
  for (const login of extras.supporters) add(login, false);
  const groups = { monthly: [], supporters: [] };
  for (const key of [...people.keys()].sort()) {
    const { login, large } = people.get(key);
    groups[large ? 'monthly' : 'supporters'].push(login);
  }
  return groups;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const block = readme.match(/<!-- sponsors:start -->([\s\S]*?)<!-- sponsors:end -->/)?.[1];
  if (block == null) throw Error('Missing sponsor section.');
  const previous = [...block.matchAll(/href="https:\/\/github\.com\/([a-z0-9-]+)"/gi)].map(m => m[1]);
  const groups = await publicSponsors({ token: process.env.SPONSORS_READ_TOKEN, previous });
  process.stdout.write(JSON.stringify(groups));
}
