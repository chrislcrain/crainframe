import { describe, expect, it, vi, beforeEach } from 'vitest';

// The send log is asserted below; the logger reads its level at load.
vi.hoisted(() => {
  process.env.LOG_LEVEL = 'info';
  process.env.LOG_FORMAT = 'json';
});

import { TtlCache } from '../server/cache';
import { createMessages, MessageError } from '../server/messages';
import type { IssuePatch, RawRecord, Transport } from '../server/paperclip';
import type { Relay } from '../server/relay';
import { buildProfile } from '../server/profile';
import { cardKindOf, cardsOf, configureShape, extraActions, sentLabels, normalizeDraft, normalizeIssue, parseMessageMeta, sentComment } from '../server/shape';
import { useProfile } from './setup-profile';

beforeEach(useProfile);

const DESC = [
  '**Channel:** whatsapp',
  '**Attention:** whatsapp|120363000000000000@g.us|needs_you',
  '**Thread:** `120363000000000000@g.us`',
  '**Contact:** Ski trip',
  '**Link:** none',
  '',
  'Bob asked who is in for the January ski trip.',
].join('\n');

describe('parseMessageMeta', () => {
  it('reads the five message lines', () => {
    expect(parseMessageMeta(DESC)).toEqual({
      channel: 'whatsapp',
      attention: 'whatsapp|120363000000000000@g.us|needs_you',
      thread: '120363000000000000@g.us',
      contact: 'Ski trip',
      link: null,
    });
  });
  it('accepts bare lines and markdown links', () => {
    const m = parseMessageMeta('Channel: imessage\nThread: +15551234567\nLink: [open](https://wa.me/1)');
    expect(m).toMatchObject({ channel: 'imessage', thread: '+15551234567', link: 'https://wa.me/1', attention: null });
  });
  it('is null without Channel + Thread, or with an unknown channel', () => {
    expect(parseMessageMeta('**Source:** iMessage thread\n**Proposed action:** reply')).toBeNull();
    expect(parseMessageMeta('**Channel:** imessage')).toBeNull();
    expect(parseMessageMeta('**Channel:** signal\n**Thread:** x')).toBeNull();
    expect(parseMessageMeta('**Channel:** gmail\n**Thread:** none')).toBeNull();
  });
});

describe('drafts and the record comment', () => {
  it('normalizes the reply-draft document from either read path', () => {
    expect(normalizeDraft({ key: 'reply-draft', body: 'in!', latestRevisionNumber: 3, updatedAt: '2026-10-27T20:00:00Z' }))
      .toEqual({ text: 'in!', revision: 3, updatedAt: '2026-10-27T20:00:00Z', noReply: false });
    expect(normalizeDraft(null)).toBeNull();
    expect(normalizeDraft({ key: 'reply-draft' })).toBeNull();
  });
  it('quotes every line of what was sent', () => {
    expect(sentComment('a\nb', 'draft', 4)).toBe('Sent via crainframe (draft rev 4):\n\n> a\n> b');
    expect(sentComment('x', 'own')).toBe('Sent via crainframe (own reply):\n\n> x');
  });
});

// ------------------------------------------------------------- send flow --

function harness(opts: { status?: string; draft?: RawRecord | null; relayFails?: boolean; channel?: string; noRelay?: boolean; paperclipFails?: boolean; readOnly?: boolean; plan?: boolean } = {}) {
  const issue: RawRecord = {
    id: 'i1', identifier: 'ACME-900', title: 'Reply to Ski trip', status: opts.status ?? 'in_review',
    description: `${opts.plan ? 'Key: planner|plan|3\n\n' : ''}${opts.channel ? DESC.replace('whatsapp\n', `${opts.channel}\n`) : DESC}`, createdAt: '2026-10-27T19:00:00Z',
  };
  const log: string[] = [];
  const patches: IssuePatch[] = [];
  const pc = {
    kind: 'rest',
    listIssues: async () => [issue],
    listComments: async () => [],
    listInteractions: async () => [],
    listDocuments: async () => [],
    listAgents: async () => [],
    getIssue: async () => issue,
    getDocument: async () => (opts.draft === undefined ? { key: 'reply-draft', body: 'count me in!', latestRevisionNumber: 2 } : opts.draft),
    createComment: async (_id: string, body: string) => { log.push(`comment:${body}`); return {}; },
    respondInteraction: async () => ({}),
    acceptInteraction: async () => ({}),
    rejectInteraction: async () => ({}),
    updateIssue: async (_id: string, patch: IssuePatch) => {
      log.push('paperclip');
      if (opts.paperclipFails) throw new Error('PATCH failed');
      patches.push(patch);
      return {};
    },
  } as unknown as Transport;
  const relay: Relay = {
    recent: async () => [
      { fromMe: false, sender: 'Bob', text: 'changed the chat background.', ts: '2026-10-27T20:00:00Z', event: true },
      { fromMe: false, sender: 'Bob', text: '', ts: '2026-10-27T20:01:00Z', media: [{ id: 'at_0_I', contentType: 'image/jpeg', name: 'IMG.jpeg', byteSize: 9 }] },
    ],
    media: async (channel, id) => { log.push(`media:${channel}:${id}`); return { contentType: 'image/jpeg', filename: 'IMG.jpeg', data: new ArrayBuffer(3) }; },
    send: async (channel, thread, text) => {
      log.push(`relay:${channel}:${thread}:${text}`);
      if (opts.relayFails) throw new Error('channel unreachable');
      return { id: 'MSG-1' };
    },
  };
  const m = createMessages({
    pc, relay: opts.noRelay ? null : relay, relayReadOnly: opts.readOnly, cache: new TtlCache(60_000), names: async () => ({}),
    openIssues: async () => [issue], afterWrite: async () => {}, publicUrl: 'https://p', companySlug: 'ACME',
  });
  return { m, log, patches };
}

describe('send', () => {
  it('sends the draft through the relay, then records it and closes the ticket', async () => {
    const { m, log, patches } = harness();
    const out = await m.send('i1', { kind: 'draft', text: 'count me in!', draftRevision: 2 });
    expect(out).toEqual({ sent: true, id: 'MSG-1' });
    expect(log).toEqual(['relay:whatsapp:120363000000000000@g.us:count me in!', 'paperclip']);
    expect(patches[0]).toEqual({ status: 'done', comment: 'Sent via crainframe (draft rev 2):\n\n> count me in!' });
  });
  it('sends an own reply exactly as typed', async () => {
    const { m, log, patches } = harness();
    await m.send('i1', { kind: 'own', text: '  nah, not this year  ' });
    expect(log[0]).toBe('relay:whatsapp:120363000000000000@g.us:  nah, not this year  ');
    expect(patches[0].comment).toMatch(/^Sent via crainframe \(own reply\)/);
  });
  it('writes nothing to Paperclip when the relay fails', async () => {
    const { m, log } = harness({ relayFails: true });
    await expect(m.send('i1', { kind: 'own', text: 'x' })).rejects.toThrow(/unreachable/);
    expect(log).toEqual(['relay:whatsapp:120363000000000000@g.us:x']);
  });
  it('refuses a stale draft revision or edited draft text, without sending', async () => {
    const { m, log } = harness();
    await expect(m.send('i1', { kind: 'draft', text: 'count me in!', draftRevision: 1 })).rejects.toMatchObject({ status: 409 });
    await expect(m.send('i1', { kind: 'draft', text: 'something else', draftRevision: 2 })).rejects.toMatchObject({ status: 409 });
    expect(log).toEqual([]);
  });
  it('refuses closed tickets, gmail, and a missing relay', async () => {
    await expect(harness({ status: 'done' }).m.send('i1', { kind: 'own', text: 'x' })).rejects.toMatchObject({ status: 409 });
    await expect(harness({ channel: 'gmail' }).m.send('i1', { kind: 'own', text: 'x' })).rejects.toMatchObject({ status: 400 });
    await expect(harness({ noRelay: true }).m.send('i1', { kind: 'own', text: 'x' })).rejects.toMatchObject({ status: 503 });
  });
  it('rejects bad input', async () => {
    const { m } = harness();
    await expect(m.send('i1', { kind: 'own', text: '   ' })).rejects.toBeInstanceOf(MessageError);
    await expect(m.send('i1', { kind: 'nope', text: 'x' })).rejects.toBeInstanceOf(MessageError);
  });
  it('reports a Paperclip failure after a successful send instead of hiding it', async () => {
    const { m, log } = harness({ paperclipFails: true });
    const out = await m.send('i1', { kind: 'own', text: 'x' });
    expect(out).toMatchObject({ sent: true, id: 'MSG-1', paperclipError: 'PATCH failed' });
    expect(log[0]).toMatch(/^relay:/);
  });
});

describe('a card of another kind that carries a thread', () => {
  // A plan raised in a chat: a calendar card first, by its key, though it has
  // the message lines too.
  const plans = buildProfile({
    messages: true,
    kinds: [
      { key: 'calendar', flow: 'calendar', match: [{ key: '\\|plan\\|' }, { assignee: '\\bplanner\\b' }] },
      { key: 'reply', flow: 'reply', match: { message: true } },
      { key: 'do', flow: 'task' },
    ],
  }, null);
  const use = () => configureShape({ messages: true, briefsTitle: null, ignoreTitles: [], kinds: plans.kinds });
  const issue = (description: string, assignee?: string) => normalizeIssue(
    { id: 'i', identifier: 'ACME-1', title: 't', status: 'in_review', description, createdAt: '2026-10-27T19:00:00Z', ...(assignee ? { assigneeAgentId: 'a1' } : {}) },
    assignee ? { a1: assignee } : {}, new Date('2026-10-27T20:00:00Z'),
  );
  it('takes the first kind any of whose rules match', () => {
    use();
    expect(cardKindOf(issue(`Key: planner|plan|3\n\n${DESC}`)).key).toBe('calendar');
    expect(cardKindOf(issue('Nothing special', 'Planner')).key).toBe('calendar');
    expect(cardKindOf(issue(DESC)).key).toBe('reply');
    expect(cardKindOf(issue('Nothing special')).key).toBe('do');
  });
  it('sends to the thread and leaves the ticket open, with a record of what went', async () => {
    use();
    const { m, log, patches } = harness({ plan: true });
    const out = await m.send('i1', { kind: 'own', text: 'in for Sunday' });
    expect(out).toEqual({ sent: true, id: 'MSG-1' });
    expect(log).toEqual(['relay:whatsapp:120363000000000000@g.us:in for Sunday', 'comment:Sent via crainframe (own reply):\n\n> in for Sunday']);
    expect(patches).toEqual([]);
  });
  it('reads the message lines when they are written as a list', () => {
    expect(parseMessageMeta('- **Channel:** whatsapp\n- **Thread:** 120363000000000000@g.us\n- **Contact:** Robin')).toMatchObject({ channel: 'whatsapp', thread: '120363000000000000@g.us', contact: 'Robin' });
  });
  it('takes a reply ticket filed under a card into that card', () => {
    use();
    const now = new Date('2026-10-27T20:00:00Z');
    const raw = (id: string, over: Record<string, unknown>) => ({ id, identifier: `ACME-${id}`, title: `t${id}`, status: 'in_review', description: 'Nothing special', createdAt: `2026-10-27T19:0${id}:00Z`, ...over });
    const tasks = [
      raw('1', { assigneeAgentId: 'a1' }),
      raw('2', { parentId: '1', description: DESC }),
      raw('3', { description: 'Channel: imessage\nThread: +15550100\nContact: Sam' }),
    ].map((r) => normalizeIssue(r, { a1: 'Planner' }, now));
    const cards = cardsOf(tasks);
    expect(cards.map((c) => [c.identifier, c.kind, c.channel !== null, c.replyId])).toEqual([['ACME-3', 'reply', true, null], ['ACME-1', 'calendar', true, '2']]);
    // Once the reply ticket closes, the card is as it was.
    const after = cardsOf(tasks.map((t) => (t.id === '2' ? { ...t, status: 'done' as const } : t)));
    expect(after.find((c) => c.id === '1')).toMatchObject({ channel: null, replyId: null });
  });
  it('lets action labels decide what a card is, on the ticket and on those filed under it', () => {
    use();
    const now = new Date('2026-10-27T20:00:00Z');
    const raw = (id: string, over: Record<string, unknown>) => ({ id, identifier: `ACME-${id}`, title: `t${id}`, status: 'in_review', description: 'Nothing special', createdAt: `2026-10-27T19:0${id}:00Z`, ...over });
    const shape = (rows: Record<string, unknown>[]) => rows.map((r) => normalizeIssue(r, { a1: 'Planner' }, now));
    // A plain ticket labelled as two actions, one of them unknown to the profile.
    const tasks = shape([
      raw('1', { kvLabels: { 'action.calendar': 'proposed', 'action.sign': 'open', other: 'x' } }),
      raw('2', { parentId: '1', description: DESC, kvLabels: { 'action.reply': 'drafted' } }),
      raw('3', { assigneeAgentId: 'a1', kvLabels: { 'action.calendar': 'accepted', 'action.do': 'open' } }),
    ]);
    expect(tasks[0].actions).toEqual({ calendar: 'proposed', sign: 'open' });
    expect(extraActions(tasks)).toEqual(['sign']);
    const cards = cardsOf(tasks);
    expect(cards.map((c) => [c.identifier, c.kind, c.flow, c.kinds, c.replyId])).toEqual([
      ['ACME-3', 'do', 'task', ['do'], null],
      ['ACME-1', 'calendar', 'calendar', ['calendar', 'reply', 'sign'], '2'],
    ]);
    // The reply goes out: the label closes, and the card is no longer a reply.
    const after = cardsOf(shape([
      raw('1', { description: DESC, kvLabels: { 'action.calendar': 'proposed', 'action.reply': 'sent' } }),
    ]));
    expect(after[0]).toMatchObject({ kind: 'calendar', kinds: ['calendar'], channel: null });
    expect(sentLabels({ kvLabels: { 'action.reply': 'drafted' } })).toEqual({ 'action.reply': 'sent' });
    expect(sentLabels({ kvLabels: { 'action.reply': 'sent' } })).toBeNull();
    expect(sentLabels({})).toBeNull();
  });
  it('still closes a plain reply ticket under the same profile', async () => {
    use();
    const { m, patches } = harness();
    await m.send('i1', { kind: 'own', text: 'ok' });
    expect(patches[0].status).toBe('done');
  });
});

describe('read-only relay', () => {
  it('refuses to send and writes nothing, but still reads', async () => {
    const { m, log } = harness({ readOnly: true });
    await expect(m.send('i1', { kind: 'own', text: 'x' })).rejects.toMatchObject({ status: 503 });
    expect(log).toEqual([]);
    expect((await m.list()).relay).toBe(false);
  });
});

describe('thread tail', () => {
  it('passes events through and serves files from the ticket\'s channel', async () => {
    const { m, log } = harness();
    const d = await m.detail('i1');
    expect(d!.recent![0]).toEqual({ fromMe: false, sender: 'Bob', text: 'changed the chat background.', ts: '2026-10-27T20:00:00Z', event: true });
    expect(d!.recent![1].attachments).toEqual([{
      id: 'at_0_I', name: 'IMG.jpeg', contentType: 'image/jpeg', byteSize: 9, commentId: null, createdAt: '2026-10-27T20:01:00Z',
      url: '/api/messages/i1/media/at_0_I', isHtml: false,
    }]);
    expect((await m.media('i1', 'at_0_I')).filename).toBe('IMG.jpeg');
    expect(log).toEqual(['media:whatsapp:at_0_I']);
  });
});

describe('list', () => {
  it('lists open message tickets with their drafts', async () => {
    const { m } = harness();
    const l = await m.list(new Date('2026-10-27T22:00:00Z'));
    expect(l.relay).toBe(true);
    expect(l.messages).toHaveLength(1);
    expect(l.messages[0]).toMatchObject({ identifier: 'ACME-900', meta: { channel: 'whatsapp' }, draft: { text: 'count me in!', revision: 2 } });
  });
});

describe('send log', () => {
  /** The `messages` lines one send wrote to stdout. */
  async function logged(run: () => Promise<unknown>) {
    const raw: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: string | Uint8Array) => { raw.push(String(c)); return true; }) as typeof process.stdout.write);
    try {
      await run().catch(() => {});
    } finally {
      spy.mockRestore();
    }
    const text = raw.join('');
    const lines = text.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.logger === 'messages');
    return { text, lines };
  }

  it('records a send by ticket, channel and length, never its text, thread or contact', async () => {
    const { m } = harness();
    const { text, lines } = await logged(() => m.send('i1', { kind: 'draft', text: 'count me in!', draftRevision: 2 }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'info', msg: 'message sent', ticket: 'ACME-900', channel: 'whatsapp', kind: 'draft', draft_revision: 2, chars: 12 });
    expect(text).not.toMatch(/count me in|120363000000000000|Ski trip/);
  });
  it('a relay failure is an error naming the stage', async () => {
    const { m } = harness({ relayFails: true });
    const { lines } = await logged(() => m.send('i1', { kind: 'own', text: 'x' }));
    expect(lines.map((l) => [l.level, l.msg, l.stage, l.error])).toEqual([['error', 'message send failed', 'relay', 'channel unreachable']]);
  });
  it('a delivered reply Paperclip did not record is an error of its own', async () => {
    const { m } = harness({ paperclipFails: true });
    const { lines } = await logged(() => m.send('i1', { kind: 'own', text: 'x' }));
    expect(lines.map((l) => [l.level, l.msg])).toEqual([['error', 'message sent but not recorded in paperclip']]);
  });
  it('a refused send says which guard refused it', async () => {
    const { m } = harness({ status: 'done' });
    const { lines } = await logged(() => m.send('i1', { kind: 'own', text: 'x' }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'info', msg: 'message send refused', status: 409, reason: 'ticket is done; nothing sent', ticket: 'ACME-900' });
  });
});
