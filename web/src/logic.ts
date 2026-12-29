// Pure, render-time derivations: which robot an agent is, where it stands on
// the chart, the path a hand-off takes across it, and how times read.
import type { AgentAppearance, AgentNode, Board, Card, Conversation, LiveEvent, RigDef } from '../../shared/types';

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
