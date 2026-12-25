import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Tauri normally writes the installer type into faro.exe while it packages it,
// so the updater knows whether to fetch the .exe or the .msi. That edit would
// break a signature already on the file. Signing needs the opposite order, so
// this makes the edited copies first; `tauri bundle --no-binary-patching` then
// packages the signed copies untouched.
const UNKNOWN = '__TAURI_BUNDLE_TYPE_VAR_UNK';
export const BUNDLE_TYPES = {
  nsis: '__TAURI_BUNDLE_TYPE_VAR_NSS',
  msi: '__TAURI_BUNDLE_TYPE_VAR_MSI',
};

/** A copy of the program marked as installed by `bundle` ("nsis" or "msi"). */
export function withBundleType(program, bundle) {
  const marker = BUNDLE_TYPES[bundle];
  if (!marker) throw new Error(`Unknown bundle type: ${bundle}`);
  const at = program.indexOf(UNKNOWN);
  if (at < 0) throw new Error('This program has no Tauri bundle marker (already packaged, or Tauri changed it)');
  if (program.indexOf(UNKNOWN, at + 1) >= 0) throw new Error('This program has more than one Tauri bundle marker');
  const copy = Buffer.from(program);
  copy.write(marker, at, 'latin1');
  return copy;
}

/** Lay out round 1 the way .signpath/binaries.xml expects it. */
export function stageBinaries(releaseDir, outDir) {
  const program = readFileSync(join(releaseDir, 'faro.exe'));
  for (const [dir, content] of [
    ['app-nsis', withBundleType(program, 'nsis')],
    ['app-msi', withBundleType(program, 'msi')],
    ['app-portable', program],
  ]) {
    mkdirSync(join(outDir, dir), { recursive: true });
    writeFileSync(join(outDir, dir, 'faro.exe'), content);
  }
  for (const name of ['faro-cli.exe', 'faro-agentd.exe']) copyFileSync(join(releaseDir, name), join(outDir, name));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 4) throw new Error('Usage: windows-signing.mjs <target/release> <out dir>');
    stageBinaries(process.argv[2], process.argv[3]);
    console.log(`Programs ready to sign in ${process.argv[3]}`);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
