import type { MessageDetail, MessageList, MessageSummary, RecentMessage, SendResult } from '../shared/types.js';
import type { TtlCache } from './cache.js';
import { degraded, errorText, getLogger, metrics } from './observability.js';
import type { RawRecord, Transport } from './paperclip.js';
import type { Relay, RelayMessage } from './relay.js';
import {
  closesOnSend, DRAFT_KEY, normalizeAttachment, normalizeComment, normalizeDraft, normalizeIssue, messageMetaOf, sentComment, sortChronological, type AgentNames,
  sentLabels,
} from './shape.js';

/**
 * The Messages page's backend. An agent in Paperclip files one
 * ticket per open needs_you thread and keeps its `reply-draft` document
 * current; this module reads those and sends through the relay. The send
 * order is the whole point: relay first, and only on success record it in
 * Paperclip (comment + done in one PATCH). A failed send writes nothing.
 *
 * A ticket of another kind can carry the same thread lines (a plan raised in
 * a group chat): its thread is read and sent to the same way, but a send
 * there only leaves the comment, because the ticket's own action is still
 * open.
 */

export class MessageError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export interface MessageDeps {
  pc: Transport;
  relay: Relay | null;
  /** Read threads through the relay but refuse every send. */
  relayReadOnly?: boolean;
  cache: TtlCache;
  names: () => Promise<AgentNames>;
  openIssues: () => Promise<RawRecord[]>;
  afterWrite: (id: string) => Promise<void>;
  publicUrl: string;
  companySlug: string;
}

const CLOSED = new Set(['done', 'cancelled']);
const log = getLogger('messages');

/** A relay row for the page: its files become attachments served through
 *  this ticket's media proxy. */
export function recentMessage(ticketId: string, m: RelayMessage): RecentMessage {
  const { media, ...rest } = m;
  if (!media?.length) return rest;
  return {
    ...rest,
    attachments: media.map((f) => ({
      id: f.id, name: f.name, contentType: f.contentType, byteSize: f.byteSize, commentId: null, createdAt: m.ts,
      url: `/api/messages/${encodeURIComponent(ticketId)}/media/${encodeURIComponent(f.id)}`,
      isHtml: /^text\/html\b/i.test(f.contentType),
    })),
  };
}

export function createMessages(d: MessageDeps) {
  const draftOf = (id: string) => d.cache.get(`detail:${id}:draft`, () => d.pc.getDocument(id, DRAFT_KEY));
  // Sends in flight, per ticket: a double click must not text someone twice.
  const sending = new Set<string>();

  const links = { publicUrl: d.publicUrl, companySlug: d.companySlug };

  function summarize(raw: RawRecord, names: AgentNames, draft: RawRecord | null, now: Date): MessageSummary | null {
    const t = normalizeIssue(raw, names, now);
    const meta = messageMetaOf(t.description);
    if (!meta) return null;
    return {
      id: t.id, identifier: t.identifier, title: t.title, status: t.status, meta, dedupeKey: t.dedupeKey, assignee: t.assignee,
      createdAt: t.createdAt, lastActivityAt: t.lastActivityAt, draft: normalizeDraft(draft),
    };
  }

  const isMessageTicket = (r: RawRecord) => !CLOSED.has(String(r.status)) && messageMetaOf(String(r.description ?? '')) !== null;

  async function list(now = new Date()): Promise<MessageList> {
    const [names, open] = await Promise.all([d.names(), d.openIssues()]);
    const tickets = open.filter(isMessageTicket);
    const drafts = await Promise.all(tickets.map((r) => draftOf(String(r.id)).catch((e: Error) => { degraded('draft', e); return null; })));
    const messages = tickets
      .map((r, i) => summarize(r, names, drafts[i], now))
      .filter((x): x is MessageSummary => x !== null)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt)); // longest-waiting first
    return { messages, fetchedAt: now.toISOString(), relay: d.relay !== null && !d.relayReadOnly, publicUrl: d.publicUrl, companySlug: d.companySlug };
  }

  async function detail(id: string, now = new Date()): Promise<MessageDetail | null> {
    const names = await d.names();
    const raw = await d.cache.get(`issue:${id}`, () => d.pc.getIssue(id));
    if (!raw) return null;
    const [draft, comments, files] = await Promise.all([
      draftOf(String(raw.id)).catch((e: Error) => { degraded('draft', e, { ticket: raw.identifier }); return null; }),
      d.cache.get(`detail:${raw.id}:comments`, () => d.pc.listComments(String(raw.id))),
      d.cache.get(`detail:${raw.id}:attachments`, async () => (await d.pc.listAttachments(String(raw.id))).map((r) => normalizeAttachment(r)))
        .catch((e: Error) => { degraded('attachments', e, { ticket: raw.identifier }); return []; }),
    ]);
    const s = summarize(raw, names, draft, now);
    if (!s) return null;
    const blocked = blockedReason(s);
    let recent: MessageDetail['recent'] = null;
    let recentError: string | null = null;
    if (!d.relay) recentError = 'No relay configured.';
    else {
      try {
        recent = (await d.relay.recent(s.meta.channel, s.meta.thread)).map((m) => recentMessage(String(raw.id), m));
      } catch (e) {
        recentError = (e as Error).message;
        degraded('thread_tail', e, { ticket: s.identifier, channel: s.meta.channel });
      }
    }
    return {
      ...s,
      comments: sortChronological(comments.map((r) => normalizeComment(r, names, files, links)).filter((x): x is NonNullable<typeof x> => x !== null)),
      recent, recentError, sendable: blocked === null, sendBlockedReason: blocked,
    };
  }

  function blockedReason(s: MessageSummary): string | null {
    if (s.meta.channel === 'gmail') return 'Email is draft-only: open it in Gmail to send.';
    if (!d.relay) return 'Sending is unavailable: no relay configured.';
    if (d.relayReadOnly) return 'Sending is off for this run (RELAY_READONLY=1).';
    if (CLOSED.has(s.status)) return 'This ticket is closed.';
    return null;
  }

  /**
   * Send, and leave a record of it in the log: a send reaches a real person
   * and cannot be taken back, so every attempt is one line saying how it
   * ended. The line names the ticket, the channel and the length, never the
   * text, the thread key or the contact.
   *  - `message sent` (info)
   *  - `message sent but not recorded in paperclip` (error): the ticket is
   *    still open with the reply already delivered; a second click would
   *    send it twice
   *  - `message send failed` (error): a read before the send or the relay
   *    itself failed (`stage`); nothing was written to Paperclip
   *  - `message send refused` (info): a guard said no; nothing left
   */
  async function send(id: string, body: { text?: unknown; kind?: unknown; draftRevision?: unknown }): Promise<SendResult> {
    const text = typeof body.text === 'string' ? body.text : '';
    const kind = body.kind === 'draft' || body.kind === 'own' ? body.kind : null;
    const what = { ticket: id, channel: 'unknown', kind: kind ?? 'unknown', chars: text.length };
    let stage: 'check' | 'relay' = 'check';
    try {
      return await attempt();
    } catch (e) {
      const refused = e instanceof MessageError;
      metrics.messageSends.inc({ channel: what.channel, kind: what.kind, outcome: refused ? 'refused' : 'failed' });
      if (refused) log.info({ ...what, status: e.status, reason: e.message }, 'message send refused');
      else log.error({ ...what, stage, error: errorText(e) }, 'message send failed');
      throw e;
    }

    async function attempt(): Promise<SendResult> {
      if (!kind) throw new MessageError(400, 'kind must be "draft" or "own"');
      if (!text.trim()) throw new MessageError(400, 'text required');
      if (sending.has(id)) throw new MessageError(409, 'a send for this ticket is already in flight');
      sending.add(id);
      try {
        // Fresh reads, not the cache: the checks below guard a real send.
        const raw = await d.pc.getIssue(id);
        if (!raw) throw new MessageError(404, 'ticket not found');
        if (typeof raw.identifier === 'string') what.ticket = raw.identifier;
        const meta = messageMetaOf(String(raw.description ?? ''));
        if (!meta) throw new MessageError(400, 'not a message ticket');
        what.channel = meta.channel;
        const closes = closesOnSend(normalizeIssue(raw, await d.names(), new Date()));
        if (CLOSED.has(String(raw.status))) throw new MessageError(409, `ticket is ${raw.status}; nothing sent`);
        if (meta.channel === 'gmail') throw new MessageError(400, 'email is draft-only; send it from Gmail');
        if (!d.relay) throw new MessageError(503, 'no relay configured');
        if (d.relayReadOnly) throw new MessageError(503, 'sending is off for this run (RELAY_READONLY=1)');

        let revision: number | undefined;
        if (kind === 'draft') {
          const draft = normalizeDraft(await d.pc.getDocument(String(raw.id), DRAFT_KEY));
          if (!draft) throw new MessageError(409, 'the ticket has no draft');
          if (body.draftRevision !== draft.revision || text !== draft.text) {
            throw new MessageError(409, `the draft changed (now rev ${draft.revision}); review it and send again`);
          }
          revision = draft.revision;
        }

        // The send. Exactly the text the browser posted; nothing is written
        // to Paperclip unless this succeeds.
        stage = 'relay';
        const started = Date.now();
        const out = await d.relay.send(meta.channel, meta.thread, text);
        const sent = { ...what, draft_revision: revision, relay_ms: Date.now() - started };

        const result: SendResult = { sent: true, id: out.id };
        try {
          // A ticket that declares its reply with a label has the label say it went.
          const kvLabels = sentLabels(raw);
          if (closes) await d.pc.updateIssue(String(raw.id), { status: 'done', comment: sentComment(text, kind, revision), ...(kvLabels ? { kvLabels } : {}) });
          else if (kvLabels) await d.pc.updateIssue(String(raw.id), { comment: sentComment(text, kind, revision), kvLabels });
          else await d.pc.createComment(String(raw.id), sentComment(text, kind, revision), []);
          metrics.messageSends.inc({ channel: what.channel, kind: what.kind, outcome: 'sent' });
          log.info(sent, 'message sent');
        } catch (e) {
          result.paperclipError = (e as Error).message;
          metrics.messageSends.inc({ channel: what.channel, kind: what.kind, outcome: 'sent_unrecorded' });
          log.error({ ...sent, error: errorText(e) }, 'message sent but not recorded in paperclip');
        }
        await d.afterWrite(String(raw.id)).catch(() => {});
        return result;
      } finally {
        sending.delete(id);
      }
    }
  }

  /** One file from a ticket's live thread, through the relay. The channel
   *  comes from the ticket, never the caller. */
  async function media(id: string, mediaId: string) {
    if (!d.relay) throw new MessageError(503, 'no relay configured');
    const raw = await d.cache.get(`issue:${id}`, () => d.pc.getIssue(id));
    const meta = raw ? messageMetaOf(String(raw.description ?? '')) : null;
    if (!meta) throw new MessageError(404, 'not a message ticket');
    return d.relay.media(meta.channel, mediaId);
  }

  return { list, detail, send, media, isMessageTicket };
}
