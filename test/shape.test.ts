import { readFileSync } from 'node:fs';
import { describe, expect, it, beforeEach } from 'vitest';
import {
  agentInfos, chatTitle, dedupeKeyOf, inlineSafe, normalizeAttachment, resolveLinks, agentNames, isRoutine, normalizeComment, normalizeInteraction, normalizeIssue, parseDeadline, parseSections, resolutionOf,
} from '../server/shape';
import { useProfile } from './setup-profile';

beforeEach(useProfile);

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8'));
const NOW = new Date('2026-10-25T23:40:00-04:00');
const names = agentNames(fx('agents.json'));

describe('parseSections', () => {
  it('splits the filing layout out of a ticket', () => {
    const s = parseSections(fx('issue-acme-548.json').description);
    expect(s.source).toMatch(/^Email thread with Dana Example/);
    expect(s.whatChanged).toMatch(/^Dana wrote today/);
    expect(s.whyItMatters).toMatch(/^She leaves town tomorrow/);
    expect(s.proposedAction).toMatch(/^Reply to Dana proposing/);
    expect(s.deadline).toBe('none (she is traveling from 10/19).');
    expect(s.rest).toBeUndefined();
  });
  it('keeps multi-line sections together and leaves free text in rest', () => {
    const s = parseSections('Intro line.\n\n**Source:** a\nmore a\n\n**Deadline:** Nov 6\n');
    expect(s.rest).toBe('Intro line.');
    expect(s.source).toBe('a\nmore a');
    expect(s.deadline).toBe('Nov 6');
  });
  it('accepts bare headings', () => {
    expect(parseSections('Proposed action: do the thing').proposedAction).toBe('do the thing');
  });
});

describe('parseDeadline', () => {
  it('none -> null', () => {
    expect(parseDeadline('none', NOW)).toBeNull();
    expect(parseDeadline('none (he is traveling from 10/19).', NOW)).toBeNull();
    expect(parseDeadline(undefined, NOW)).toBeNull();
  });
  it('month names infer the year from now', () => {
    expect(parseDeadline('Nov 6', NOW)).toBe('2026-11-06');
    expect(parseDeadline('by Friday Nov 6 at 5pm', NOW)).toBe('2026-11-06T17:00');
    expect(parseDeadline('Jan 3', NOW)).toBe('2027-01-03');
  });
  it('slash dates and times', () => {
    expect(parseDeadline('Mon 10/26 11:59pm ET', NOW)).toBe('2026-10-26T23:59');
    expect(parseDeadline('11/6/2026', NOW)).toBe('2026-11-06');
  });
  it('iso', () => {
    expect(parseDeadline('2026-12-01', NOW)).toBe('2026-12-01');
  });
  it('garbage -> null', () => {
    expect(parseDeadline('soon', NOW)).toBeNull();
  });
});

describe('normalizers', () => {
  it('issue', () => {
    const t = normalizeIssue(fx('issue-acme-548.json'), names, NOW);
    expect(t.identifier).toBe('ACME-548');
    expect(t.status).toBe('in_review');
    expect(t.assignee?.name).toBe('Lead');
    expect(t.deadline).toBeNull();
    expect(t.routine).toBe(false);
  });
  it('routine titles', () => {
    expect(isRoutine('Watcher cycle')).toBe(true);
    expect(isRoutine('Responder cycle')).toBe(true);
    expect(isRoutine('Style guide')).toBe(true);
    expect(isRoutine('Financial Advisor cycle')).toBe(true);
    expect(isRoutine('Payments ledger')).toBe(true);
    expect(isRoutine('Pay Sam for the bike cycle')).toBe(false);
    expect(isRoutine('Plan the billing cycle review')).toBe(false);
    expect(isRoutine('Reply to Dana')).toBe(false);
  });
  it('comments carry agent names', () => {
    const cs = fx('comments-acme-548.json').map((r: Record<string, unknown>) => normalizeComment(r, names));
    expect(cs.every(Boolean)).toBe(true);
    expect(new Set(cs.map((c: { author: { name: string } }) => c.author.name))).toEqual(new Set(['Lead', 'Scout']));
  });
  it('question card', () => {
    const is = fx('interactions-acme-548.json').map((r: Record<string, unknown>) => normalizeInteraction(r, names));
    const pending = is.find((i: { status: string }) => i.status === 'pending');
    expect(pending.kind).toBe('ask_user_questions');
    expect(pending.questions).toHaveLength(1);
    expect(pending.questions[0].options.map((o: { id: string }) => o.id)).toEqual(['handled', 'this-week', 'next-weekend', 'ask']);
    expect(pending.questions[0].allowOther).toBe(true);
    expect(pending.createdBy.name).toBe('Lead');
    expect(pending.resolution).toBeNull();
  });
  it('resolved cards say how they ended', () => {
    const is = fx('interactions-acme-548.json').map((r: Record<string, unknown>) => normalizeInteraction(r, names));
    const withdrawn = is.find((i: { status: string }) => i.status === 'cancelled');
    expect(withdrawn.resolution).toBe('**Withdrawn:** Day options (10/18-10/25) are now past; replacing with a refreshed card.');
    expect(withdrawn.resolvedBy.name).toBe('Lead');
  });
  it('answers render as the option labels picked', () => {
    const raw = fx('interactions-acme-548.json')[0];
    const answered = { ...raw, status: 'answered', result: { outcome: 'answered', answers: [{ questionId: 'day', optionIds: ['sat'], otherText: 'after 2pm' }] } };
    expect(resolutionOf(answered)).toBe('**Answered:** Sat 10/24; after 2pm');
  });
  it('an agent run holding the ticket means working', () => {
    expect(normalizeIssue(fx('issue-acme-548.json'), names, NOW).working).toBe(false);
    expect(normalizeIssue({ ...fx('issue-acme-548.json'), executionRunId: 'run-1' }, names, NOW).working).toBe(true);
  });
});

describe('postgres rows', async () => {
  const { rowToRecord, splitSsl } = await import('../server/postgres');
  it('strips sslmode so node-postgres does not force verification', () => {
    const r = splitSsl('postgresql://u:p@h:1/db?sslmode=require');
    expect(r.connectionString).toBe('postgresql://u:p@h:1/db');
    expect(r.ssl).toEqual({ rejectUnauthorized: false });
    expect(splitSsl('postgresql://u:p@h:1/db?sslmode=disable').ssl).toBeUndefined();
  });
  it('camelCases columns and serializes dates like the API', () => {
    const r = rowToRecord({ issue_id: 'x', created_at: new Date('2026-10-25T00:00:00Z'), payload: { a: 1 }, deleted_at: null });
    expect(r).toEqual({ issueId: 'x', createdAt: '2026-10-25T00:00:00.000Z', payload: { a: 1 }, deletedAt: null });
  });
});

describe('chats and agents', () => {
  it('titles a chat from its first line', () => {
    expect(chatTitle('  **Can you** check the visa rules?\nMore detail')).toBe('Can you check the visa rules?');
    const long = chatTitle('word '.repeat(40));
    expect(long.length).toBeLessThanOrEqual(81);
    expect(long.endsWith('…')).toBe(true);
    expect(chatTitle('# \n')).toBe('New chat');
  });
  it('lists live agents by name', () => {
    expect(agentInfos([
      { id: 'b', name: 'Watcher', status: 'idle', role: 'general', title: null },
      { id: 'a', name: 'Responder', status: 'running', role: null, title: 'Replies' },
      { id: 'c', name: 'Old', status: 'terminated' },
    ]).map((a) => a.name)).toEqual(['Responder', 'Watcher']);
  });
});

describe('attachments', () => {
  it('normalizes upstream records and points at our proxy', () => {
    const a = normalizeAttachment({
      id: '0b8f3c5e-1111-4222-8333-944445555666', originalFilename: 'visa.pdf', contentType: 'application/pdf',
      byteSize: 2048, issueCommentId: null, createdAt: '2026-10-28T00:00:00Z',
    });
    expect(a).toEqual({
      id: '0b8f3c5e-1111-4222-8333-944445555666', name: 'visa.pdf', contentType: 'application/pdf', byteSize: 2048,
      commentId: null, createdAt: '2026-10-28T00:00:00Z', url: '/api/attachments/0b8f3c5e-1111-4222-8333-944445555666',
      isHtml: false,
    });
  });
  it('binds files to their comment', () => {
    const files = [normalizeAttachment({ id: 'f1', issueCommentId: 'c1' }), normalizeAttachment({ id: 'f2', issueCommentId: null })];
    expect(normalizeComment({ id: 'c1', body: 'see attached', authorUserId: 'u' }, {}, files)?.attachments.map((f) => f.id)).toEqual(['f1']);
  });
  it('renders only plain types inline', () => {
    expect(inlineSafe('image/png')).toBe(true);
    expect(inlineSafe('application/pdf; charset=binary')).toBe(true);
    expect(inlineSafe('text/html')).toBe(false);
    expect(inlineSafe('image/svg+xml')).toBe(false);
  });
});

describe('links to Paperclip', () => {
  const links = { publicUrl: 'https://paperclip.example.com', companySlug: 'ACME' };
  const html = normalizeAttachment({
    id: 'aaaaaaaa-2222-4333-8444-555555555555', issueId: 'bbbbbbbb-2222-4333-8444-555555555555',
    originalFilename: 'week-ahead-2026-10-28.html', contentType: 'text/html', byteSize: 13157, issueCommentId: null,
  });
  const png = normalizeAttachment({ id: '11111111-2222-4333-8444-555555555555', originalFilename: 'map.png', contentType: 'image/png' });
  // An agent's reply with an issue-level file linked in prose.
  const body = 'Here is the week-ahead plan as an HTML page: [Week ahead plan (Oct 28 - Nov 9)](/api/attachments/aaaaaaaa-2222-4333-8444-555555555555/content). See also [ACME-775](/ACME/issues/ACME-775).';

  it('points HTML artifacts at our proxy, which downloads them', () => {
    expect(html.isHtml).toBe(true);
    const out = resolveLinks(body, [html, png], links);
    expect(out).toContain('](/api/attachments/aaaaaaaa-2222-4333-8444-555555555555)');
    expect(out).toContain('](https://paperclip.example.com/ACME/issues/ACME-775)');
  });
  it('keeps other files on our proxy, and unknown ids on Paperclip', () => {
    expect(resolveLinks('![m](/api/attachments/11111111-2222-4333-8444-555555555555/content)', [png], links))
      .toBe('![m](/api/attachments/11111111-2222-4333-8444-555555555555)');
    expect(resolveLinks('[x](/api/attachments/99999999-2222-4333-8444-555555555555/content?download=1)', [], links))
      .toBe('[x](https://paperclip.example.com/api/attachments/99999999-2222-4333-8444-555555555555/content?download=1)');
  });
  it('shows a linked issue-level file under the comment that links it', () => {
    const c = normalizeComment({ id: 'c9', body, authorAgentId: 'a' }, {}, [html, png], links);
    expect(c?.attachments.map((a) => a.name)).toEqual(['week-ahead-2026-10-28.html']);
    expect(c?.body).not.toContain('/content)');
  });
});

describe('dedupeKeyOf', () => {
  it('prefers the Key line, then Attention, then the attention item in the Source prose', () => {
    expect(dedupeKeyOf('**Key:** `canvas|123|456`\n**Attention:** gmail|a|needs_you')).toBe('canvas|123|456');
    expect(dedupeKeyOf('**Channel:** imessage\n**Attention:** imessage|+15550100|needs_you')).toBe('imessage|+15550100|needs_you');
    expect(dedupeKeyOf('**Source:** iMessage thread +15550100 (Sam Example). The attention item imessage|+15550100|needs_you, last message')).toBe('imessage|+15550100|needs_you');
    expect(dedupeKeyOf('**Source:** Gmail thread. Attention item `gmail|1A00000000000022|needs_you`, created')).toBe('gmail|1a00000000000022|needs_you');
    expect(dedupeKeyOf('**Source:** iMessage with Sam. Attention item `imessage|sam@example.com|needs_you`, updated')).toBe('imessage|sam@example.com|needs_you');
    expect(dedupeKeyOf('**Key:** none\nNothing else')).toBeNull();
    expect(dedupeKeyOf('Plain ticket')).toBeNull();
  });
});
