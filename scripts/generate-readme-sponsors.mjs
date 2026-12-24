// Edit the public handles below, then run: node scripts/generate-readme-sponsors.mjs
// List each person once. Move a former monthly sponsor to supporters at $10 total.
// Keep payment details and private sponsors out of Git.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const monthly = [];
const supporters = ['PechkinWork'];

const root = new URL('../', import.meta.url);
const out = new URL('docs/images/sponsors/', root);
mkdirSync(out, { recursive: true });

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
async function profile(login, size) {
  if (!/^[a-z0-9-]{1,39}$/i.test(login)) throw Error(`Invalid GitHub handle: ${login}`);
  const response = await fetch(`https://github.com/${login}.png?size=192`);
  const type = response.headers.get('content-type');
  if (!response.ok || !['image/png', 'image/jpeg', 'image/webp'].includes(type)) {
    throw Error(`Cannot read the public avatar for ${login} (${response.status})`);
  }
  const data = Buffer.from(await response.arrayBuffer()).toString('base64');
  const width = Math.max(size + 18, (login.length + 1) * 8 + 28);
  const cx = width / 2, r = size / 2;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${size + 36}">
  <title>@${login}</title>
  <clipPath id="portrait"><circle cx="${cx}" cy="${r}" r="${r - 4}"/></clipPath>
  <circle cx="${cx}" cy="${r}" r="${r - 1}" stroke="#f0a63c" stroke-width="2" fill="#14171c"/>
  <image x="${cx - r + 4}" y="4" width="${size - 8}" height="${size - 8}" clip-path="url(#portrait)" xlink:href="data:${type};base64,${data}"/>
  <rect x="4" y="${size + 6}" width="${width - 8}" height="24" rx="12" fill="#191d24" stroke="#49515e"/>
  <text x="${cx}" y="${size + 22.5}" text-anchor="middle" font-family="Arial, sans-serif" font-size="13" font-weight="bold" fill="#f5f6f8">@${login}</text>
</svg>\n`;
  writeFileSync(new URL(`${login}.svg`, out), svg);
}

const names = [...monthly, ...supporters];
if (new Set(names.map(s => s.toLowerCase())).size !== names.length) throw Error('Duplicate sponsor');
for (const name of names) await profile(name, monthly.includes(name) ? 96 : 64);

for (const [lang, once, monthlyLabel, w1, w2] of [
  ['en', 'Donate once', 'Sponsor monthly', 142, 172],
  ['es', 'Donar una vez', 'Donar cada mes', 154, 170],
  ['pt', 'Doar uma vez', 'Doar por mês', 150, 148],
  ['zh-CN', '一次性赞助', '按月赞助', 128, 116],
]) {
  writeFileSync(new URL(`once-${lang}.svg`, out), button(once, w1, false));
  writeFileSync(new URL(`monthly-${lang}.svg`, out), button(monthlyLabel, w2, true));
  const file = new URL(lang === 'en' ? 'README.md' : `docs/README.${lang}.md`, root);
  const md = readFileSync(file, 'utf8');
  const src = (lang === 'en' ? 'docs/' : '') + 'images/sponsors/';
  const lines = names.map(s => `  <a href="https://github.com/${s}"><img src="${src}${s}.svg" alt="@${s}" /></a>`);
  const block = ['<!-- sponsors:start -->', '<p align="center">', ...lines, '</p>', '<!-- sponsors:end -->'];
  const region = /<!-- sponsors:start -->[\s\S]*?<!-- sponsors:end -->/;
  if (!region.test(md)) throw Error(`Missing sponsor list in ${file.pathname}`);
  writeFileSync(file, md.replace(region, block.join(md.includes('\r\n') ? '\r\n' : '\n')));
}
