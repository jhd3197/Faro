import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'vite';

test('server search ignores separators and matches words loosely', { timeout: 60000 }, async () => {
  const server = await createServer({ mode: 'mock', cacheDir: 'node_modules/.vite-search-test', server: { middlewareMode: true }, appType: 'custom' });
  try {
    const { searchRank, searchFilter, matchRanges } = await server.ssrLoadModule('/src/lib/serverSearch.ts');
    const servers = [
      { name: 'acmecorp', host: '10.0.0.1' },
      { name: 'acme_prod', host: 'prod.acme.io' },
      { name: 'acme-prod-corp', host: 'web1.example.com', group: 'Clients' },
      { name: 'billing', host: 'db.internal', username: 'deploy', group: 'Acme Corp' },
      { name: 'staging', host: 'stage.example.com' },
    ];
    const fields = s => [
      { text: s.name, weight: 40 }, { text: s.group, weight: 25 },
      { text: s.host, weight: 20 }, { text: s.username, weight: 10 },
    ];
    const names = q => searchRank(servers, q, fields).map(s => s.name);

    for (const q of ['acme corp', 'acme-corp', 'acmecorp', 'ACME.Corp']) {
      assert.ok(names(q).includes('acmecorp'), `${q} finds acmecorp`);
    }
    assert.ok(names('acme-prod').includes('acme_prod'));
    assert.ok(names('acme prod').includes('acme-prod-corp'));
    assert.ok(names('corp acme').includes('acme-prod-corp'));
    assert.equal(names('acme corp')[0], 'acmecorp', 'the whole name run ranks first');
    assert.ok(names('acme corp').includes('billing'), 'the group name is searched');
    assert.deepEqual(names('clients'), ['acme-prod-corp']);
    assert.deepEqual(names('stg'), ['staging'], 'a word can match as a subsequence');
    assert.deepEqual(names('zzz'), []);
    assert.deepEqual(names('  '), servers.map(s => s.name), 'an empty query keeps every server in order');

    // A filter over a list that isn't ranked: scattered letters only count
    // when nothing holds the words as typed.
    const kept = q => searchFilter(servers, q, fields).map(s => s.name);
    assert.ok(names('mep').includes('acmecorp'));
    assert.deepEqual(kept('mep'), ['acme_prod', 'acme-prod-corp'], 'me..p in acmecorp is no reason to keep it');
    assert.deepEqual(kept('stg'), ['staging'], 'with nothing closer, a loose match is better than none');
    assert.deepEqual(kept('acme corp')[0], 'acmecorp');
    assert.deepEqual(kept('zzz'), []);
    assert.deepEqual(kept(''), servers.map(s => s.name));
    const typed = [{ name: 'a', type: 'SFTP' }, { name: 'b', type: 'FTP' }, { name: 'c', type: 'Azure Blob' }];
    const types = s => [{ text: s.type, weight: 0, words: true }];
    assert.deepEqual(searchFilter(typed, 'ftp', types).map(s => s.name), ['b'], 'ftp is not SFTP');
    assert.deepEqual(searchFilter(typed, 'blob', types).map(s => s.name), ['c'], 'any word of the type');
    assert.deepEqual(searchRank(typed, 'ftp', types).map(s => s.name), ['b', 'a'], 'the rail still lists both, best first');

    /** The name with its marked parts in brackets. */
    const marked = (name, q) => matchRanges(name, q).reduceRight((s, [a, b]) => `${s.slice(0, a)}[${s.slice(a, b)}]${s.slice(b)}`, name);
    assert.equal(marked('nw-db-primary', 'nw db'), '[nw]-[db]-primary');
    assert.equal(marked('ACME_prod.web', 'web acme'), '[ACME]_prod.[web]');
    assert.equal(marked('web-01', 'web01'), '[web-01]', 'a separator inside the match is part of it');
    assert.equal(marked('production', 'prod duct'), '[product]ion', 'overlapping words are one mark');
    assert.equal(marked('staging', 'stg'), 'staging', 'scattered letters stay unmarked');
    assert.equal(marked('staging', ''), 'staging');
  } finally {
    await server.close();
  }
});
