// Pure, render-time derivations: which robot an agent is, where it stands on
// the chart, the path a hand-off takes across it, and how times read.
import { ADDRESS_RE, addressNames } from '../../shared/types';
import type { AgentAppearance, AgentNode, Board, Card, Conversation, Helper, LiveEvent, RigDef, TaskDetail } from '../../shared/types';

// How each agent is drawn, by id, from the last board read. Kept here so a
// row or a chip that only holds an actor can still find its agent's colour.
let looks = new Map<string, AgentAppearance>();
let rigDefs: Record<string, RigDef> = {};
let rigCss: string | null = null;

/** Take the looks (and the profile's rig stylesheet, once) from a board. */
export function applyBoardLooks(board: Board): void {
  looks = new Map(board.agents.map((a) => [a.id, a.look]));
  rigDefs = board.rigs?.defs ?? {};
  if (board.rigs && rigCss !== board.rigs.css && typeof document !== 'undefined') {
    rigCss = board.rigs.css;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = board.rigs.css;
    document.head.appendChild(link);
  }
}
export const lookOf = (id: string | null | undefined): AgentAppearance | null => (id ? looks.get(id) ?? null : null);
export const rigOf = (id: string | null | undefined): { key: string; def: RigDef } | null => {
  const key = lookOf(id)?.rig;
  return key && rigDefs[key] ? { key, def: rigDefs[key] } : null;
};
export const colorOf = (a: { id?: string | null } | null | undefined) => lookOf(a?.id)?.color ?? '#b3b9c6';
export const initialsOf = (name: string) => name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || '?';
/** A small steady number from an id, for varying placeholder robots. */
export const seedOf = (id: string) => { let h = 7; for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0; return h; };

/** The agent the say-anything box goes to (the server picks: the profile's
 *  chief, else Paperclip's `ceo`, else the top of the chart). */
export const chiefOf = (board: Pick<Board, 'agents' | 'chiefId'>): AgentNode | null =>
  board.agents.find((a) => a.id === board.chiefId) ?? null;

// ------------------------------------------------------------- chart ----

export interface Placed {
  id: string;
  /** Centre x, top y. */
  x: number;
  y: number;
  w: number;
  h: number;
  big: boolean;
  /** Where this node's reports hang from; 0 for a leaf. */
  busY: number;
  parent: string | null;
}

export interface Chart {
  nodes: Placed[];
  byId: Map<string, Placed>;
  width: number;
  height: number;
  /** Every reporting line, as one SVG path. */
  lines: string;
}

const SLOT = 120, W = 108, H = 140, BIG_W = 160, BIG_H = 150, GAP = 72, BUS = 35;
const rank = (a: AgentNode) => a.look.order ?? 999;

/** A tidy tree: leaves take slots left to right, a manager sits over the middle of its reports. */
export function layoutChart(agents: AgentNode[]): Chart {
  const kids = new Map<string | null, AgentNode[]>();
  for (const a of agents) kids.set(a.reportsTo, [...(kids.get(a.reportsTo) ?? []), a]);
  for (const list of kids.values()) list.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  const roots = kids.get(null) ?? [];
  const singleRoot = roots.length === 1 && (kids.get(roots[0].id)?.length ?? 0) > 0;
  const nodes: Placed[] = [];
  let slot = 0;
  const yOf = (depth: number) => (depth === 0 ? 0 : (singleRoot ? BIG_H : H) + GAP + (depth - 1) * (H + GAP));
  const place = (a: AgentNode, depth: number, parent: string | null): Placed => {
    const big = depth === 0 && singleRoot;
    const children = (kids.get(a.id) ?? []).map((c) => place(c, depth + 1, a.id));
    const x = children.length ? (children[0].x + children[children.length - 1].x) / 2 : SLOT * slot++ + W / 2;
    const h = big ? BIG_H : H;
    const p: Placed = { id: a.id, x, y: yOf(depth), w: big ? BIG_W : W, h, big, busY: children.length ? yOf(depth) + h + BUS : 0, parent };
    nodes.push(p);
    return p;
  };
  roots.forEach((r) => place(r, 0, null));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  // A wide root must not hang off the left edge of a narrow tree.
  const shift = Math.max(0, ...nodes.map((n) => n.w / 2 - n.x));
  if (shift) for (const n of nodes) n.x += shift;
  let lines = '';
  for (const p of nodes) {
    const cs = nodes.filter((n) => n.parent === p.id);
    if (!cs.length) continue;
    const xs = [p.x, ...cs.map((c) => c.x)];
    lines += `M${p.x} ${p.y + p.h}V${p.busY}M${Math.min(...xs)} ${p.busY}H${Math.max(...xs)}`;
    for (const c of cs) lines += `M${c.x} ${p.busY}V${c.y}`;
  }
  return {
    nodes, byId, lines,
    width: Math.max(W, ...nodes.map((n) => n.x + n.w / 2)),
    height: Math.max(H, ...nodes.map((n) => n.y + n.h)),
  };
}

/** The way from one agent to another along the reporting lines, as an SVG
 *  path: up to the manager they share, across, and down. Null when there is
 *  no way (the same agent, or two separate trees). */
export function routePath(chart: Chart, from: string, to: string): string | null {
  const a = chart.byId.get(from), b = chart.byId.get(to);
  if (!a || !b || a === b) return null;
  const chain = (n: Placed) => { const out = [n]; while (out[out.length - 1].parent) out.push(chart.byId.get(out[out.length - 1].parent!)!); return out; };
  const ca = chain(a), cb = chain(b);
  const shared = ca.find((n) => cb.includes(n));
  if (!shared) return null;
  const up = ca.slice(0, ca.indexOf(shared)), down = cb.slice(0, cb.indexOf(shared));
  const top = (n: Placed): [number, number] => [n.x, n.y];
  const bottom = (n: Placed): [number, number] => [n.x, n.y + n.h];
  const bus = (n: Placed): [number, number] => [n.x, chart.byId.get(n.parent!)!.busY];
  const trunk = (n: Placed): [number, number] => [n.x, n.busY];
  const pts: [number, number][] = [];
  for (let i = 0; i < up.length - 1; i++) pts.push(top(up[i]), bus(up[i]), trunk(up[i + 1]), bottom(up[i + 1]));
  const A = up[up.length - 1], B = down[down.length - 1];
  if (A && B) pts.push(top(A), bus(A), bus(B), top(B));
  else if (A) pts.push(top(A), bus(A), trunk(shared), bottom(shared));
  else if (B) pts.push(bottom(shared), trunk(shared), bus(B), top(B));
  for (let i = down.length - 2; i >= 0; i--) pts.push(bottom(down[i + 1]), trunk(down[i + 1]), bus(down[i]), top(down[i]));
  return pts.map((p, i) => `${i ? 'L' : 'M'}${p[0]} ${p[1]}`).join('');
}

/** The two ends of an event on the chart. "You" has no robot: an event with
 *  a person on one end runs to or from the lead agent. */
export function endsOf(e: LiveEvent, rootId: string | null): { from: string | null; to: string | null } {
  const id = (p: LiveEvent['from'] | null) => (p?.kind === 'agent' ? p.id : p ? rootId : null);
  return { from: id(e.from), to: id(e.to) };
}

// -------------------------------------------------------------- time ----

const DAY = 86400e3;
/** "now", "12m", "3h", "Yesterday", "Dec 22". */
export function ago(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return '';
  const t = new Date(iso), ms = now.getTime() - t.getTime();
  if (Number.isNaN(ms)) return '';
  if (ms < 60e3) return 'now';
  if (ms < 3600e3) return `${Math.floor(ms / 60e3)}m`;
  if (ms < DAY && t.getDate() === now.getDate()) return `${Math.floor(ms / 3600e3)}h`;
  if (ms < 2 * DAY) return 'Yesterday';
  if (ms < 7 * DAY) return t.toLocaleDateString([], { weekday: 'long' });
  return t.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

// Bare dates parse as LOCAL midnight; "2026-11-06" must not become Nov 5 evening.
export const parseWhen = (s: string): Date => new Date(s.includes('T') ? s : `${s}T00:00`);

/** A card's corner: its deadline if it has one ("Due Fri", "Overdue"), else its age. */
export function cardWhen(c: Card, now = new Date()): string {
  if (!c.deadline) return ago(c.lastActivityAt ?? c.createdAt, now);
  const due = parseWhen(c.deadline);
  const end = c.deadline.includes('T') ? due.getTime() : due.getTime() + DAY - 1;
  if (end < now.getTime()) return 'Overdue';
  if (due.toDateString() === now.toDateString()) return 'Due today';
  if (end - now.getTime() < 6 * DAY) return `Due ${due.toLocaleDateString([], { weekday: 'short' })}`;
  return `Due ${due.toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
}

export const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });

export const CHANNEL: Record<string, string> = { imessage: 'iMessage', whatsapp: 'WhatsApp', gmail: 'Gmail' };

/** An .ics file for a ticket's deadline. */
export function icsFor(title: string, deadline: string, url: string): string {
  const d = parseWhen(deadline), timed = deadline.includes('T');
  const p = (n: number) => String(n).padStart(2, '0');
  const day = (x: Date) => `${x.getFullYear()}${p(x.getMonth() + 1)}${p(x.getDate())}`;
  const stamp = (x: Date) => `${day(x)}T${p(x.getHours())}${p(x.getMinutes())}00`;
  const end = new Date(d.getTime() + (timed ? 3600e3 : DAY));
  const esc = (s: string) => s.replace(/[\\;,]/g, (m) => `\\${m}`).replace(/\n/g, '\\n');
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//crainframe//EN', 'BEGIN:VEVENT',
    `UID:${Date.now()}@crainframe`, `DTSTAMP:${stamp(new Date())}`,
    timed ? `DTSTART:${stamp(d)}` : `DTSTART;VALUE=DATE:${day(d)}`, timed ? `DTEND:${stamp(end)}` : `DTEND;VALUE=DATE:${day(end)}`,
    `SUMMARY:${esc(title)}`, `URL:${url}`, 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

// ---------------------------------------------------------------- blurb ----

const whenAgo = (iso: string | null | undefined, now: Date): string => {
  const a = ago(iso, now);
  if (!a) return '';
  if (a === 'now') return 'just now';
  if (/^\d+[mh]$/.test(a)) return `${a} ago`;
  return a === 'Yesterday' ? 'yesterday' : `on ${a}`;
};
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * A line or two about what an agent is up to, for the galaxy: what it is
 * running now, else the last thing the log saw it do (or have done to its
 * work), else the ticket it touched last. Ticket titles only, like the feed.
 */
export function blurbOf(
  agent: Pick<AgentNode, 'id' | 'status'>,
  ctx: { running: boolean; events: LiveEvent[]; conversations: Pick<Conversation, 'agentId' | 'title' | 'lastActivityAt' | 'createdAt' | 'working'>[] },
  now = new Date(),
): string {
  const mine = ctx.conversations.filter((c) => c.agentId === agent.id)
    .sort((a, b) => (b.lastActivityAt ?? b.createdAt).localeCompare(a.lastActivityAt ?? a.createdAt));
  if (ctx.running) {
    const busy = mine.find((c) => c.working);
    return busy ? `Beep boop, busy! Working on “${busy.title}” right now.` : 'Whirr, whirr. Gears are turning on something right now.';
  }
  if (agent.status === 'paused') return 'Powered down and napping. Wake me when you need me.';
  const touching = ctx.events.filter((e) => e.from.id === agent.id || e.to?.id === agent.id);
  const e = [...touching].reverse().find((x) => x.kind !== 'work') ?? touching[touching.length - 1];
  if (e) {
    const when = whenAgo(e.ts, now);
    const tail = when ? `, ${when}.` : '.';
    if (e.from.id !== agent.id) return `${e.from.name} ${e.text}${tail} On it!`;
    if (e.kind === 'work') return `${cap(e.text)}${tail} Tinkering away.`;
    const to = e.to && e.to.kind === 'agent' && e.kind === 'handoff' ? ` to ${e.to.name}` : '';
    return `${cap(e.text.replace(/^is /, ''))}${to}${tail}`;
  }
  const last = mine[0];
  if (last) return `Last seen on “${last.title}”, ${whenAgo(last.lastActivityAt ?? last.createdAt, now) || 'a while back'}. Standing by.`;
  return 'All quiet. Polishing my antenna until something comes in.';
}

/** A short word for what a file is, from its type and name: PDF, Image, Sheet… */
export function fileKind(contentType: string, name: string): string {
  const t = contentType.toLowerCase(), ext = (/\.([a-z0-9]+)$/i.exec(name)?.[1] ?? '').toLowerCase();
  if (t.startsWith('image/')) return 'Image';
  if (t === 'application/pdf' || ext === 'pdf') return 'PDF';
  if (/sheet|excel|csv/.test(t) || ['xlsx', 'xls', 'csv'].includes(ext)) return 'Sheet';
  if (/presentation|powerpoint/.test(t) || ['pptx', 'ppt', 'key'].includes(ext)) return 'Slides';
  if (/html/.test(t) || ['html', 'htm'].includes(ext)) return 'Web page';
  if (/markdown/.test(t) || ext === 'md') return 'Markdown';
  if (/word|document/.test(t) || ['docx', 'doc'].includes(ext)) return 'Document';
  if (t.startsWith('text/') || /json/.test(t)) return 'Text';
  if (t.startsWith('audio/')) return 'Audio';
  if (t.startsWith('video/')) return 'Video';
  return ext ? ext.toUpperCase() : 'File';
}
/** 1536 as "1.5 KB". */
export const sizeLabel = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : `${(n / 1048576).toFixed(1)} MB`);
/** The artifacts a search finds: every word in the title, ticket, maker or kind. */
export function searchArtifacts<T extends { title: string; identifier: string; issueTitle: string; by: { name: string } | null; file: { contentType: string; name: string } | null }>(list: T[], q: string): T[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return list;
  return list.filter((a) => { const hay = `${a.title} ${a.identifier} ${a.issueTitle} ${a.by?.name ?? ''} ${a.file ? fileKind(a.file.contentType, a.file.name) : 'Document'}`.toLowerCase(); return words.every((w) => hay.includes(w)); });
}

// ---- a proposal's details ---------------------------------------------------

export interface DetailRow { label: string; value: string }

/** A markdown list of `**Label:** value` lines, as rows; anything else in the
 *  text comes back as `rest`. No such lines: no rows, and the text untouched. */
export function detailRows(md: string | null | undefined): { rows: DetailRow[]; rest: string } {
  const rows: DetailRow[] = [], rest: string[] = [];
  for (const line of (md ?? '').split(/\r?\n/)) {
    const m = /^\s*(?:[-*]\s+)?\*\*([^*:]{1,40}):\*\*\s*(.+)$/.exec(line) ?? /^\s*(?:[-*]\s+)?\*\*([^*:]{1,40})\*\*:\s*(.+)$/.exec(line);
    if (m) rows.push({ label: m[1].trim(), value: m[2].trim() }); else rest.push(line);
  }
  return { rows, rest: rest.join('\n').trim() };
}

export interface DetailValue {
  /** The value without its marker and trailing aside. */
  text: string;
  /** A trailing "(…)" aside: where it came from, or what is missing. */
  aside: string | null;
  /** Marked `[confirm]`: the agent's guess, for the reader to check. */
  unconfirmed: boolean;
  /** A wall-clock date and time written in the value, as written. */
  date: string | null; time: string | null;
}

export function detailValue(value: string): DetailValue {
  const unconfirmed = /`?\[confirm\]`?/i.test(value);
  let text = value.replace(/`?\[confirm\]`?/gi, ' ').replace(/\s+/g, ' ').trim();
  const a = /\s*\(([^()]*)\)\s*$/.exec(text);
  const aside = a ? a[1].trim() : null;
  if (a) text = text.slice(0, a.index).trim();
  const d = /\b(\d{4}-\d{2}-\d{2})\b/.exec(text), t = /\b(\d{1,2}:\d{2})\b/.exec(text);
  return { text, aside, unconfirmed, date: d?.[1] ?? null, time: t?.[1] ?? null };
}

/** "2030-01-03" as "Thursday, January 3, 2030", in the reader's language. */
export function dayLabel(date: string, locale?: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(locale, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}
/** "13:00" as "1:00 PM". */
export function clockLabel(time: string, locale?: string): string {
  const [h, m] = time.split(':').map(Number);
  return new Date(2000, 0, 1, h, m).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
}

/** Someone invited to an event: an address, and a name when one was given. */
export interface Guest { name: string; email: string }
const EMAIL = /[^\s@<>(),;:"']+@[^\s@<>(),;:"']+\.[^\s@<>(),;:"'.]+/;
/** "Robin Lee <robin@example.com>" or a bare address; null for anything else. */
export function guestOf(text: string): Guest | null {
  const t = text.trim();
  const named = /^(.*?)\s*<\s*([^<>\s]+)\s*>$/.exec(t);
  const email = (named ? named[2] : t).replace(/^mailto:/i, '');
  if (!new RegExp(`^${EMAIL.source}$`).test(email)) return null;
  return { name: named ? named[1].replace(/^["']|["']$/g, '').trim() : '', email };
}
export const guestText = (g: Guest) => (g.name ? `${g.name} <${g.email}>` : g.email);
/** The guests written on one line, separated by commas or semicolons; each
 *  address once, whatever its case. Anything that is not an address is left out. */
export function guestsOf(value: string | null | undefined): Guest[] {
  const out: Guest[] = [];
  for (const part of (value ?? '').split(/[,;\n]+/)) {
    const g = guestOf(part);
    if (g && !out.some((x) => x.email.toLowerCase() === g.email.toLowerCase())) out.push(g);
  }
  return out;
}
/** Every address written anywhere in some texts, each once. */
export function emailsIn(texts: (string | null | undefined)[]): Guest[] {
  const out: Guest[] = [];
  for (const m of texts.filter(Boolean).join('\n').matchAll(new RegExp(EMAIL.source, 'g'))) {
    const email = m[0].replace(/^mailto:/i, '');
    if (!out.some((x) => x.email.toLowerCase() === email.toLowerCase())) out.push({ name: '', email });
  }
  return out;
}

export interface EventSheet {
  title: string | null;
  start: DetailValue | null; end: DetailValue | null; zone: string | null;
  location: DetailValue | null; notes: string | null;
  /** Who is invited, from a `Guests` row. */
  guests: Guest[];
  /** The calendar proposed, and the ones the reader may pick instead (the
   *  proposed one among them); empty when the sheet offers no choice. */
  calendar: string | null; calendars: string[];
  /** Every other row, in the order written. */
  more: DetailRow[];
}

/** Rows read as an event, when they name a start: what, when, where, notes. */
export function eventSheet(rows: DetailRow[]): EventSheet | null {
  const take = (re: RegExp) => { const i = rows.findIndex((r) => re.test(r.label)); return i < 0 ? null : rows[i]; };
  const start = take(/^(start|starts|when|date)$/i);
  if (!start) return null;
  const title = take(/^(title|event|what)$/i), end = take(/^(end|ends|until)$/i), zone = take(/^time ?zone$/i);
  const location = take(/^(location|where|place|venue|address)$/i), notes = take(/^(notes?|description)$/i);
  const guests = take(/^(guests?|attendees?|invitees?)$/i);
  // A choice of calendars is a `Calendars` row; without one the calendar stays an ordinary row.
  const options = take(/^calendars$/i), calendar = options ? take(/^calendar$/i) : null;
  const named = calendar ? detailValue(calendar.value).text : null;
  const calendars = options ? detailValue(options.value).text.split(/\s*[,;|]\s*/).map((c) => c.trim()).filter(Boolean) : [];
  if (named && !calendars.some((c) => c.toLowerCase() === named.toLowerCase())) calendars.unshift(named);
  const used = new Set([start, title, end, zone, location, notes, guests, options, calendar]);
  return {
    title: title?.value ?? null, start: detailValue(start.value), end: end ? detailValue(end.value) : null, zone: zone?.value ?? null,
    location: location ? detailValue(location.value) : null, notes: notes?.value ?? null,
    guests: guests ? guestsOf(detailValue(guests.value).text) : [],
    calendar: named, calendars, more: rows.filter((r) => !used.has(r)),
  };
}

/** The web links written in a text, in order, each once: bare, or the
 *  target of a markdown link. Trailing punctuation is not part of a link. */
export function linksIn(text: string): { url: string; host: string }[] {
  const out: { url: string; host: string }[] = [];
  for (const m of text.matchAll(/https?:\/\/[^\s<>()\[\]"']+/gi)) {
    const url = m[0].replace(/[.,;:!?]+$/, '');
    try { const host = new URL(url).hostname.replace(/^www\./, ''); if (!out.some((l) => l.url === url)) out.push({ url, host }); } catch { /* not a link */ }
  }
  return out;
}

/** An event sheet as the reader may change it before saying yes. Dates are
 *  `YYYY-MM-DD` and times `HH:MM`, as the sheet writes them; `endDate` is
 *  empty when the event ends the day it starts. */
export interface EventEdit { title: string; date: string; endDate: string; start: string; end: string; location: string; notes: string; guests: Guest[]; calendar: string }

const clock24 = (t: string | null | undefined) => (t ? t.padStart(5, '0') : '');
export function eventEditOf(e: EventSheet): EventEdit {
  const date = e.start?.date ?? '', endDate = e.end?.date && e.end.date !== date ? e.end.date : '';
  return { title: e.title ?? '', date, endDate, start: clock24(e.start?.time), end: clock24(e.end?.time), location: e.location?.text ?? '', notes: e.notes ?? '', guests: e.guests, calendar: e.calendar ?? '' };
}

/** What the reader changed on an event sheet, written as the sheet's own
 *  rows so the agent that proposed it reads them as it reads its own; null
 *  when nothing differs. Notes that run over several lines follow the rows.
 *  A changed guest list is written whole: it is who is invited, not who to add. */
export function eventChanges(e: EventSheet, edit: EventEdit): string | null {
  const was = eventEditOf(e), rows: string[] = [];
  const when = (date: string, time: string) => [date, time].filter(Boolean).join(' ');
  const title = edit.title.trim(), location = edit.location.trim(), notes = edit.notes.trim();
  if (title !== was.title.trim() && title) rows.push(`- **Title:** ${title}`);
  const endDay = edit.endDate || edit.date, wasEndDay = was.endDate || was.date;
  if ((edit.date !== was.date || edit.start !== was.start) && edit.date) rows.push(`- **Start:** ${when(edit.date, edit.start)}`);
  if ((endDay !== wasEndDay || edit.end !== was.end) && (edit.end || edit.endDate || e.end)) rows.push(`- **End:** ${when(endDay, edit.end)}`);
  if (location !== was.location.trim()) rows.push(`- **Location:** ${location || 'none'}`);
  const addresses = (gs: Guest[]) => gs.map((g) => g.email.toLowerCase()).sort().join(' ');
  if (addresses(edit.guests) !== addresses(was.guests)) rows.push(`- **Guests:** ${edit.guests.map(guestText).join(', ') || 'none'}`);
  if (edit.calendar && edit.calendar !== was.calendar) rows.push(`- **Calendar:** ${edit.calendar}`);
  let after = '';
  if (notes !== was.notes.trim()) {
    if (notes.includes('\n')) after = `\n\n**Notes** (in place of the ones proposed):\n\n${notes}`;
    else rows.push(`- **Notes:** ${notes || 'none'}`);
  }
  return rows.length || after ? `${rows.join('\n')}${after}`.trim() : null;
}
/** The comment that says yes to a proposal with the reader's changes. */
export const acceptWithChanges = (changes: string) =>
  `Accepted with these changes. Use these values in place of the ones you proposed, keep everything else as proposed, and go ahead:\n\n${changes}`;

/** Where a message to an agent stands, from the ticket alone: on its way to
 *  whoever it was for (`routing`), the agent has other agents at work on it
 *  (`consulting`), being worked on (`working`), or sent a while ago with
 *  nothing picked up (`quiet`). Null once the agent has answered, the ticket
 *  is closed, or the message is old news. `to` is who it went to when the
 *  message named someone other than the assignee; `helpers` are the agents
 *  brought in, with the ones that already answered kept while it is going on. */
export interface ReplyState { stage: 'routing' | 'consulting' | 'working' | 'quiet'; to: string | null; helpers: Helper[] }
const ROUTING_MS = 90_000, QUIET_MS = 15 * 60_000;
const helperOpen = (h: Helper) => h.status !== 'done' && h.status !== 'cancelled';
export function replyState(t: Pick<TaskDetail, 'comments' | 'interactions' | 'working' | 'status' | 'createdAt'> & { helpers?: Helper[] }, now = Date.now(), startedByYou = false): ReplyState | null {
  if (t.status === 'done' || t.status === 'cancelled') return null;
  const helpers = t.helpers ?? [];
  if (helpers.some(helperOpen)) return { stage: 'consulting', to: null, helpers };
  const last = t.comments.at(-1);
  const mine = last ? last.author.kind === 'user' : startedByYou;
  const names = last && mine ? ADDRESS_RE.exec(last.body)?.[1] : undefined;
  const to = names ? addressNames(names).join(', ') : null;
  if (t.working) return { stage: 'working', to: null, helpers };
  if (!mine) return null;
  const since = last?.createdAt ?? t.createdAt;
  // A card put on the ticket since then is the agent's answer.
  if (t.interactions.some((i) => i.createdAt > since)) return null;
  const age = now - Date.parse(since);
  return age < ROUTING_MS ? { stage: 'routing', to, helpers: [] } : age < QUIET_MS ? { stage: 'quiet', to, helpers: [] } : null;
}

const listOf = (names: string[]) => (names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
/** "checking with Scout and Quill", each agent under the verb its profile gives it. Agents are named once. */
export function consultLine(helpers: Helper[]): string {
  const by = new Map<string, string[]>();
  for (const h of helpers.filter(helperOpen)) {
    const verb = lookOf(h.agent.id)?.verb ?? 'checking with', names = by.get(verb) ?? [];
    if (!names.includes(h.agent.name)) names.push(h.agent.name);
    by.set(verb, names);
  }
  return [...by].map(([verb, names]) => `${verb} ${listOf(names)}`).join(', ');
}
/** What one brought-in agent is doing, in a few words. */
export const helperLine = (h: Helper): string =>
  h.status === 'done' ? 'answered' : h.working ? 'working on it now' : h.status === 'blocked' ? 'stuck' : h.status === 'in_review' ? 'waiting on you' : h.status === 'in_progress' ? 'has it, between runs' : 'asked, not started yet';

const STAMP = /\b(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(?: ?(Z|GMT|UTC|[+-]\d{2}:?\d{2})(?![\w:]))?)?(?![\w-])/g;
/** Machine timestamps in a line of text, said the way a person says them and
 *  in this reader's own time zone: `2030-03-09 17:00:00+00:00` becomes
 *  "Sat, Mar 9, 12:00 PM". A time with no zone is taken as written. */
export function friendlyDates(text: string, now = new Date(), locale?: string): string {
  return text.replace(STAMP, (all, y: string, m: string, d: string, hh?: string, mm?: string, zone?: string) => {
    const z = !zone ? '' : /^[+-]/.test(zone) ? (zone.includes(':') ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`) : 'Z';
    const when = new Date(hh ? `${y}-${m}-${d}T${hh}:${mm}:00${z}` : `${y}-${m}-${d}T12:00:00`);
    if (Number.isNaN(when.getTime())) return all;
    const date: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric', ...(when.getFullYear() === now.getFullYear() || Math.abs(when.getTime() - now.getTime()) < 120 * 86400e3 ? {} : { year: 'numeric' }) };
    return when.toLocaleString(locale, hh ? { ...date, hour: 'numeric', minute: '2-digit' } : date);
  });
}
/** A ticket's summary, ready to draw: dates as a person says them, and each "Label: value" line with its label set off. */
export const friendlySummary = (text: string, now = new Date(), locale?: string): string =>
  friendlyDates(text, now, locale).replace(/^([A-Z][A-Za-z ]{1,28}):[ \t]+(?=\S)/gm, '**$1:** ');

/** Whether you wrote in a thread after a moment: after the suggested reply
 *  was written when there is one, so a newer suggestion is still offered
 *  when your last message is older than it. */
export function writtenSince(recent: { fromMe: boolean; ts: string; event?: boolean }[] | null | undefined, since: string | null): boolean {
  const from = since ? Date.parse(since) : NaN;
  if (!recent || Number.isNaN(from)) return false;
  return recent.some((r) => !r.event && r.fromMe && Date.parse(r.ts) > from);
}
