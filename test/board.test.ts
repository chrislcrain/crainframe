import { describe, expect, it, beforeEach } from 'vitest';
import {
  agentNodes, cardKindOf, cardsOf, conversationsOf, liveEventOf, normalizeArtifact, normalizeIssue, parsePins, renderPins, type IssueRef,
} from '../server/shape.js';
import { useProfile } from './setup-profile';

beforeEach(useProfile);

const NOW = new Date('2026-12-29T15:00:00Z');
const COS = '00000000-0000-4000-8000-000000000001', WATCHER = '00000000-0000-4000-8000-000000000002';
const RESPONDER = '00000000-0000-4000-8000-000000000003', EVENTS = '00000000-0000-4000-8000-000000000004';
const names = { [COS]: 'Chief of Staff', [WATCHER]: 'Watcher', [RESPONDER]: 'Responder', [EVENTS]: 'Event Coordinator' };
let n = 0;
const issue = (over: Record<string, unknown>) => normalizeIssue({
  id: `10000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, identifier: `ACME-${n}`, title: `Ticket ${n}`, status: 'in_review',
  assigneeAgentId: COS, description: '', createdAt: `2026-12-2${n % 9}T10:00:00Z`, updatedAt: '2026-12-29T10:00:00Z', ...over,
}, names, NOW);
const MESSAGE = '**Channel:** imessage\n**Attention:** imessage|+15550100|needs_you\n**Thread:** +15550100\n**Contact:** Sam\n**Link:** none';

describe('cards', () => {
  it('sorts a ticket into reply, calendar or do by what it is', () => {
    expect(cardKindOf(issue({ description: MESSAGE, assigneeAgentId: RESPONDER })).key).toBe('reply');
    expect(cardKindOf(issue({ assigneeAgentId: EVENTS })).key).toBe('calendar');
    expect(cardKindOf(issue({ assigneeAgentId: WATCHER })).key).toBe('do');
  });

  it('keeps what waits on a person: in review, any open message ticket, and blocked ones as stalled', () => {
    const cards = cardsOf([
      issue({ title: 'Decide on the venue', status: 'in_review' }),
      issue({ title: 'Reply to Sam', status: 'blocked', description: MESSAGE }),
      issue({ title: 'Connector is down', status: 'blocked' }),
      issue({ title: 'Agent is on it', status: 'in_progress' }),
      issue({ title: 'Closed already', status: 'done' }),
      issue({ title: 'Watcher cycle', status: 'in_review' }),
      issue({ title: 'crainframe settings', status: 'in_review' }),
    ]);
    expect(cards.map((c) => [c.title, c.kind, c.stalled])).toEqual(expect.arrayContaining([
      ['Decide on the venue', 'do', false], ['Reply to Sam', 'reply', false], ['Connector is down', 'do', true],
    ]));
    expect(cards).toHaveLength(3);
  });

  it('folds tickets about the same thing into the newest, naming the others', () => {
    const cards = cardsOf([
      issue({ identifier: 'ACME-A', description: '**Key:** canvas|stats|ps4', createdAt: '2026-12-20T10:00:00Z' }),
      issue({ identifier: 'ACME-B', description: '**Key:** canvas|stats|ps4', createdAt: '2026-12-28T10:00:00Z' }),
    ]);
    expect(cards).toHaveLength(1);
    expect(cards[0].identifier).toBe('ACME-B');
    expect(cards[0].duplicates).toEqual(['ACME-A']);
  });

  it('says who and where for a message card, and what is proposed for a task', () => {
    const [reply] = cardsOf([issue({ description: MESSAGE })]);
    expect(reply.sub).toBe('Sam · iMessage');
    expect(reply.contact).toBe('Sam');
    const [task] = cardsOf([issue({ description: '**What changed:** The venue sent a contract.\n**Proposed action:** Sign and post it.' })]);
    expect(task.sub).toBe('Sign and post it.');
  });
});

describe('conversations', () => {
  it('lists every real ticket under its assignee, latest activity first', () => {
    const list = conversationsOf([
      issue({ title: 'Older', lastActivityAt: '2026-12-27T10:00:00Z' }),
      issue({ title: 'Newer', lastActivityAt: '2026-12-29T10:00:00Z', status: 'done' }),
      issue({ title: 'Briefer cycle' }),
    ]);
    expect(list.map((c) => c.title)).toEqual(['Newer', 'Older']);
    expect(list[0].agentId).toBe(COS);
  });
});

describe('pins', () => {
  it('round-trips through the settings document and drops junk', () => {
    const ids = ['10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002'];
    expect(parsePins(renderPins(ids))).toEqual(ids);
    expect(parsePins('```json\n{"pins":["nope",3,"10000000-0000-4000-8000-000000000001"]}\n```')).toEqual([ids[0]]);
    expect(parsePins('not json')).toEqual([]);
    expect(parsePins(null)).toEqual([]);
  });
});

describe('org chart', () => {
  it('carries the reporting line, and lifts an agent whose manager is gone to the top', () => {
    const nodes = agentNodes([
      { id: COS, name: 'Chief of Staff', role: 'ceo', status: 'idle', reportsTo: null },
      { id: WATCHER, name: 'Watcher', status: 'idle', reportsTo: COS },
      { id: RESPONDER, name: 'Responder', status: 'idle', reportsTo: 'gone' },
      { id: EVENTS, name: 'Old', status: 'terminated', reportsTo: COS },
    ]);
    expect(nodes.map((a) => [a.name, a.reportsTo])).toEqual([['Chief of Staff', null], ['Responder', null], ['Watcher', COS]]);
  });
});

describe('artifacts', () => {
  const row = (over: Record<string, unknown>) => ({ key: 'plan', title: 'Plan', issueId: 'i1', identifier: 'ACME-9', issueTitle: 'Week ahead', updatedByAgentId: COS, updatedAt: '2026-12-29T10:00:00Z', ...over });
  it('is a document an agent wrote, credited to who last wrote it', () => {
    expect(normalizeArtifact(row({}), names)).toMatchObject({ key: 'plan', title: 'Plan', identifier: 'ACME-9', by: { name: 'Chief of Staff' } });
  });
  it('leaves out plumbing: drafts, briefs, run summaries, and documents on routine tickets', () => {
    for (const key of ['reply-draft', 'brief-acme-12', 'continuation-summary', 'crainframe-pins']) expect(normalizeArtifact(row({ key }), names)).toBeNull();
    expect(normalizeArtifact(row({ issueTitle: 'Watcher cycle' }), names)).toBeNull();
  });
});

describe('live events', () => {
  const refs = new Map<string, IssueRef>([
    ['i1', { identifier: 'ACME-10', title: 'Venue contract', assigneeAgentId: COS }],
    ['i2', { identifier: 'ACME-11', title: 'Watcher cycle', assigneeAgentId: WATCHER }],
  ]);
  const row = (over: Record<string, unknown>) => ({ id: 'a1', createdAt: '2026-12-29T14:00:00Z', actorType: 'agent', actorId: WATCHER, entityType: 'issue', entityId: 'i1', details: {}, ...over });
  const of = (over: Record<string, unknown>) => liveEventOf(row(over), names, refs);

  it('reads a ticket filed for another agent as a hand-off', () => {
    expect(of({ action: 'issue.created', details: { title: 'Venue contract', identifier: 'ACME-10', assigneeAgentId: COS } }))
      .toMatchObject({ kind: 'handoff', from: { name: 'Watcher' }, to: { name: 'Chief of Staff' }, ticket: 'ACME-10', text: 'handed over “Venue contract”' });
  });
  it('reads a comment on someone else\'s ticket as one agent acting on another\'s work', () => {
    expect(of({ action: 'issue.comment_added' })).toMatchObject({ kind: 'comment', from: { name: 'Watcher' }, to: { name: 'Chief of Staff' } });
    expect(of({ action: 'issue.comment_added', actorId: COS })).toMatchObject({ to: { kind: 'user', name: 'You' } });
    expect(of({ action: 'issue.comment_added', actorType: 'user', actorId: 'u1' })).toMatchObject({ from: { name: 'You' }, to: { name: 'Chief of Staff' } });
  });
  it('reads a card and a move to in review as an agent asking a person', () => {
    expect(of({ action: 'issue.thread_interaction_created', details: { interactionKind: 'request_confirmation' } })).toMatchObject({ kind: 'ask', to: { name: 'You' } });
    expect(of({ action: 'issue.updated', details: { changes: { status: { from: 'in_progress', to: 'in_review' } } } })).toMatchObject({ kind: 'ask' });
  });
  it('shows an agent at work alone, without naming the ticket or what it read', () => {
    const e = of({ action: 'tool_gateway.call_completed', entityId: 'i2', details: { tool: 'mcp.app-gallery-link-b39eefc7-5e6c1b8f:list-pending' } });
    expect(e).toMatchObject({ kind: 'work', to: null, ticket: null, text: 'used list-pending' });
  });
  it('drops plumbing: leases, costs, routine tickets, housekeeping documents', () => {
    expect(of({ action: 'environment.lease_released', entityType: 'environment_lease' })).toBeNull();
    expect(of({ action: 'cost.reported', actorType: 'system' })).toBeNull();
    expect(of({ action: 'issue.comment_added', entityId: 'i2' })).toBeNull();
    expect(of({ action: 'issue.document_created', details: { key: 'brief-acme-10', title: 'brief-acme-10' } })).toBeNull();
    expect(of({ action: 'issue.created', details: { title: 'Briefer cycle', assigneeAgentId: COS } })).toBeNull();
  });
  it('never carries the words of a comment', () => {
    const e = of({ action: 'issue.comment_added', details: { bodySnippet: 'the secret plan', body: 'the secret plan' } });
    expect(JSON.stringify(e)).not.toContain('secret');
  });
});
