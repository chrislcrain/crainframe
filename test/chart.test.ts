import { describe, expect, it } from 'vitest';
import type { AgentNode, Card, LiveEvent } from '../shared/types.js';
import { blurbOf, cardWhen, chiefOf, endsOf, icsFor, layoutChart, routePath } from '../web/src/logic.js';

let seq = 0;
// Siblings stand in the profile's order (here: the order they are made in), then by name.
const agent = (id: string, name: string, reportsTo: string | null, role: string | null = 'general'): AgentNode =>
  ({ id, name, role, title: null, status: 'idle', reportsTo, capabilities: null, look: { color: '#b3b9c6', image: null, rig: null, order: seq++ } });
const team = [agent('cos', 'Chief of Staff', null, 'ceo'), agent('w', 'Watcher', 'cos'), agent('r', 'Responder', 'cos'), agent('s', 'School', 'cos')];

describe('lead agent', () => {
  it('sends the say-anything box to the agent the server picked', () => {
    expect(chiefOf({ agents: team, chiefId: 'cos' })?.id).toBe('cos');
    expect(chiefOf({ agents: team, chiefId: null })).toBeNull();
  });
});

describe('chart layout', () => {
  const chart = layoutChart(team);
  it('puts the manager above the middle of its reports', () => {
    const at = (id: string) => chart.byId.get(id)!;
    expect(at('cos').y).toBe(0);
    expect(at('cos').big).toBe(true);
    expect([at('w').y, at('r').y, at('s').y]).toEqual([222, 222, 222]);
    expect(at('cos').x).toBe(at('r').x);
    expect(at('w').x).toBeLessThan(at('r').x);
    expect(at('r').x).toBeLessThan(at('s').x);
  });
  it('keeps every node inside the chart', () => {
    for (const n of chart.nodes) {
      expect(n.x - n.w / 2).toBeGreaterThanOrEqual(0);
      expect(n.x + n.w / 2).toBeLessThanOrEqual(chart.width);
      expect(n.y + n.h).toBeLessThanOrEqual(chart.height);
    }
  });
  it('lays out two levels of reports and agents with no manager at all', () => {
    const deep = layoutChart([...team, agent('x', 'Briefer', 'w'), agent('y', 'Chef', 'w')]);
    expect(deep.byId.get('x')!.y).toBeGreaterThan(deep.byId.get('w')!.y);
    expect(deep.byId.get('w')!.x).toBe((deep.byId.get('x')!.x + deep.byId.get('y')!.x) / 2);
    const flat = layoutChart([agent('a', 'Watcher', null), agent('b', 'Chef', null)]);
    expect(flat.nodes.every((n) => n.y === 0 && !n.big)).toBe(true);
    expect(flat.lines).toBe('');
  });
});

describe('the way between two agents', () => {
  const chart = layoutChart([...team, agent('x', 'Briefer', 'w')]);
  const at = (id: string) => chart.byId.get(id)!;
  const pts = (d: string) => d.split(/[ML]/).filter(Boolean).map((p) => p.split(' ').map(Number));
  it('runs from a report up to its manager, starting at the one that acted', () => {
    const p = pts(routePath(chart, 'r', 'cos')!);
    expect(p[0]).toEqual([at('r').x, at('r').y]);
    expect(p[p.length - 1]).toEqual([at('cos').x, at('cos').y + at('cos').h]);
  });
  it('runs the other way for the other direction', () => {
    const up = pts(routePath(chart, 'r', 'cos')!), down = pts(routePath(chart, 'cos', 'r')!);
    expect(down).toEqual([...up].reverse());
  });
  it('crosses between two reports along the bar they hang from, not through the manager', () => {
    const p = pts(routePath(chart, 'r', 's')!);
    expect(p).toEqual([[at('r').x, at('r').y], [at('r').x, at('cos').busY], [at('s').x, at('cos').busY], [at('s').x, at('s').y]]);
  });
  it('climbs through a manager in between', () => {
    const p = pts(routePath(chart, 'x', 's')!);
    expect(p[0]).toEqual([at('x').x, at('x').y]);
    expect(p).toContainEqual([at('w').x, at('w').y]);
    expect(p[p.length - 1]).toEqual([at('s').x, at('s').y]);
  });
  it('has no way from an agent to itself or to one it does not know', () => {
    expect(routePath(chart, 'r', 'r')).toBeNull();
    expect(routePath(chart, 'r', 'nobody')).toBeNull();
  });
  it('sends an event with a person on one end to the top of the chart', () => {
    const e = { from: { kind: 'agent', id: 'r', name: 'Responder' }, to: { kind: 'user', id: null, name: 'You' } } as LiveEvent;
    expect(endsOf(e, 'cos')).toEqual({ from: 'r', to: 'cos' });
    expect(endsOf({ ...e, to: null }, 'cos')).toEqual({ from: 'r', to: null });
  });
});

describe('times', () => {
  const now = new Date(2026, 11, 29, 15, 0);
  const card = (deadline: string | null) => ({ deadline, createdAt: new Date(2026, 11, 29, 12, 0).toISOString(), lastActivityAt: null }) as Card;
  it('shows a deadline when there is one, else the age', () => {
    expect(cardWhen(card(null), now)).toBe('3h');
    expect(cardWhen(card('2026-12-29'), now)).toBe('Due today');
    expect(cardWhen(card('2026-12-28'), now)).toBe('Overdue');
    expect(cardWhen(card('2026-12-31'), now)).toMatch(/^Due \w{3}$/);
  });
  it('writes an all-day or a timed calendar file', () => {
    expect(icsFor('Dinner, with Sam', '2027-01-02T19:30', 'https://x/y')).toContain('DTSTART:20270102T193000');
    expect(icsFor('Dinner, with Sam', '2027-01-02T19:30', 'https://x/y')).toContain('SUMMARY:Dinner\\, with Sam');
    expect(icsFor('Deadline', '2027-01-02', 'https://x/y')).toContain('DTSTART;VALUE=DATE:20270102');
  });
});

describe('an agent\'s blurb', () => {
  const NOW = new Date('2026-12-29T15:00:00Z');
  const a = { id: 'w', status: 'idle' };
  const ev = (over: Partial<LiveEvent>): LiveEvent => ({ id: 'e', ts: '2026-12-29T14:55:00Z', kind: 'handoff', from: { kind: 'agent', id: 'w', name: 'Scout' }, to: { kind: 'agent', id: 'c', name: 'Lead' }, text: 'handed over “Venue contract”', ticket: 'ACME-1', ...over });
  const convo = { agentId: 'w', title: 'Book the hall', lastActivityAt: '2026-12-29T13:00:00Z', createdAt: '2026-12-28T13:00:00Z', working: true };
  it('says what it is running, by ticket when one is known', () => {
    expect(blurbOf(a, { running: true, events: [], conversations: [convo] }, NOW)).toContain('Working on “Book the hall” right now');
    expect(blurbOf(a, { running: true, events: [], conversations: [] }, NOW)).toMatch(/right now/);
  });
  it('else tells the last thing it did, or had done to its work', () => {
    expect(blurbOf(a, { running: false, events: [ev({})], conversations: [convo] }, NOW)).toBe('Handed over “Venue contract” to Lead, 5m ago.');
    expect(blurbOf({ id: 'c', status: 'idle' }, { running: false, events: [ev({})], conversations: [] }, NOW)).toBe('Scout handed over “Venue contract”, 5m ago. On it!');
  });
  it('prefers real news over tool use, and falls back to its last ticket', () => {
    const work = ev({ id: 'e2', kind: 'work', to: null, text: 'used search', ts: '2026-12-29T14:59:00Z' });
    expect(blurbOf(a, { running: false, events: [ev({}), work], conversations: [] }, NOW)).toMatch(/^Handed over/);
    expect(blurbOf(a, { running: false, events: [work], conversations: [] }, NOW)).toMatch(/^Used search, 1m ago/);
    expect(blurbOf(a, { running: false, events: [], conversations: [convo] }, NOW)).toMatch(/^Last seen on “Book the hall”, 2h ago/);
    expect(blurbOf(a, { running: false, events: [], conversations: [] }, NOW)).toMatch(/quiet/);
    expect(blurbOf({ id: 'w', status: 'paused' }, { running: false, events: [ev({})], conversations: [] }, NOW)).toMatch(/napping/);
  });
});
