import { beforeEach, describe, expect, it } from 'vitest';
import { resolveCompany, type Config } from '../server/config.js';
import { configureHousekeeping } from '../server/paperclip.js';
import { buildProfile, GENERIC_PROFILE, loadProfile, spreadColor } from '../server/profile.js';
import { agentNodes, cardsOf, configureShape, conversationsOf, liveEventOf, normalizeArtifact, normalizeIssue } from '../server/shape.js';

const NOW = new Date('2026-12-29T12:00:00Z');
const AGENTS = { a1: 'Release Manager', a2: 'Triage' };
const issue = (over: Record<string, unknown>) => normalizeIssue({
  id: crypto.randomUUID(), identifier: 'ACME-1', title: 'Ship 4.2', status: 'in_review', priority: 'medium', description: '', createdAt: '2026-12-29T10:00:00Z', updatedAt: '2026-12-29T10:00:00Z', originKind: 'manual', ...over,
}, AGENTS, NOW);
const use = (p: ReturnType<typeof GENERIC_PROFILE>) => {
  configureShape({ messages: p.messages, briefsTitle: p.briefsTitle, ignoreTitles: p.ignoreTitles, kinds: p.kinds });
  configureHousekeeping(p.ignoreDocumentKeys, p.ignoreDocumentPrefixes);
};

describe('an instance with no profile', () => {
  beforeEach(() => use(GENERIC_PROFILE()));

  it('sorts cards by what Paperclip itself knows: up for review, assigned to a person, the rest', () => {
    const cards = cardsOf([
      issue({ title: 'Review me', assigneeAgentId: 'a1' }),
      issue({ title: 'Mine', status: 'todo', assigneeUserId: 'u1' }),
      issue({ title: 'Stuck', status: 'blocked', assigneeAgentId: 'a2' }),
      issue({ title: 'In flight', status: 'in_progress', assigneeAgentId: 'a2' }),
    ]);
    expect(cards.map((c) => [c.title, c.kind, c.flow, c.stalled])).toEqual(expect.arrayContaining([
      ['Review me', 'review', 'task', false], ['Mine', 'yours', 'task', false], ['Stuck', 'task', 'task', true],
    ]));
    expect(cards).toHaveLength(3);
  });

  it('knows a routine run by its origin, not by a title list', () => {
    const tasks = [issue({ title: 'Nightly digest', originKind: 'routine_execution' }), issue({ title: 'Watcher cycle' })];
    expect(tasks.map((t) => t.routine)).toEqual([true, false]);
    expect(conversationsOf(tasks).map((c) => c.title)).toEqual(['Watcher cycle']);
    expect(cardsOf(tasks).map((c) => c.title)).toEqual(['Watcher cycle']);
  });

  it('does not read the home message contract into tickets', () => {
    const t = issue({ description: '**Channel:** imessage\n**Thread:** +15551234567' });
    expect(t.message).toBeNull();
    expect(cardsOf([t])[0].flow).toBe('task');
  });

  it('treats only its own and Paperclip\'s documents as housekeeping', () => {
    const doc = (key: string) => normalizeArtifact({ key, issueId: 'i1', identifier: 'ACME-1', issueTitle: 'Ship 4.2', title: key, updatedByAgentId: 'a1' }, AGENTS);
    expect(doc('reply-draft')).not.toBeNull();
    expect(doc('continuation-summary')).toBeNull();
    expect(doc('crainframe-pins')).toBeNull();
  });

  it('drops live events about routine runs', () => {
    const refs = new Map([['i1', { identifier: 'ACME-1', title: 'Nightly digest', assigneeAgentId: 'a2', routine: true }]]);
    const row = { id: 'e1', action: 'issue.comment_added', actorType: 'agent', actorId: 'a1', entityType: 'issue', entityId: 'i1', createdAt: NOW.toISOString(), details: {} };
    expect(liveEventOf(row, AGENTS, refs)).toBeNull();
    refs.get('i1')!.routine = false;
    expect(liveEventOf(row, AGENTS, refs)?.kind).toBe('comment');
  });

  it('gives every agent a colour and the placeholder robot, whatever avatar Paperclip has', () => {
    const [a, b] = agentNodes([{ id: 'a1', name: 'Release Manager', status: 'idle' }, { id: 'a2', name: 'Triage', status: 'idle', avatarUrl: 'https://paperclip.example/a2.png' }]);
    expect(a.look).toEqual({ color: spreadColor(0, 2), image: null, rig: null, order: null });
    expect(a.look.color).toMatch(/^#[0-9a-f]{6}$/);
    expect(b.look.color).not.toBe(a.look.color);
    expect(b.look.image).toBeNull();
  });
});

describe('a profile', () => {
  it('defines its own kinds, first match first, with the last as the catch-all', () => {
    const p = buildProfile({ kinds: [
      { key: 'launch', label: 'Launches', flow: 'calendar', match: { label: '^launch$' } },
      { key: 'triage', match: { assignee: 'triage', status: ['in_review', 'blocked'] } },
      { key: 'todo', label: 'To do' },
    ] }, null);
    use(p);
    const kinds = cardsOf([
      issue({ title: 'A', labels: [{ name: 'Launch' }] }),
      issue({ title: 'B', assigneeAgentId: 'a2' }),
      issue({ title: 'C', assigneeAgentId: 'a1' }),
    ]).map((c) => [c.title, c.kind, c.flow]);
    expect(kinds).toEqual(expect.arrayContaining([['A', 'launch', 'calendar'], ['B', 'triage', 'task'], ['C', 'todo', 'task']]));
    expect(p.kinds.map((k) => k.label)).toEqual(['Launches', 'Triage', 'To do']);
  });

  it('refuses rules it cannot honour', () => {
    expect(() => buildProfile({ kinds: [{ key: 'reply', flow: 'reply' }] }, null)).toThrow(/messages/);
    expect(() => buildProfile({ kinds: [{ key: 'all' }] }, null)).toThrow(/reserved/);
    expect(() => buildProfile({ kinds: [{ key: 'x', match: { title: '(' } }] }, null)).toThrow(/regular expression/);
    expect(() => buildProfile({ kinds: [{ key: 'x' }, { key: 'x' }] }, null)).toThrow(/unique/);
  });

  it('matches agents by url key, slugged name or id, and picks up pictures by file name', () => {
    const p = loadProfile(new URL('../profiles/example', import.meta.url).pathname);
    const look = p.lookOf({ id: 'a1', name: 'Release Manager', urlKey: null, avatarUrl: null });
    expect(look).toEqual({ color: '#8fdcff', image: '/profile/icons/release-manager.svg', rig: null, order: 1 });
    expect(p.lookOf({ id: 'a2', name: 'Triage', urlKey: 'triage', avatarUrl: null }).image).toBeNull();
    expect(p.owner).toBe('Sam');
  });

  it('uses Paperclip\'s avatars only when asked to, and never over its own picture', () => {
    const p = buildProfile({ avatars: 'paperclip' }, null);
    expect(p.lookOf({ id: 'a2', name: 'Triage', urlKey: null, avatarUrl: 'https://paperclip.example/a2.png' }).image).toBe('https://paperclip.example/a2.png');
  });

  it('gives an agent its rig only when the profile ships that rig', () => {
    const p = loadProfile(new URL('./fixtures/rig-profile', import.meta.url).pathname);
    expect(Object.keys(p.rigs ?? {})).toEqual(['walker']);
    expect(p.lookOf({ id: 'a', name: 'Scout', urlKey: 'scout', avatarUrl: null }).rig).toBe('walker');
    expect(p.lookOf({ id: 'b', name: 'Lead', urlKey: 'lead', avatarUrl: null }).rig).toBeNull();
  });
});

describe('company discovery', () => {
  const cfg = { companyId: '', companySlug: '', companyName: null } as Config;
  const acme = { id: 'c1', name: 'Acme', issuePrefix: 'ACME' }, beta = { id: 'c2', name: 'Beta', issuePrefix: 'BETA' };
  const src = (rows: Record<string, unknown>[]) => ({ listCompanies: async () => rows });

  it('takes the only company, with its prefix and name', async () => {
    expect(await resolveCompany(cfg, src([acme]))).toMatchObject({ companyId: 'c1', companySlug: 'ACME', companyName: 'Acme' });
  });
  it('picks by prefix among several, and says which exist when it cannot choose', async () => {
    expect(await resolveCompany({ ...cfg, companySlug: 'beta' }, src([acme, beta]))).toMatchObject({ companyId: 'c2' });
    await expect(resolveCompany(cfg, src([acme, beta]))).rejects.toThrow(/Acme \(ACME, c1\); Beta/);
  });
  it('keeps a named company when the lookup fails', async () => {
    const named = { ...cfg, companyId: 'c9', companySlug: 'X' };
    expect(await resolveCompany(named, { listCompanies: async () => { throw new Error('403'); } })).toBe(named);
  });
});
