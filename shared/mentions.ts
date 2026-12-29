// `@Agent` in something a person typed. The page offers the names as you
// type; the server reads the same text to decide whom to wake. One reading,
// shared, so the hint on the page and what happens cannot disagree.

export type Named = { id: string; name: string };

const WORD = /[\p{L}\p{N}_]/u;

/** The agents named with `@` in `text`, in the order they first appear. A
 *  name matches whole and without regard to case; the longest name wins
 *  where one starts another (`@Lead Scout` is not `@Lead`). An `@` inside a
 *  word (an email address) names no one. */
export function mentionedAgents<T extends Named>(text: string, agents: T[]): T[] {
  const lower = text.toLowerCase();
  const byLength = agents.filter((a) => a.name.trim()).sort((a, b) => b.name.length - a.name.length);
  const out: T[] = [];
  for (let at = lower.indexOf('@'); at !== -1; at = lower.indexOf('@', at + 1)) {
    if (at > 0 && WORD.test(text[at - 1])) continue;
    const hit = byLength.find((a) => {
      const end = at + 1 + a.name.length;
      return lower.startsWith(a.name.toLowerCase(), at + 1) && !(end < text.length && WORD.test(text[end]));
    });
    if (hit && !out.includes(hit)) out.push(hit);
  }
  return out;
}

/** What is being typed after an `@` just before the caret, if anything: the
 *  place the `@` sits and the letters since. Null once it stops looking like
 *  a name (a line break, a second `@`, or too long). */
export function mentionQuery(text: string, caret: number): { at: number; query: string } | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf('@');
  if (at === -1 || (at > 0 && WORD.test(before[at - 1]))) return null;
  const query = before.slice(at + 1);
  if (query.length > 40 || /[\n\r]/.test(query)) return null;
  return { at, query };
}

/** The names `query` could be heading for, best first: a name that starts
 *  with it, then one with a word that does. A query that already ran past
 *  every name offers nothing, which closes the menu. */
export function mentionChoices<T extends Named>(query: string, agents: T[], limit = 8): T[] {
  const q = query.toLowerCase();
  const rank = (a: T) => {
    const n = a.name.toLowerCase();
    if (n.startsWith(q)) return 0;
    if (n.split(/\s+/).some((w) => w.startsWith(q))) return 1;
    return -1;
  };
  return agents.map((a) => ({ a, r: rank(a) })).filter((x) => x.r >= 0).sort((x, y) => x.r - y.r || x.a.name.localeCompare(y.a.name)).slice(0, limit).map((x) => x.a);
}
