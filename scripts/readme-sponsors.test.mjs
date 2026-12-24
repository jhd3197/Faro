import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publicSponsors } from './github-sponsors.mjs';
import { renderSponsors } from './generate-readme-sponsors.mjs';

const row = (login, rate, opts = {}) => ({
  sponsorEntity: { id: login + '-id', login }, privacyLevel: 'PUBLIC',
  isActive: true, isOneTimePayment: false, tier: { monthlyPriceInCents: rate }, ...opts,
});
const total = (login, amountInCents) => ({ sponsor: { id: login + '-id' }, amountInCents });

// Each query has its own pagination. Send back just one item at a time.
function api(rows, totals) {
  return async (url, options) => {
    assert.equal(url, 'https://api.github.com/graphql');
    assert.equal(options.headers.Authorization, 'Bearer fixture');
    const { query, variables } = JSON.parse(options.body);
    const names = query.includes('sponsorshipsAsMaintainer');
    if (names) assert.match(query, /includePrivate: false, activeOnly: false/);
    else assert.match(query, /lifetimeReceivedSponsorshipValues/);
    const data = names ? rows : totals;
    const i = Number(variables.after);
    const page = { nodes: data.slice(i, i + 1), pageInfo: { hasNextPage: i + 1 < data.length, endCursor: String(i + 1) } };
    return Response.json({ data: { viewer: { login: 'jhd3197', page } } });
  };
}

test('only public names qualify, with active monthly first and totals joined by ID', async () => {
  const rows = [
    row('OneTime', 5000, { isOneTimePayment: true, isActive: false }),
    row('Private', 7000, { privacyLevel: 'PRIVATE' }),
    row('Monthly', 500), row('Small', 499),
    row('Below', 999, { isOneTimePayment: true }),
    row('Both', 500, { isOneTimePayment: true }), row('Both', 500),
  ];
  const totals = [total('NoPublicRow', 9100), total('Both', 1000), total('Small', 1000),
    total('Private', 7000), total('OneTime', 5000), total('Below', 999), total('Monthly', 500)];
  const result = await publicSponsors({
    token: 'fixture', request: api(rows, totals),
    extras: { monthly: [], supporters: ['Coffee', 'monthly'] },
  });
  assert.deepEqual(result, { monthly: ['Both', 'Monthly'], supporters: ['Coffee', 'OneTime', 'Small'] });
});

test('a cancelled monthly sponsor keeps a small portrait after just one payment until made private', async () => {
  const sponsor = row('Alex', 500);
  const load = () => publicSponsors({
    token: 'fixture', previous: ['Alex'], request: api([sponsor], [total('Alex', 500)]),
  });
  assert.deepEqual(await load(), { monthly: ['Alex'], supporters: [] });
  sponsor.isActive = false;
  assert.deepEqual(await load(), { monthly: [], supporters: ['Alex'] });
  sponsor.tier = null;
  assert.deepEqual(await load(), { monthly: [], supporters: ['Alex'] });
  sponsor.privacyLevel = 'PRIVATE';
  assert.deepEqual(await load(), { monthly: [], supporters: [] });
});

test('incomplete data or a wrong token cannot yield a replacement roster', async () => {
  const read = request => publicSponsors({ token: 'fixture', request });
  await assert.rejects(publicSponsors({}), /SPONSORS_READ_TOKEN/);
  await assert.rejects(read(async () => new Response('', { status: 401 })), /HTTP 401/);
  await assert.rejects(read(api([row('Incomplete', 0, { tier: null })], [])), /monthly tier/);
  await assert.rejects(read(api([row('Unknown', 300)], [])), /lifetime total/);
  const page = { nodes: [], pageInfo: { hasNextPage: false } };
  const data = { viewer: { login: 'jhd3197', page } };
  await assert.rejects(read(async () => Response.json({ errors: [{ message: 'sensitive' }], data })),
    err => err.message.startsWith('Incomplete sponsor data') && !err.message.includes('sensitive'));
  await assert.rejects(read(async () => Response.json({ data: { viewer: { login: 'other', page } } })), /account/);
  page.pageInfo = { hasNextPage: true, endCursor: 'repeated' };
  await assert.rejects(read(async () => Response.json({ data })), /pagination/);
});

const files = ['README.md', 'docs/README.es.md', 'docs/README.pt.md', 'docs/README.zh-CN.md'];
const images = 'docs/images/sponsors';
const avatar = async () => new Response('fixture', { headers: { 'Content-Type': 'image/png' } });
function checkout(t) {
  const root = mkdtempSync(join(tmpdir(), 'faro-sponsors-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, images), { recursive: true });
  for (const file of files) {
    const nl = file === 'README.md' ? '\r\n' : '\n';
    writeFileSync(join(root, file), [file, '<!-- sponsors:start -->', '<!-- sponsors:end -->', 'Footer', ''].join(nl));
  }
  return root;
}

test('all four README blocks track new, former and hidden sponsors without changing other content', async t => {
  const root = checkout(t);
  const profile = join(root, images, 'Alex.svg');
  const button = join(root, images, 'once-en.svg');
  writeFileSync(button, 'unrelated');
  const sync = (monthly, supporters) => renderSponsors(root, { monthly, supporters }, avatar);
  const snapshot = () => files.map(file => readFileSync(join(root, file), 'utf8'));
  await sync(['Alex'], ['once-en']);
  assert.match(readFileSync(profile, 'utf8'), /r="47" stroke=/);
  const first = snapshot();
  for (const [i, md] of first.entries()) {
    assert.ok(md.startsWith(files[i] + (i ? '\n' : '\r\n')));
    assert.ok(md.endsWith(i ? 'Footer\n' : 'Footer\r\n'));
    assert.ok(md.includes(`src="${i ? '' : 'docs/'}images/sponsors/Alex.svg"`));
    assert.ok(md.includes('href="https://github.com/Alex"'));
    assert.ok(md.includes('/@once-en.svg'));
  }
  await sync(['Alex'], ['once-en']);
  assert.deepEqual(snapshot(), first);
  await sync([], ['Alex']);
  assert.match(readFileSync(profile, 'utf8'), /r="31" stroke=/);
  assert.equal(existsSync(join(root, images, '@once-en.svg')), false);
  await sync([], []);
  assert.equal(existsSync(profile), false);
  assert.ok(snapshot().every(md => !md.includes('Alex')));
  assert.equal(readFileSync(button, 'utf8'), 'unrelated');
});

test('validation and failed avatar fetches leave the original files unchanged', async t => {
  const root = checkout(t);
  const original = readFileSync(join(root, files[0]), 'utf8');
  const roster = { monthly: ['Test'], supporters: [] };
  await assert.rejects(renderSponsors(root, { ...roster, supporters: ['test'] }, avatar), /Duplicate/);
  await assert.rejects(renderSponsors(root, { ...roster, supporters: ['../other'] }, avatar), /Invalid/);
  await assert.rejects(renderSponsors(root, roster, async () => new Response('', { status: 404 })), /avatar/);
  writeFileSync(join(root, files[3]), '<!-- sponsors:start -->');
  await assert.rejects(renderSponsors(root, roster, avatar), /Expected one/);
  assert.equal(readFileSync(join(root, files[0]), 'utf8'), original);
  assert.equal(existsSync(join(root, images, 'Test.svg')), false);
});
