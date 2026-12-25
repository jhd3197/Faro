import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stageBinaries, withBundleType } from './windows-signing.mjs';

const program = Buffer.from('\x00\xffMZ..__TAURI_BUNDLE_TYPE_VAR_UNK..\xfe\x00', 'latin1');

test('marks a copy with the installer type and changes nothing else', () => {
  const nsis = withBundleType(program, 'nsis');
  assert.equal(nsis.toString('latin1'), program.toString('latin1').replace('VAR_UNK', 'VAR_NSS'));
  assert.match(withBundleType(program, 'msi').toString('latin1'), /VAR_MSI/);
  assert.match(program.toString('latin1'), /VAR_UNK/);
});

test('refuses a program it cannot mark safely', () => {
  assert.throws(() => withBundleType(Buffer.from('MZ'), 'nsis'), /no Tauri bundle marker/);
  assert.throws(() => withBundleType(withBundleType(program, 'msi'), 'nsis'), /no Tauri bundle marker/);
  assert.throws(() => withBundleType(Buffer.concat([program, program]), 'nsis'), /more than one/);
  assert.throws(() => withBundleType(program, 'deb'), /Unknown bundle type/);
});

test('stages every file the SignPath configuration lists', () => {
  const release = mkdtempSync(join(tmpdir(), 'faro-release-'));
  const out = mkdtempSync(join(tmpdir(), 'faro-sign-'));
  writeFileSync(join(release, 'faro.exe'), program);
  for (const name of ['faro-cli.exe', 'faro-agentd.exe']) writeFileSync(join(release, name), name);
  stageBinaries(release, out);
  const config = readFileSync(new URL('../.signpath/binaries.xml', import.meta.url), 'utf8');
  const listed = [...config.matchAll(/<include path="([^"]+)"/g)].map(match => match[1]);
  assert.equal(listed.length, 5);
  for (const path of listed) assert.ok(readFileSync(join(out, path)).length > 0, path);
  assert.deepEqual(readFileSync(join(out, 'app-portable/faro.exe')), program);
});
