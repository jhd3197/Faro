// Run with no arguments to rebuild the localized buttons. The sponsor workflow
// passes --sync <public-list.json> to update only portraits and marked blocks.
import { mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Local SVGs keep the buttons readable in both GitHub themes. The links and
// their accessible labels live in the READMEs, outside the generated list.
function button(label, width, recurring) {
  const fill = recurring ? '#f0a63c' : '#191d24';
  const ink = recurring ? '#1e1509' : '#f5f6f8';
  const icon = recurring
    ? '<path d="M17 3l4 4-4 4M3 11V9a2 2 0 0 1 2-2h16M7 21l-4-4 4-4m14 0v2a2 2 0 0 1-2 2H3"/>'
    : '<path d="M20.6 5.5a5.5 5.5 0 0 0-7.8 0l-.8.9-.8-.9a5.5 5.5 0 0 0-7.8 7.8l8.6 8 8.6-8a5.5 5.5 0 0 0 0-7.8Z"/>';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="42" viewBox="0 0 ${width} 42">
  <title>${label}</title>
  <rect x=".5" y=".5" width="${width - 1}" height="41" rx="10" fill="${fill}" stroke="${recurring ? '#d9902a' : '#49515e'}"/>
  <g transform="translate(13 11) scale(.82)" fill="none" stroke="${recurring ? ink : '#ffb850'}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${icon}</g>
  <text x="${(width + 25) / 2}" y="26" text-anchor="middle" font-family="Arial, sans-serif" font-size="14" font-weight="bold" fill="${ink}">${label}</text>
</svg>\n`;
}

// GitHub renders README SVGs as standalone images. Embed the original public
// thumbnail so a circular portrait and its caption wrap as a single link.
async function profile(login, size, request) {
  const response = await request(`https://github.com/${login}.png?size=192`, { signal: AbortSignal.timeout(30000) });
  const type = response.headers.get('content-type');
  if (!response.ok || !['image/png', 'image/jpeg', 'image/webp'].includes(type)) {
    throw Error(`Cannot read the public avatar for ${login} (${response.status})`);
  }
  const data = Buffer.from(await response.arrayBuffer()).toString('base64');
  const width = Math.max(size + 18, (login.length + 1) * 8 + 28);
  const cx = width / 2, r = size / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${size + 36}">
  <title>@${login}</title>
  <clipPath id="portrait"><circle cx="${cx}" cy="${r}" r="${r - 4}"/></clipPath>
  <circle cx="${cx}" cy="${r}" r="${r - 1}" stroke="#f0a63c" stroke-width="2" fill="#14171c"/>
  <image x="${cx - r + 4}" y="4" width="${size - 8}" height="${size - 8}" clip-path="url(#portrait)" xlink:href="data:${type};base64,${data}"/>
  <rect x="4" y="${size + 6}" width="${width - 8}" height="24" rx="12" fill="#191d24" stroke="#49515e"/>
  <text x="${cx}" y="${size + 22.5}" text-anchor="middle" font-family="Arial, sans-serif" font-size="13" font-weight="bold" fill="#f5f6f8">@${login}</text>
</svg>\n`;
}

const languages = [
  ['en', 'Donate once', 'Sponsor monthly', 142, 172],
  ['es', 'Donar una vez', 'Donar cada mes', 154, 170],
  ['pt', 'Doar uma vez', 'Doar por mês', 150, 148],
  ['zh-CN', '一次性赞助', '按月赞助', 128, 116],
];

const buttons = new Set(languages.flatMap(([lang]) => [`once-${lang}.svg`, `monthly-${lang}.svg`]).map(s => s.toLowerCase()));
// Keep the original filenames, escaping handles that would collide with buttons.
const portrait = name => (buttons.has(`${name}.svg`.toLowerCase()) ? '@' : '') + name + '.svg';

export async function renderSponsors(root, { monthly, supporters }, request = fetch) {
  if (!Array.isArray(monthly) || !Array.isArray(supporters)) throw Error('Invalid public sponsor list.');
  const names = [...monthly, ...supporters];
  if (!names.every(s => typeof s === 'string' && /^[a-z0-9-]{1,39}$/i.test(s))) throw Error('Invalid sponsor handle.');
  if (new Set(names.map(s => s.toLowerCase())).size !== names.length) throw Error('Duplicate sponsor.');
  const out = join(root, 'docs/images/sponsors');
  const old = new Set();
  const updates = new Map();
  for (const [lang] of languages) {
    const file = join(root, lang === 'en' ? 'README.md' : `docs/README.${lang}.md`);
    const md = readFileSync(file, 'utf8');
    const start = '<!-- sponsors:start -->', end = '<!-- sponsors:end -->';
    if (md.split(start).length !== 2 || md.split(end).length !== 2 || md.indexOf(start) > md.indexOf(end)) {
      throw Error(`Expected one sponsor section in ${file}`);
    }
    const original = md.slice(md.indexOf(start), md.indexOf(end) + end.length);
    for (const [, name] of original.matchAll(/src="(?:docs\/)?images\/sponsors\/(@?[a-z0-9-]{1,39}\.svg)"/gi)) {
      if (!buttons.has(name.toLowerCase())) old.add(name);
    }
    const src = (lang === 'en' ? 'docs/' : '') + 'images/sponsors/';
    const lines = names.map(s => `  <a href="https://github.com/${s}"><img src="${src}${portrait(s)}" alt="@${s}" /></a>`);
    const block = [start, '<p align="center">', ...lines, '</p>', end];
    updates.set(file, md.replace(original, block.join(md.includes('\r\n') ? '\r\n' : '\n')));
  }

  // Finish all downloads before touching any README. Only remove old managed
  // portraits, including when someone switches to a private sponsorship.
  for (const login of names) {
    const name = portrait(login);
    updates.set(join(out, name), await profile(login, monthly.includes(login) ? 96 : 64, request));
    old.delete(name);
  }
  mkdirSync(out, { recursive: true });
  for (const name of old) {
    try { unlinkSync(join(out, name)); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  for (const [file, contents] of updates) writeFileSync(file, contents);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--sync') {
    await renderSponsors(resolve('.'), JSON.parse(readFileSync(process.argv[3], 'utf8')));
  } else {
    const out = fileURLToPath(new URL('../docs/images/sponsors/', import.meta.url));
    mkdirSync(out, { recursive: true });
    for (const [lang, once, monthlyLabel, w1, w2] of languages) {
      writeFileSync(join(out, `once-${lang}.svg`), button(once, w1, false));
      writeFileSync(join(out, `monthly-${lang}.svg`), button(monthlyLabel, w2, true));
    }
  }
}
