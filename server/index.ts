import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { Activity, AgentRun, Artifact, Board, DocumentBody, Answer, Attachment, TaskDetail, TaskList, Transcript } from '../shared/types.js';
import { TtlCache } from './cache.js';
import { loadConfig, resolveCompany } from './config.js';
import { loadProfile, type Profile } from './profile.js';
import { createLive } from './live.js';
import { createSettings } from './settings.js';
import { createMessages, MessageError } from './messages.js';
import { annotate, degraded, errorText, getLogger, httpObservability, metrics, setupObservability, type ObservedEnv } from './observability.js';
import { configureHousekeeping, createTransport, isHousekeepingKey, PaperclipError, safeName, type RawRecord, type UploadFile } from './paperclip.js';
import { createRelay, RelayError } from './relay.js';
import {
  agentInfos, agentNames, agentNodes, cardsOf, chatTitle, conversationsOf, DRAFT_KEY, duplicateComment, isPlumbing, inlineSafe, normalizeArtifact, normalizeAttachment, normalizeComment, normalizeDocument, normalizeInteraction, normalizeIssue, sortChronological,
  addressComment, askTicket, askedNote, helpersOf, pendingAsk, resolveLinks, briefKey, configureShape, isLiveRun, normalizeBrief, normalizeRun, parseTranscript,
  extraActions,
  ACTION_PREFIX,
} from './shape.js';
import { mentionedAgents } from '../shared/mentions.js';

/**
 * crainframe server: a thin backend for the page. Reads fan out to Paperclip
 * and are memoized for CACHE_TTL_MS; writes pass straight through and drop
 * the affected cache entries so the next read shows Paperclip's own copy.
 * There is no store of our own.
 */

const OPEN = ['backlog', 'todo', 'in_progress', 'in_review', 'blocked'];
const CLOSED = ['done', 'cancelled'];
const CLOSED_WINDOW_DAYS = 7;
const THREAD_MAX_AGE_MS = 2_000;
// Runs change as agents work; a brief at most once per briefing cycle.
const RUNS_MAX_AGE_MS = 10_000;
const BRIEF_MAX_AGE_MS = 30_000;
/** Most of a run log read in one go; past this the transcript says it was cut. */
const RUN_LOG_MAX_BYTES = 4 * 1024 * 1024;
const DISMISS_COMMENT = 'Dismissed from crainframe.';
const DONE_COMMENT = 'Done: ticked off in crainframe.';
const MAX_NOTE = 4000;
/** What a new conversation asks for; an artifact request says where to put it. */
const ARTIFACT_ASK = 'Please write this up as a document on this ticket (an issue document), and link it in your reply.';
// Upstream's default cap (PAPERCLIP_ATTACHMENT_MAX_BYTES); checked here so a
// too-big file fails before it crosses the wire twice.
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_FILES = 20;
/** Cards whose waiting question is read for the board, and how old that read may be. */
const MAX_CARD_ASKS = 30, CARD_ASK_MAX_AGE_MS = 15_000;
const MAX_ADDRESSEES = 10;
const log = getLogger('server');
const warmLog = getLogger('warmer');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The `file` fields of a multipart body, size-checked. */
async function filesOf(form: Record<string, unknown>): Promise<UploadFile[]> {
  const raw = form.file ?? form['file[]'];
  const list = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((f): f is File => f instanceof File);
  if (list.length > MAX_FILES) throw new PaperclipError(400, `at most ${MAX_FILES} files at once`);
  return Promise.all(list.map(async (f) => {
    if (f.size > MAX_UPLOAD_BYTES) throw new PaperclipError(413, `${f.name} is over the 10 MB limit`);
    if (f.size === 0) throw new PaperclipError(400, `${f.name} is empty`);
    return { name: f.name, contentType: f.type || 'application/octet-stream', data: Buffer.from(await f.arrayBuffer()) };
  }));
}

/** Headers for a file served from our origin: only plain images, PDFs and
 *  text render inline; everything else downloads, sandboxed either way. */
function fileHeaders(contentType: string, filename: string | null | undefined): Record<string, string> {
  const type = contentType.split(';')[0].trim().toLowerCase();
  const name = safeName(filename ?? 'file');
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return {
    'Content-Type': inlineSafe(type) ? contentType : 'application/octet-stream',
    'Content-Disposition': `${inlineSafe(type) ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
    'Cache-Control': 'private, max-age=3600',
  };
}

const PROFILE_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
};

export function buildApp(cfg = loadConfig(), profile: Profile = loadProfile(cfg.profileDir)) {
  // How this instance's tickets are read: set before anything is shaped.
  configureShape({ messages: profile.messages, briefsTitle: profile.briefsTitle, ignoreTitles: profile.ignoreTitles, kinds: profile.kinds, hideText: profile.hideText });
  configureHousekeeping(profile.ignoreDocumentKeys, profile.ignoreDocumentPrefixes);
  const pc = createTransport(cfg);
  const links = { publicUrl: cfg.publicUrl, companySlug: cfg.companySlug };
  const cache = new TtlCache(cfg.cacheTtlMs);
  const settings = createSettings({ pc, cache });
  const app = new Hono<ObservedEnv>();
  // First, so it sees every request: the request line and the HTTP metrics.
  // The health probe is neither logged nor counted.
  app.use('*', httpObservability(['/api/health']));

  const agentRows = () => cache.get('agents:raw', () => pc.listAgents());
  const names = () => cache.get('agents', async () => agentNames(await agentRows()));
  /** The ids of the agents tagged with `@` in something a person typed. */
  const mentioned = (text: string, agents: Record<string, string>) =>
    mentionedAgents(text, Object.entries(agents).map(([id, name]) => ({ id, name }))).map((a) => a.id);
  // Closed tickets are only ever shown for the last week, so only that week
  // is read. The cutoff is rounded to the hour; loadList trims to the minute.
  const closedSince = (now = Date.now()) => new Date(Math.floor(now / 3600e3) * 3600e3 - CLOSED_WINDOW_DAYS * 86400e3);
  const loadOpen = () => pc.listIssues(OPEN);
  const loadClosed = () => pc.listIssues(CLOSED, { closedSince: closedSince() });
  const openIssues = () => cache.get('issues:open', loadOpen);
  const closedIssues = () => cache.get('issues:closed', loadClosed);
  // The relay only exists on an instance that uses the message contract.
  const relay = profile.messages && cfg.relayUrl && cfg.relayToken ? createRelay(cfg.relayUrl, cfg.relayToken) : null;
  // Who is at the keyboard: the profile's word, else the first name on the key's Paperclip account.
  const owner = () => cache.get('owner', async (): Promise<string | null> => {
    if (profile.owner) return profile.owner;
    const me = await pc.whoami().catch(() => null);
    return typeof me?.name === 'string' && me.name.trim() ? me.name.trim().split(/\s+/)[0] : null;
  }, 3600e3);

  async function loadList(now = new Date()): Promise<TaskList> {
    const [agents, rows, open, closed] = await Promise.all([names(), agentRows(), openIssues(), closedIssues()]);
    const cutoff = now.getTime() - CLOSED_WINDOW_DAYS * 86400e3;
    const recentClosed = closed.filter((r) => {
      const t = (r.completedAt ?? r.cancelledAt ?? r.updatedAt) as string | undefined;
      return t && new Date(t).getTime() >= cutoff;
    });
    // Message tickets have their own page (/messages); keep them out of this list.
    // Message tickets have their own filter; the settings ticket is ours, not work.
    const tasks = [...open, ...recentClosed].filter((r) => !isPlumbing(String(r.title)))
      .map((r) => normalizeIssue(r, agents, now)).filter((t) => !t.message);
    return { tasks, agents, agentList: agentInfos(rows), fetchedAt: now.toISOString(), transport: pc.kind, publicUrl: cfg.publicUrl, companySlug: cfg.companySlug };
  }

  // Everything the page draws at once: the chart, the cards, each ticket as
  // a conversation, and the pins. Message tickets are in here too.
  async function loadBoard(now = new Date()): Promise<Board> {
    const [agents, rows, open, closed, pins, who] = await Promise.all([names(), agentRows(), openIssues(), closedIssues(), settings.pins(), owner()]);
    const tasks = [...open, ...closed].map((r) => normalizeIssue(r, agents, now));
    // Paperclip hands out avatar paths relative to itself.
    const nodes = agentNodes(rows, (a) => profile.lookOf({ ...a, avatarUrl: a.avatarUrl?.startsWith('/') ? cfg.publicUrl + a.avatarUrl : a.avatarUrl }));
    const urlKeys = new Map(rows.map((r) => [String(r.id), typeof r.urlKey === 'string' ? r.urlKey : null]));
    const chief = nodes.find((n) => profile.isChief({ id: n.id, name: n.name, urlKey: urlKeys.get(n.id) ?? null }))
      ?? nodes.find((n) => n.role === 'ceo') ?? nodes.find((n) => !n.reportsTo) ?? nodes[0] ?? null;
    // A card that waits on an answer says what is being asked, in the agent's own words.
    const cards = cardsOf(tasks);
    await Promise.all(cards.slice(0, MAX_CARD_ASKS).filter((c) => c.flow !== 'reply').map(async (c) => {
      const asks = await cache.get(`detail:${c.id}:interactions`, () => pc.listInteractions(c.id), CARD_ASK_MAX_AGE_MS).catch(() => []);
      const ask = pendingAsk(asks);
      if (ask) c.sub = ask;
    }));
    return {
      agents: nodes, cards, conversations: conversationsOf(tasks), pins,
      fetchedAt: now.toISOString(), publicUrl: cfg.publicUrl, companySlug: cfg.companySlug, companyName: cfg.companyName,
      // The profile's kinds, then one for every action label seen that is none of them.
      kinds: [
        ...profile.kinds.map(({ key, label, flow, icon, tone, states }) => ({ key, label, flow, icon, tone, states })),
        ...extraActions(tasks).map((key) => ({ key, label: key.replace(/[-_.]+/g, ' ').replace(/^./, (ch) => ch.toUpperCase()), flow: 'task' as const, icon: 'needs' as const, tone: '#9aa4b8', states: null })),
      ],
      calendars: profile.calendars,
      chiefId: chief?.id ?? null, owner: who,
      rigs: profile.rigs ? { css: '/profile/rigs/rigs.css', defs: profile.rigs } : null,
      canSend: Boolean(relay) && !cfg.relayReadOnly && !cfg.readOnly, readOnly: cfg.readOnly,
    };
  }

  const live = createLive({
    pc, names, intervalMs: cfg.liveIntervalMs,
    issues: async () => [...(await openIssues()), ...(await closedIssues())],
  });

  // An open ticket is a live conversation: the page polls it, and every read
  // must show what Paperclip has now, not what the warmer last saw. Each read
  // is one indexed query per table, so this is cheap; the cache only shares
  // a load between the poller and the warmer.
  async function loadDetail(id: string, now = new Date()): Promise<TaskDetail | null> {
    const agents = await names();
    const [issue, comments, interactions, documents, files, open, closed] = await Promise.all([
      cache.get(`issue:${id}`, () => pc.getIssue(id), THREAD_MAX_AGE_MS),
      cache.get(`detail:${id}:comments`, () => pc.listComments(id), THREAD_MAX_AGE_MS),
      cache.get(`detail:${id}:interactions`, () => pc.listInteractions(id), THREAD_MAX_AGE_MS),
      cache.get(`detail:${id}:documents`, () => pc.listDocuments(id)),
      attachmentsOf(id),
      openIssues(), closedIssues(),
    ]);
    if (!issue) return null;
    return {
      ...normalizeIssue(issue, agents, now),
      helpers: helpersOf(issue, [...open, ...closed], agents, now),
      comments: sortChronological(comments.map((r) => normalizeComment(r, agents, files, links)).filter((x): x is NonNullable<typeof x> => x !== null)),
      interactions: sortChronological(interactions.map((r) => normalizeInteraction(r, agents))),
      documents: documents.map(normalizeDocument),
      attachments: files.filter((a) => a.commentId === null),
    };
  }

  // Who took part and what they did: the runs Paperclip associates with the
  // ticket, and the ticket's brief from the standing briefs ticket. Runs come over
  // the API only; a failure there costs the transcripts, not the page.
  // The standing briefs ticket can be any age and any status, so it is
  // looked up by title rather than found in the lists above.
  const briefsTicket = (): Promise<string | null> =>
    cache.get('briefs:ticket', async () => {
      if (!profile.briefsTitle) return null;
      const hit = (await pc.listIssues([], { title: profile.briefsTitle })).find((r) => r.title === profile.briefsTitle);
      return hit ? String(hit.id) : null;
    });
  // ACME-123 for the tickets a run came in through. Identifiers never change,
  // so each is read once; ones the lists already hold cost nothing.
  const identifierMemo = new Map<string, string>();
  const identifiersFor = async (ids: string[]): Promise<Record<string, string>> => {
    const missing = ids.filter((id) => !identifierMemo.has(id));
    if (missing.length) {
      const [open, closed] = await Promise.all([openIssues(), closedIssues()]);
      const known = new Map([...open, ...closed].map((r) => [String(r.id), r.identifier]));
      const unknown = missing.filter((id) => typeof known.get(id) !== 'string');
      const fetched = unknown.length ? await pc.listIssues([], { ids: unknown }) : [];
      for (const r of fetched) known.set(String(r.id), r.identifier);
      for (const id of missing) {
        const v = known.get(id);
        if (typeof v === 'string') identifierMemo.set(id, v);
      }
    }
    return Object.fromEntries(ids.flatMap((id) => (identifierMemo.has(id) ? [[id, identifierMemo.get(id)!]] : [])));
  };
  const runsOf = async (issueId: string): Promise<AgentRun[]> => {
    const [agents, raw] = await Promise.all([names(), cache.get(`runs:${issueId}`, () => pc.listRuns(issueId), RUNS_MAX_AGE_MS)]);
    const via = [...new Set(raw.map((r) => r.contextIssueId).filter((v): v is string => typeof v === 'string' && v !== issueId))];
    const identifiers = await identifiersFor(via).catch((e: Error) => { degraded('run-identifiers', e); return {} as Record<string, string>; });
    return raw.map((r) => normalizeRun(r, agents, issueId, identifiers)).filter((x): x is AgentRun => x !== null)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  };
  async function loadActivity(id: string): Promise<Activity | null> {
    const issue = await cache.get(`issue:${id}`, () => pc.getIssue(id), THREAD_MAX_AGE_MS);
    if (!issue) return null;
    const issueId = String(issue.id);
    const [runs, brief] = await Promise.all([
      runsOf(issueId).then((r) => ({ r, err: null }), (e: Error) => { degraded('runs', e, { ticket: issue.identifier }); return { r: [] as AgentRun[], err: e.message }; }),
      briefsTicket()
        .then((t) => (t ? cache.get(`brief:${issueId}`, () => pc.getDocument(t, briefKey(String(issue.identifier))), BRIEF_MAX_AGE_MS) : null))
        .then(normalizeBrief)
        .catch((e: Error) => { degraded('brief', e, { ticket: issue.identifier }); return null; }),
    ]);
    return { runs: runs.r, runsError: runs.err, brief };
  }

  // Attachments come over the API (not the Postgres read path), so they get
  // the normal TTL rather than the live-thread one; a write drops them. A
  // failure costs the file chips, not the thread.
  const attachmentsOf = (id: string) =>
    cache.get(`detail:${id}:attachments`, async () => (await pc.listAttachments(id)).map((r) => normalizeAttachment(r)))
      .catch((e: Error) => { degraded('attachments', e, { ticket: id }); return [] as Attachment[]; });

  // Warmer: keep the list and every open, non-routine ticket's thread in
  // memory so an expand never waits on Paperclip. Reads above serve stale
  // and revalidate; this loop is what makes "stale" rarely older than a
  // minute. Overlapping cycles are skipped.
  //
  // It runs every minute, so it logs its state, not its cycles: one info
  // line the first time it succeeds and each time it recovers, a warning for
  // every cycle that fails in whole (`error`: the list itself) or in part
  // (`partial`: some threads), and a warning when a cycle is skipped because
  // the last one is still running (Paperclip is slower than the interval).
  // A good cycle after a good cycle is a debug line and a metric.
  let warming = false;
  let lastWarm: 'ok' | 'partial' | 'error' | null = null;
  async function warm(): Promise<void> {
    if (warming) {
      metrics.warmCycles.inc({ outcome: 'skipped' });
      warmLog.warn({ interval_ms: cfg.warmIntervalMs }, 'warm cycle skipped: the previous one is still running');
      return;
    }
    warming = true;
    const started = performance.now();
    let tickets = 0;
    let failed = 0;
    let error: string | null = null;
    let outcome: 'ok' | 'partial' | 'error' = 'ok';
    try {
      // Refresh in place: readers keep the previous list until the new one
      // lands, instead of waiting on a cache this cycle just emptied.
      await Promise.all([cache.refresh('issues:open', loadOpen), cache.refresh('issues:closed', loadClosed)]);
      cache.invalidate('issue:');
      const list = await loadList();
      const open = await openIssues();
      const openTasks = list.tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
      const openMessages = open.filter(messages.isMessageTicket).map((r) => normalizeIssue(r, {}, new Date()));
      metrics.warmLastSuccess.setToCurrentTime();
      metrics.openTickets.reset();
      for (const t of openTasks) metrics.openTickets.inc({ kind: 'task', status: t.status });
      for (const t of openMessages) metrics.openTickets.inc({ kind: 'message', status: t.status });
      const hot = [...openTasks.filter((t) => !t.routine), ...openMessages];
      tickets = hot.length;
      await Promise.all(
        hot.map((t) =>
          Promise.all([
            cache.refresh(`detail:${t.id}:comments`, () => pc.listComments(t.id)),
            cache.refresh(`detail:${t.id}:interactions`, () => pc.listInteractions(t.id)),
            cache.refresh(`detail:${t.id}:documents`, () => pc.listDocuments(t.id)),
            ...(t.message ? [cache.refresh(`detail:${t.id}:draft`, () => pc.getDocument(t.id, DRAFT_KEY))] : []),
          ]).catch((e: Error) => {
            failed++;
            error ??= `${t.identifier}: ${errorText(e)}`;
          })
        )
      );
      if (failed) outcome = 'partial';
    } catch (e) {
      outcome = 'error';
      error = errorText(e);
    } finally {
      warming = false;
      const seconds = (performance.now() - started) / 1000;
      metrics.warmCycles.inc({ outcome });
      metrics.warmDuration.observe(seconds);
      metrics.warmTickets.set(tickets);
      const fields = { outcome, tickets, failed, duration_ms: Math.round(seconds * 1000), ...(error ? { first_error: error } : {}) };
      if (outcome !== 'ok') warmLog.warn(fields, 'warm cycle failed');
      else if (lastWarm !== 'ok') warmLog.info(fields, lastWarm === null ? 'first warm cycle done' : 'warmer recovered');
      else warmLog.debug(fields, 'warm cycle');
      lastWarm = outcome;
    }
  }
  if (cfg.warmIntervalMs > 0) {
    void warm();
    setInterval(() => void warm(), cfg.warmIntervalMs).unref();
  }

  app.get('/api/health', (c) => c.json({ ok: true, transport: pc.kind, listAgeMs: cache.ageMs('issues:open') }));

  // An authenticating proxy in front forwards the signed-in email in a
  // header; nothing else should be able to reach the app. Pin who that may be.
  if (cfg.allowedEmails.length) {
    app.use('/api/*', async (c, next) => {
      const who = (c.req.header(cfg.authEmailHeader) ?? '').trim().toLowerCase();
      if (!cfg.allowedEmails.includes(who)) {
        // Only the proxy should reach the app, so either of these
        // means something is wrong in front of us. The reason goes on the
        // request line; the address never does.
        const reason = who ? 'not_allowed' : 'missing_header';
        metrics.authRejections.inc({ reason });
        annotate(c, { auth: reason });
        return c.json({ error: 'forbidden' }, 403);
      }
      await next();
    });
  }

  // CRAINFRAME_READONLY=1: look, don't touch. Every write is refused here,
  // before it can reach Paperclip or the relay.
  if (cfg.readOnly) {
    app.use('/api/*', async (c, next) => {
      if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return c.json({ error: 'this run is read-only (CRAINFRAME_READONLY=1)' }, 403);
      await next();
    });
  }

  app.get('/api/board', async (c) => c.json(await loadBoard()));

  // What agents made, newest change first: documents they wrote and files
  // they attached. A file list that cannot be read leaves the documents.
  app.get('/api/artifacts', async (c) => {
    const [agents, rows] = await Promise.all([names(), cache.get('artifacts', async () => {
      const [docs, files] = await Promise.all([pc.listRecentDocuments(60), pc.listRecentFiles(60).catch((e: Error) => { degraded('artifact files', e); return [] as RawRecord[]; })]);
      return [...docs, ...files];
    })]);
    const artifacts = rows.map((r) => normalizeArtifact(r, agents)).filter((a): a is Artifact => a !== null)
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')).slice(0, 80);
    return c.json({ artifacts });
  });

  // The live feed, as server-sent events: `init` (recent events, who is
  // running), then `events` and `running` as Paperclip's log moves.
  app.get('/api/live', (c) =>
    streamSSE(c, async (stream) => {
      let open = true;
      const send = (event: string, data: unknown) => stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => { open = false; });
      await send('init', await live.init());
      const off = live.subscribe((m) => void send(m.type, m.type === 'events' ? m.events : m.running));
      stream.onAbort(() => { open = false; off(); });
      // A comment line now and then keeps proxies from closing a quiet stream.
      while (open) {
        await stream.sleep(20_000);
        if (open) await stream.write(': keep-alive\n\n').catch(() => { open = false; });
      }
      off();
    }));

  // Pin or unpin a conversation (kept on the crainframe settings ticket).
  app.post('/api/pins', async (c) => {
    annotate(c, { action: 'pin' });
    const { id, pinned } = (await c.req.json().catch(() => ({}))) as { id?: unknown; pinned?: unknown };
    if (typeof id !== 'string' || !UUID.test(id)) return c.json({ error: 'id must be a ticket id' }, 400);
    return c.json({ pins: await settings.setPin(id, pinned !== false) });
  });

  app.get('/api/tasks', async (c) => c.json(await loadList()));

  app.get('/api/tasks/:id', async (c) => {
    const body = await loadDetail(c.req.param('id'));
    return body ? c.json(body) : c.json({ error: 'not found' }, 404);
  });

  // Delete a file an agent attached, for good.
  app.delete('/api/attachments/:id', async (c) => {
    const id = c.req.param('id');
    annotate(c, { action: 'delete_attachment' });
    if (!UUID.test(id)) return c.json({ error: 'bad id' }, 400);
    await pc.deleteAttachment(id);
    cache.invalidate('artifacts');
    return c.json({ ok: true });
  });

  // Delete an artifact: the document leaves its ticket in Paperclip, for
  // good. Housekeeping documents (drafts, briefs, pins) are not artifacts and
  // cannot be deleted from here.
  app.delete('/api/tasks/:id/documents/:key', async (c) => {
    const id = c.req.param('id'), key = c.req.param('key');
    annotate(c, { action: 'delete_document', ticket: id });
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(key) || isHousekeepingKey(key)) return c.json({ error: 'not an artifact' }, 400);
    await pc.deleteDocument(id, key);
    cache.invalidate('artifacts');
    cache.invalidate(`detail:${id}`);
    return c.json({ ok: true });
  });

  // After a write, refetch that ticket's thread right away (so the reply
  // shows up as Paperclip's own copy) and let the list revalidate.
  const afterWrite = async (id: string) => {
    cache.invalidate(`detail:${id}`);
    cache.invalidate('issues:');
    cache.invalidate(`issue:${id}`);
    await loadDetail(id).catch(() => null);
  };

  const messages = createMessages({
    pc, relay, relayReadOnly: cfg.relayReadOnly, cache, names, openIssues, afterWrite, publicUrl: cfg.publicUrl, companySlug: cfg.companySlug,
  });

  // One issue document, for the flyout a document link opens. `:id` is a
  // ticket id or identifier (links carry the identifier).
  app.get('/api/tasks/:id/documents/:key', async (c) => {
    const key = c.req.param('key');
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(key)) return c.json({ error: 'not found' }, 404);
    const issue = await cache.get(`issue:${c.req.param('id')}`, () => pc.getIssue(c.req.param('id')), THREAD_MAX_AGE_MS);
    if (!issue) return c.json({ error: 'not found' }, 404);
    const doc = await pc.readDocument(String(issue.id), key);
    if (!doc || typeof doc.body !== 'string') return c.json({ error: 'not found' }, 404);
    const identifier = String(issue.identifier);
    const out: DocumentBody = {
      identifier, key, title: typeof doc.title === 'string' && doc.title ? doc.title : null,
      body: resolveLinks(doc.body, [], links), updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : null,
      paperclipUrl: `${cfg.publicUrl}/${cfg.companySlug}/issues/${identifier}#document-${key}`,
    };
    return c.json(out);
  });

  app.get('/api/tasks/:id/activity', async (c) => {
    const body = await loadActivity(c.req.param('id'));
    return body ? c.json(body) : c.json({ error: 'not found' }, 404);
  });

  // One run's transcript, read when the page opens it (not cached: logs are
  // large and a pod would hold every one it ever served). The run must be one
  // Paperclip associates with this ticket.
  app.get('/api/tasks/:id/runs/:rid/transcript', async (c) => {
    const issue = await cache.get(`issue:${c.req.param('id')}`, () => pc.getIssue(c.req.param('id')), THREAD_MAX_AGE_MS);
    if (!issue) return c.json({ error: 'not found' }, 404);
    const run = (await runsOf(String(issue.id))).find((r) => r.id === c.req.param('rid'));
    if (!run) return c.json({ error: 'not a run on this ticket' }, 404);
    const live = isLiveRun(run.status);
    const content = await pc.getRunLog(run.id, RUN_LOG_MAX_BYTES);
    const out: Transcript = parseTranscript(run.id, content, { live, partial: Buffer.byteLength(content) >= RUN_LOG_MAX_BYTES });
    return c.json(out);
  });

  app.get('/api/messages', async (c) => c.json(await messages.list()));

  app.get('/api/messages/:id', async (c) => {
    const body = await messages.detail(c.req.param('id'));
    return body ? c.json(body) : c.json({ error: 'not found' }, 404);
  });

  // A photo (or other file) from a message thread, fetched through the relay.
  app.get('/api/messages/:id/media/:mid', async (c) => {
    const file = await messages.media(c.req.param('id'), c.req.param('mid'));
    return c.body(new Uint8Array(file.data), 200, fileHeaders(file.contentType, file.filename));
  });

  app.post('/api/messages/:id/send', async (c) => {
    annotate(c, { action: 'message_send', ticket: c.req.param('id') });
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return c.json(await messages.send(c.req.param('id'), body));
  });

  /** Open a ticket for each agent tagged on one it does not own (see
   *  `askTicket`). Assigning it is what wakes the agent. */
  const askAll = async (c: Parameters<typeof annotate>[0], ask: string[], from: { identifier: string; title: string; id?: string }, text: string) => {
    const asked: { agentId: string; name: string; id: string; identifier: string }[] = [];
    if (!ask.length) return asked;
    const agents = await names();
    for (const a of ask) {
      const out = await pc.createIssue({ ...askTicket(from, text), assigneeAgentId: a, status: 'todo', ...(from.id ? { parentId: from.id } : {}) });
      asked.push({ agentId: a, name: agents[a] ?? 'agent', id: String(out.id ?? ''), identifier: typeof out.identifier === 'string' ? out.identifier : 'a new ticket' });
    }
    annotate(c, { asked: asked.length });
    cache.invalidate('issues:');
    return asked;
  };

  // A comment, optionally for agents other than the assignee. They are named
  // two ways: `@Agent` typed in the text, or `toAgentIds` from the page (a
  // revision request knows its author). Each one gets a ticket of its own
  // with the words (`askAll`), and the comment ends by saying where. Agents
  // named only by id are put in front as `@<Agent>: <text>`, so every agent
  // reading the thread knows whom it is for. The assignee is woken by
  // Paperclip for any comment, so it needs neither.
  app.post('/api/tasks/:id/comments', async (c) => {
    const id = c.req.param('id');
    annotate(c, { action: 'comment', ticket: id });
    const { body, attachmentIds, toAgentIds } = (await c.req.json()) as { body?: string; attachmentIds?: unknown; toAgentIds?: unknown };
    if (!body?.trim()) return c.json({ error: 'body required' }, 400);
    const ids = Array.isArray(attachmentIds) ? attachmentIds : [];
    if (ids.length > MAX_FILES || !ids.every((x) => typeof x === 'string' && UUID.test(x))) return c.json({ error: 'bad attachmentIds' }, 400);
    let text = body.trim();
    let ask: string[] = [];
    let to: string[] = [];
    let from: { identifier: string; title: string; id?: string } = { identifier: id, title: '' };
    if (toAgentIds !== undefined && toAgentIds !== null) {
      if (!Array.isArray(toAgentIds) || toAgentIds.length > MAX_ADDRESSEES || !toAgentIds.every((x) => typeof x === 'string' && UUID.test(x))) {
        return c.json({ error: 'bad toAgentIds' }, 400);
      }
      to = [...new Set(toAgentIds as string[])];
    }
    if (to.length || text.includes('@')) {
      const agents = await names();
      if (!to.every((a) => agents[a])) return c.json({ error: 'no such agent' }, 400);
      const tagged = mentioned(text, agents);
      if (to.length || tagged.length) {
        const issue = await pc.getIssue(id);
        if (!issue) return c.json({ error: 'not found' }, 404);
        from = { identifier: String(issue.identifier ?? id), title: String(issue.title ?? ''), id: String(issue.id) };
        const unnamed = to.filter((a) => !tagged.includes(a));
        ask = [...new Set([...to, ...tagged])].filter((a) => a !== issue.assigneeAgentId).slice(0, MAX_ADDRESSEES);
        if (unnamed.some((a) => ask.includes(a))) text = addressComment(unnamed.map((a) => agents[a]), text);
      }
    }
    annotate(c, { chars: text.length, attachments: ids.length, addressed: ask.length });
    const asked = await askAll(c, ask, from, text);
    const out = await pc.createComment(id, asked.length ? `${text}\n\n${askedNote(asked)}` : text, ids as string[]);
    await afterWrite(id);
    return c.json({ ...out, asked });
  });

  // Upload one or more files to a ticket (multipart, field `file`). They sit
  // on the issue until a comment binds them by id.
  app.post('/api/tasks/:id/attachments', async (c) => {
    const id = c.req.param('id');
    annotate(c, { action: 'attachment_upload', ticket: id });
    const files = await filesOf(await c.req.parseBody({ all: true }));
    if (!files.length) return c.json({ error: 'no file' }, 400);
    annotate(c, { files: files.length, bytes: files.reduce((n, f) => n + f.data.length, 0) });
    const out: Attachment[] = [];
    for (const f of files) out.push(normalizeAttachment(await pc.uploadAttachment(id, f)));
    cache.invalidate(`detail:${id}:attachments`);
    return c.json({ attachments: out });
  });

  // An attachment's bytes, proxied: Paperclip's content route needs the
  // board's credentials. Only plain images, PDFs and text render inline; the
  // rest download, and nothing gets to run script on this origin.
  app.get('/api/attachments/:aid', async (c) => {
    const aid = c.req.param('aid');
    if (!UUID.test(aid)) return c.json({ error: 'not found' }, 404);
    const file = await pc.getAttachmentContent(aid);
    if (!file) return c.json({ error: 'not found' }, 404);
    return c.body(new Uint8Array(file.data), 200, fileHeaders(file.contentType, file.filename));
  });

  // Dismiss: resolve the ticket in Paperclip (done, with a note saying who
  // closed it and from where). Done tickets leave every open filter.
  app.post('/api/tasks/:id/dismiss', async (c) => {
    const id = c.req.param('id');
    annotate(c, { action: 'dismiss', ticket: id });
    const { reason } = (await c.req.json().catch(() => ({}))) as { reason?: unknown };
    const why = typeof reason === 'string' ? reason.trim().slice(0, MAX_NOTE) : '';
    const out = await pc.updateIssue(id, { status: 'done', comment: why ? `${DISMISS_COMMENT}\n\nReason: ${why}` : DISMISS_COMMENT });
    await afterWrite(id);
    return c.json(out);
  });

  // Ticked off: the person did the thing in the world. Done, with their note if any.
  // Say by hand that a card is, or is no longer, one of the profile's kinds:
  // the ticket's action label is set to that kind's open or closed word.
  app.post('/api/tasks/:id/actions', async (c) => {
    const id = c.req.param('id');
    const { name, on } = (await c.req.json().catch(() => ({}))) as { name?: unknown; on?: unknown };
    const kind = profile.kinds.find((k) => k.key === name);
    if (!kind?.states || typeof on !== 'boolean') return c.json({ error: 'name must be one of this instance\'s kinds, and on a boolean' }, 400);
    annotate(c, { action: 'set_action', ticket: id, kind: kind.key, on });
    const out = await pc.updateIssue(id, { kvLabels: { [`${ACTION_PREFIX}${kind.key}`]: on ? kind.states.open : kind.states.closed } });
    await afterWrite(id);
    return c.json(out);
  });

  app.post('/api/tasks/:id/done', async (c) => {
    const id = c.req.param('id');
    annotate(c, { action: 'done', ticket: id });
    const { note } = (await c.req.json().catch(() => ({}))) as { note?: unknown };
    const text = typeof note === 'string' ? note.trim().slice(0, MAX_NOTE) : '';
    const out = await pc.updateIssue(id, { status: 'done', comment: text ? `${DONE_COMMENT}\n\n${text}` : DONE_COMMENT });
    await afterWrite(id);
    return c.json(out);
  });

  // Close a ticket as a duplicate of another (by identifier, e.g. ACME-969).
  app.post('/api/tasks/:id/duplicate', async (c) => {
    const id = c.req.param('id');
    annotate(c, { action: 'close_duplicate', ticket: id });
    const { of } = (await c.req.json().catch(() => ({}))) as { of?: unknown };
    if (typeof of !== 'string' || !/^[A-Z][A-Z0-9]*-\d+$/.test(of)) return c.json({ error: 'of must be an identifier like ACME-123' }, 400);
    annotate(c, { duplicate_of: of });
    const out = await pc.updateIssue(id, { status: 'done', comment: duplicateComment(of) });
    await afterWrite(id);
    return c.json(out);
  });

  // A new chat with an agent is a new ticket assigned to it: the first
  // message is the description, its first line the title. Assigning wakes it.
  // Files ride along as multipart: the issue is created, the files uploaded
  // to it, then one comment binds them (and wakes the agent again, in case
  // its first run started before they landed). `@Agent` in the message
  // brings that agent in as well.
  app.post('/api/chats', async (c) => {
    annotate(c, { action: 'chat_create' });
    const multi = (c.req.header('content-type') ?? '').startsWith('multipart/');
    const form = multi ? await c.req.parseBody({ all: true }) : ((await c.req.json().catch(() => ({}))) as Record<string, unknown>);
    const agentId = typeof form.agentId === 'string' ? form.agentId : '';
    const body = typeof form.body === 'string' ? form.body : '';
    const files = multi ? await filesOf(form) : [];
    if (!agentId || (!body.trim() && !files.length)) return c.json({ error: 'agentId and a message or file required' }, 400);
    const known = agentInfos(await agentRows()).some((a) => a.id === agentId);
    if (!known) return c.json({ error: 'unknown agent' }, 400);
    const text = body.trim() || `Files: ${files.map((f) => f.name).join(', ')}`;
    const kind = form.kind === 'task' || form.kind === 'artifact' ? form.kind : 'message';
    annotate(c, { agent_id: agentId, chars: text.length, files: files.length, kind });
    const description = kind === 'artifact' ? `${text}\n\n${ARTIFACT_ASK}` : text;
    const out = await pc.createIssue({ title: chatTitle(text), description, assigneeAgentId: agentId, status: 'todo' });
    const id = String(out.id ?? '');
    annotate(c, { ticket: typeof out.identifier === 'string' ? out.identifier : id });
    cache.invalidate('issues:');
    if (files.length) {
      const ids: string[] = [];
      for (const f of files) ids.push(String((await pc.uploadAttachment(id, f)).id));
      await pc.createComment(id, `Attached ${files.length === 1 ? 'a file' : `${files.length} files`}: ${files.map((f) => f.name).join(', ')}`, ids);
    }
    // Other agents tagged in the message each get a ticket of their own; the
    // one this is assigned to is woken by the assignment.
    const tagged = id && text.includes('@') ? mentioned(text, await names()).filter((a) => a !== agentId).slice(0, MAX_ADDRESSEES) : [];
    const identifier = typeof out.identifier === 'string' ? out.identifier : null;
    const asked = await askAll(c, tagged, { identifier: identifier ?? id, title: chatTitle(text), id }, text);
    if (asked.length) await pc.createComment(id, askedNote(asked), []);
    return c.json({ id, identifier, asked });
  });

  app.post('/api/tasks/:id/interactions/:iid/respond', async (c) => {
    const { id, iid } = c.req.param();
    annotate(c, { action: 'card_respond', ticket: id, interaction_id: iid });
    const { answers, summaryMarkdown } = (await c.req.json()) as { answers?: Answer[]; summaryMarkdown?: string };
    if (!Array.isArray(answers) || !answers.length) return c.json({ error: 'answers required' }, 400);
    const out = await pc.respondInteraction(id, iid, answers, summaryMarkdown);
    await afterWrite(id);
    return c.json(out);
  });

  app.post('/api/tasks/:id/interactions/:iid/accept', async (c) => {
    const { id, iid } = c.req.param();
    annotate(c, { action: 'card_accept', ticket: id, interaction_id: iid });
    const { selectedOptionIds } = ((await c.req.json().catch(() => ({}))) as { selectedOptionIds?: string[] });
    const out = await pc.acceptInteraction(id, iid, selectedOptionIds);
    await afterWrite(id);
    return c.json(out);
  });

  app.post('/api/tasks/:id/interactions/:iid/reject', async (c) => {
    const { id, iid } = c.req.param();
    annotate(c, { action: 'card_reject', ticket: id, interaction_id: iid });
    const { reason } = ((await c.req.json().catch(() => ({}))) as { reason?: string });
    const out = await pc.rejectInteraction(id, iid, reason);
    await afterWrite(id);
    return c.json(out);
  });

  app.onError((err, c) => {
    const known = err instanceof PaperclipError || err instanceof MessageError || err instanceof RelayError;
    const status = known ? err.status : 500;
    // An error we raised or an upstream returned: its message rides on the
    // request line. Anything else is a bug here, and gets its stack.
    if (known) annotate(c, { error: errorText(err) });
    else log.error({ err, method: c.req.method, path: c.req.path, request_id: c.get('requestId') }, 'unhandled error');
    return c.json({ error: err.message }, status as 500);
  });

  // The profile's pictures and rigs. Only files inside the profile directory,
  // and only the types a page draws.
  app.get('/profile/*', (c) => {
    if (!profile.dir) return c.notFound();
    let rel: string;
    try { rel = decodeURIComponent(c.req.path.slice('/profile/'.length)); } catch { return c.notFound(); }
    const path = resolve(join(profile.dir, rel));
    const type = PROFILE_TYPES[extname(path).toLowerCase()];
    const top = rel.split('/')[0];
    if (!type || (top !== 'icons' && top !== 'rigs') || !path.startsWith(profile.dir + sep) || !existsSync(path) || !statSync(path).isFile()) return c.notFound();
    return c.body(readFileSync(path), 200, {
      'Content-Type': type, 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff',
      ...(type.startsWith('image/svg') ? { 'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'" } : {}),
    });
  });

  // Built page. Vite owns this in dev (it proxies /api here instead).
  app.use('/*', serveStatic({ root: './dist/web' }));
  app.get('*', (c) => {
    try {
      return c.html(readFileSync('./dist/web/index.html', 'utf8'));
    } catch {
      return c.text('crainframe: page not built (npm run build), API is up at /api/board', 404);
    }
  });
  return app;
}

if (process.argv[1]?.endsWith('index.ts') || process.argv[1]?.endsWith('index.js')) {
  setupObservability();
  const base = loadConfig();
  const profile = loadProfile(base.profileDir);
  // The company, when not named, is looked up over the API before anything is built on it.
  const cfg = await resolveCompany(base, createTransport({ ...base, pgUrl: null }));
  if (!cfg.companyId) throw new Error('PAPERCLIP_COMPANY_ID is required when the transport cannot list companies');
  const app = buildApp(cfg, profile);
  serve({ fetch: app.fetch, port: cfg.port }, (info) => {
    // How this process is wired, once: the first thing to check when it
    // behaves differently from the last one.
    log.info({
      port: info.port,
      reads: cfg.pgUrl ? 'postgres' : 'api',
      writes: cfg.apiKey ? 'rest' : 'cli',
      paperclip: cfg.apiUrl,
      company: cfg.companySlug,
      profile: profile.dir ?? 'generic',
      kinds: profile.kinds.map((k) => k.key).join(','),
      messages: profile.messages,
      relay: !profile.messages || !cfg.relayUrl || !cfg.relayToken ? 'off' : cfg.relayReadOnly ? 'read_only' : 'on',
      allowlist: cfg.allowedEmails.length,
      warm_interval_ms: cfg.warmIntervalMs,
      read_only: cfg.readOnly,
      cache_ttl_ms: cfg.cacheTtlMs,
    }, 'listening');
  });
}
