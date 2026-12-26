// Loose matching for the rail's server search. Spaces, dashes, underscores and
// dots are ignored on both sides, each word of the query is matched on its own
// (in any order, against any field), and a word that isn't a plain substring
// can still match as an in-order subsequence (`prd` finds `production`).
// The compact list's filter is the strict half of it: see searchFilter.

import { fuzzyMatch } from "./fuzzy";

/** Separators a server name or query may or may not use. */
const SEPARATORS = /[\s\-_.]+/g;

/** Lowercase with spaces, dashes, underscores and dots removed. */
export function collapse(s: string): string {
  return s.toLowerCase().replace(SEPARATORS, "");
}

/** The query's words, collapsed; separators split words. */
export function queryWords(query: string): string[] {
  return query.toLowerCase().split(SEPARATORS).filter(Boolean);
}

/** The parts of `text` that hold a word of the query, as [start, end) pairs,
 *  for marking them in a list. Only plain matches: marking the scattered
 *  letters of a subsequence explains nothing. */
export function matchRanges(text: string, query: string): [number, number][] {
  let flat = "";
  const from: number[] = []; // where each character of `flat` sits in `text`
  for (let i = 0; i < text.length; i++) {
    for (const c of collapse(text[i])) {
      flat += c;
      from.push(i);
    }
  }
  const hits = queryWords(query)
    .map((word) => ({ at: flat.indexOf(word), length: word.length }))
    .filter((h) => h.at >= 0)
    .map((h): [number, number] => [from[h.at], from[h.at + h.length - 1] + 1])
    .sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [start, end] of hits) {
    const last = out[out.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}

export interface SearchField {
  text: string | undefined | null;
  /** Higher ranks matches in this field first (the name beats the host). */
  weight: number;
  /** A strict match has to start a word here: `ftp` is not SFTP. */
  words?: boolean;
}

/** Shortest word that may match as a subsequence; shorter ones match far too much. */
const MIN_FUZZY = 3;

/** Score `fields` against `query`, or null when some word matches nowhere.
 *  `strict` takes no scattered letters. */
export function scoreFields(query: string, fields: SearchField[], strict = false): number | null {
  const words = queryWords(query);
  if (!words.length) return 0;
  const hay = fields
    .filter((f): f is SearchField & { text: string } => !!f.text)
    .flatMap((f) => (strict && f.words ? queryWords(f.text).map((text) => ({ ...f, text })) : [{ ...f, text: collapse(f.text) }]));

  let total = 0;
  for (const word of words) {
    let best: number | null = null;
    for (const f of hay) {
      const at = f.text.indexOf(word);
      let score: number | null = null;
      if (strict && f.words && at > 0) continue;
      if (at >= 0) {
        score = 100 + f.weight + (at === 0 ? 50 : 0) + (f.text === word ? 50 : 0);
      } else if (!strict && word.length >= MIN_FUZZY) {
        const m = fuzzyMatch(word, f.text);
        if (m.matched) score = Math.max(1, m.score) + f.weight / 2;
      }
      if (score !== null && (best === null || score > best)) best = score;
    }
    if (best === null) return null;
    total += best;
  }
  // The whole query read as one run ("acme corp" → "acmecorp") is the
  // strongest signal, ahead of the same words found apart.
  const whole = collapse(query);
  if (words.length > 1 && hay.some((f) => f.text.includes(whole))) total += 75;
  return total;
}

/** Items matching `query`, best first; ties keep their original order. */
export function searchRank<T>(items: T[], query: string, fields: (item: T) => SearchField[], strict = false): T[] {
  if (!queryWords(query).length) return items;
  return items
    .map((item, i) => ({ item, i, score: scoreFields(query, fields(item), strict) }))
    .filter((r): r is { item: T; i: number; score: number } => r.score !== null)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((r) => r.item);
}

/** What to keep in a list that stays in its own order: the items that hold
 *  every word as it was typed. Only when there are none, the loose matches: at
 *  the end of a ranking those do no harm, in a list they hide the real ones. */
export function searchFilter<T>(items: T[], query: string, fields: (item: T) => SearchField[]): T[] {
  const strict = searchRank(items, query, fields, true);
  return strict.length ? strict : searchRank(items, query, fields);
}
