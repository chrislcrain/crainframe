import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { promisify } from 'node:util';
import type { Answer } from '../shared/types.js';
import type { Config } from './config.js';
import { instrumentUpstream } from './observability.js';
import { createPgReads } from './postgres.js';

/**
 * The one seam to Paperclip. Two transports with identical semantics:
 *  - rest: the board API key over Paperclip's REST API. The cluster path.
 *  - cli:  the pinned `paperclipai` CLI and its stored login, for local
 *          iteration before a board key exists. Every command used here is
 *          a thin wrapper over the same REST routes.
 * Both return Paperclip's raw records; server/shape.ts normalizes them.
 */
export interface Transport {
  /** Where reads come from; writes always go over the API (rest or cli). */
  readonly kind: 'rest' | 'cli' | 'pg+rest' | 'pg+cli';
  /** Issues in these statuses (all when empty), newest change first. The
   *  filter narrows at the source where the transport can, so a caller that
   *  wants a week of closed tickets does not pull the whole history. */
  listIssues(statuses: string[], filter?: IssueFilter): Promise<RawRecord[]>;
  listComments(issueId: string): Promise<RawRecord[]>;
  listInteractions(issueId: string): Promise<RawRecord[]>;
  listDocuments(issueId: string): Promise<RawRecord[]>;
  listAgents(): Promise<RawRecord[]>;
  /** One issue, or null when it does not exist. */
  getIssue(issueId: string): Promise<RawRecord | null>;
  /** One issue document with its body, or null when the issue has none by that key. */
  getDocument(issueId: string, key: string): Promise<RawRecord | null>;
  /** A board comment; `attachmentIds` binds files already uploaded to the issue. */
  createComment(issueId: string, body: string, attachmentIds?: string[]): Promise<RawRecord>;
  /** Attachments always come over the API, whatever serves the other reads. */
  listAttachments(issueId: string): Promise<RawRecord[]>;
  uploadAttachment(issueId: string, file: UploadFile): Promise<RawRecord>;
  /** The bytes of one attachment, or null when it does not exist. */
  getAttachmentContent(attachmentId: string): Promise<AttachmentContent | null>;
  respondInteraction(issueId: string, interactionId: string, answers: Answer[], summaryMarkdown?: string): Promise<RawRecord>;
  acceptInteraction(issueId: string, interactionId: string, selectedOptionIds?: string[]): Promise<RawRecord>;
  rejectInteraction(issueId: string, interactionId: string, reason?: string): Promise<RawRecord>;
  /** PATCH the issue; a `comment` lands in the same transaction as the status change. */
  updateIssue(issueId: string, patch: IssuePatch): Promise<RawRecord>;
  /** A new issue in the company; assigning an agent wakes it. */
  createIssue(input: NewIssue): Promise<RawRecord>;
  /** Create or replace an issue document (markdown). */
  putDocument(issueId: string, key: string, body: string, title?: string): Promise<RawRecord>;
  deleteDocument(issueId: string, key: string): Promise<void>;
  /** Agent runs Paperclip associates with the issue, newest first. API only. */
  listRuns(issueId: string): Promise<RawRecord[]>;
  /** A run's raw log (NDJSON), up to `limitBytes`. API only; the CLI has no
   *  command for it, so the CLI transport refuses. */
  getRunLog(runId: string, limitBytes: number): Promise<string>;
  /** Any issue document with its body, over the API (the Postgres read path
   *  serves bodies for a short list of keys only). Null when there is none. */
  readDocument(issueId: string, key: string): Promise<RawRecord | null>;
  /** Wake one agent on an issue, on demand (for a comment addressed to an
   *  agent that is not the assignee: a comment alone wakes only the assignee). */
  wakeAgent(agentId: string, issueId: string, commentId: string | null): Promise<RawRecord>;
  /** The company's activity log, newest first. API only. */
  listActivity(limit: number): Promise<RawRecord[]>;
  /** Runs that are queued or running right now. API only. */
  listLiveRuns(): Promise<RawRecord[]>;
  /** Issue documents across the company, newest change first, housekeeping
   *  keys left out: each row is a document plus its ticket's id, identifier,
   *  title and status. */
  listRecentDocuments(limit: number): Promise<RawRecord[]>;
  /** Files agents attached to recent tickets (not a person's uploads), each
   *  with its ticket's identifier and title. API only. */
  listRecentFiles(limit: number): Promise<RawRecord[]>;
  deleteAttachment(attachmentId: string): Promise<void>;
  /** Every company the key can see. API only. */
  listCompanies(): Promise<RawRecord[]>;
  /** The person the key belongs to ({ name, email }), when Paperclip says. API only. */
  whoami(): Promise<RawRecord | null>;
}

/** Document keys that are plumbing, not something an agent made for a
 *  person: Paperclip's own and crainframe's, plus whatever the profile adds. */
const BASE_KEYS = ['continuation-summary', 'crainframe-pins'];
/** Paperclip's review copy of a file an agent registered: the file itself is the artifact. */
const BASE_PREFIXES = ['artifact-review-'];
export const housekeeping = { keys: [...BASE_KEYS], prefixes: [...BASE_PREFIXES] };
export function configureHousekeeping(keys: string[], prefixes: string[]): void {
  housekeeping.keys = [...new Set([...BASE_KEYS, ...keys])];
  housekeeping.prefixes = [...new Set([...BASE_PREFIXES, ...prefixes])];
}
export const isHousekeepingKey = (key: string) => housekeeping.keys.includes(key) || housekeeping.prefixes.some((p) => key.startsWith(p));

export interface UploadFile {
  name: string;
  contentType: string;
  data: Buffer;
}

export interface AttachmentContent {
  contentType: string;
  data: Buffer;
  /** The uploaded file name, when upstream says. */
  filename: string | null;
}

/** The file name out of a Content-Disposition header (RFC 6266). */
export function dispositionFilename(header: string | undefined | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header);
  if (star) {
    try { return decodeURIComponent(star[1].trim()); } catch { /* fall through */ }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/.exec(header);
  return plain ? plain[1].trim() : null;
}

export interface IssueFilter {
  /** Only issues completed, cancelled or (failing both) updated at or after this. */
  closedSince?: Date;
  /** Only issues with exactly this title. */
  title?: string;
  /** Only these issue ids. */
  ids?: string[];
}

/** The filter applied in memory, for transports that cannot push it down. */
export function applyIssueFilter(rows: RawRecord[], f: IssueFilter = {}): RawRecord[] {
  const since = f.closedSince?.getTime();
  const ids = f.ids ? new Set(f.ids) : null;
  return rows.filter((r) => {
    if (f.title !== undefined && r.title !== f.title) return false;
    if (ids && !ids.has(String(r.id))) return false;
    if (since !== undefined) {
      const t = (r.completedAt ?? r.cancelledAt ?? r.updatedAt) as string | undefined;
      if (!t || new Date(t).getTime() < since) return false;
    }
    return true;
  });
}

export interface NewIssue {
  title: string;
  description: string;
  /** Omitted for a ticket no agent should pick up. */
  assigneeAgentId?: string;
  /** The ticket this one is filed under. */
  parentId?: string;
  status: 'todo' | 'cancelled';
}

export interface IssuePatch {
  status?: string;
  comment?: string;
  /** Key-value labels to set; Paperclip merges them into the ticket's own. */
  kvLabels?: Record<string, string>;
}

export type RawRecord = Record<string, unknown>;

export function createTransport(cfg: Config): Transport {
  // Every call is counted and timed by transport and method (observability.ts).
  const api: Transport = cfg.apiKey
    ? instrumentUpstream('paperclip_api', new RestTransport(cfg))
    : instrumentUpstream('paperclip_cli', new CliTransport(cfg));
  if (!cfg.pgUrl) return api;
  const reads = instrumentUpstream('paperclip_pg', createPgReads(cfg.pgUrl, cfg.companyId));
  return {
    kind: api.kind === 'rest' ? 'pg+rest' : 'pg+cli',
    listIssues: reads.listIssues,
    listComments: reads.listComments,
    listInteractions: reads.listInteractions,
    listDocuments: reads.listDocuments,
    listAgents: reads.listAgents,
    getIssue: reads.getIssue,
    getDocument: reads.getDocument,
    createComment: api.createComment.bind(api),
    listAttachments: api.listAttachments.bind(api),
    uploadAttachment: api.uploadAttachment.bind(api),
    getAttachmentContent: api.getAttachmentContent.bind(api),
    respondInteraction: api.respondInteraction.bind(api),
    acceptInteraction: api.acceptInteraction.bind(api),
    rejectInteraction: api.rejectInteraction.bind(api),
    updateIssue: api.updateIssue.bind(api),
    createIssue: api.createIssue.bind(api),
    putDocument: api.putDocument.bind(api),
    deleteDocument: api.deleteDocument.bind(api),
    listRuns: api.listRuns.bind(api),
    getRunLog: api.getRunLog.bind(api),
    wakeAgent: api.wakeAgent.bind(api),
    readDocument: api.readDocument.bind(api),
    listActivity: api.listActivity.bind(api),
    listLiveRuns: api.listLiveRuns.bind(api),
    listRecentDocuments: reads.listRecentDocuments,
    listRecentFiles: reads.listRecentFiles,
    deleteAttachment: api.deleteAttachment.bind(api),
    listCompanies: api.listCompanies.bind(api),
    whoami: api.whoami.bind(api),
  };
}

const asArray = (v: unknown): RawRecord[] => {
  if (Array.isArray(v)) return v as RawRecord[];
  if (v && typeof v === 'object') {
    for (const k of ['issues', 'comments', 'interactions', 'documents', 'agents', 'data', 'items']) {
      const inner = (v as RawRecord)[k];
      if (Array.isArray(inner)) return inner as RawRecord[];
    }
  }
  return [];
};

// ---------------------------------------------------------------- REST ----

class RestTransport implements Transport {
  readonly kind = 'rest' as const;
  constructor(private cfg: Config) {}

  /** One HTTP exchange, bytes in and out. node:http rather than fetch: the
   *  in-cluster call reaches Paperclip by service address but must present
   *  the public hostname as Host, and fetch refuses to set that header. */
  private transfer(method: string, path: string, payload?: Buffer, contentType?: string, accept = 'application/json'):
    Promise<{ status: number; contentType: string; disposition: string | null; data: Buffer }> {
    const url = new URL(this.cfg.apiUrl + path);
    const headers: Record<string, string> = { Authorization: `Bearer ${this.cfg.apiKey}`, Accept: accept };
    if (this.cfg.hostHeader) headers.Host = this.cfg.hostHeader;
    if (payload !== undefined) {
      headers['Content-Type'] = contentType ?? 'application/octet-stream';
      headers['Content-Length'] = String(payload.length);
    }
    const lib = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = lib.request(url, { method, headers, timeout: 60_000 }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({
          status: res.statusCode ?? 500,
          contentType: String(res.headers['content-type'] ?? 'application/octet-stream'),
          disposition: res.headers['content-disposition'] ?? null,
          data: Buffer.concat(chunks),
        }));
      });
      req.on('timeout', () => req.destroy(new PaperclipError(504, `${method} ${path}: timeout`)));
      req.on('error', (e) => reject(e instanceof PaperclipError ? e : new PaperclipError(502, `${method} ${path}: ${e.message}`)));
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  private async request<T>(method: string, path: string, body?: unknown, raw?: { payload: Buffer; contentType: string }): Promise<T> {
    const out = raw
      ? await this.transfer(method, path, raw.payload, raw.contentType)
      : await this.transfer(method, path, body === undefined ? undefined : Buffer.from(JSON.stringify(body)), 'application/json');
    const text = out.data.toString('utf8');
    if (out.status >= 400) throw new PaperclipError(out.status, `${method} ${path}: ${text.slice(0, 300)}`);
    try {
      return (text ? JSON.parse(text) : null) as T;
    } catch {
      throw new PaperclipError(502, `${method} ${path}: non-JSON response`);
    }
  }

  async listIssues(statuses: string[], filter?: IssueFilter) {
    const q = statuses.length ? `?status=${encodeURIComponent(statuses.join(','))}` : '';
    return applyIssueFilter(asArray(await this.request('GET', `/api/companies/${this.cfg.companyId}/issues${q}`)), filter);
  }
  async listComments(id: string) { return asArray(await this.request('GET', `/api/issues/${id}/comments`)); }
  async listInteractions(id: string) { return asArray(await this.request('GET', `/api/issues/${id}/interactions`)); }
  async listDocuments(id: string) { return asArray(await this.request('GET', `/api/issues/${id}/documents`)); }
  async listAgents() { return asArray(await this.request('GET', `/api/companies/${this.cfg.companyId}/agents`)); }
  getIssue(id: string) { return orNull(this.request<RawRecord>('GET', `/api/issues/${id}`)); }
  getDocument(id: string, key: string) { return orNull(this.request<RawRecord>('GET', `/api/issues/${id}/documents/${encodeURIComponent(key)}`)); }
  createComment(id: string, body: string, attachmentIds?: string[]) {
    return this.request<RawRecord>('POST', `/api/issues/${id}/comments`, { body, ...(attachmentIds?.length ? { attachmentIds } : {}) });
  }
  async listAttachments(id: string) { return asArray(await this.request('GET', `/api/issues/${id}/attachments`)); }
  uploadAttachment(id: string, file: UploadFile) {
    const { payload, contentType } = multipart(file);
    return this.request<RawRecord>('POST', `/api/companies/${this.cfg.companyId}/issues/${id}/attachments`, undefined, { payload, contentType });
  }
  async getAttachmentContent(attachmentId: string) {
    const out = await this.transfer('GET', `/api/attachments/${encodeURIComponent(attachmentId)}/content`, undefined, undefined, '*/*');
    if (out.status === 404) return null;
    if (out.status >= 400) throw new PaperclipError(out.status, `GET attachment ${attachmentId}: ${out.data.toString('utf8').slice(0, 300)}`);
    return { contentType: out.contentType, data: out.data, filename: dispositionFilename(out.disposition) };
  }
  respondInteraction(id: string, iid: string, answers: Answer[], summaryMarkdown?: string) {
    return this.request<RawRecord>('POST', `/api/issues/${id}/interactions/${iid}/respond`, { answers, summaryMarkdown });
  }
  acceptInteraction(id: string, iid: string, selectedOptionIds?: string[]) {
    return this.request<RawRecord>('POST', `/api/issues/${id}/interactions/${iid}/accept`, { selectedOptionIds });
  }
  rejectInteraction(id: string, iid: string, reason?: string) {
    return this.request<RawRecord>('POST', `/api/issues/${id}/interactions/${iid}/reject`, { reason });
  }
  updateIssue(id: string, patch: IssuePatch) { return this.request<RawRecord>('PATCH', `/api/issues/${id}`, patch); }
  createIssue(input: NewIssue) { return this.request<RawRecord>('POST', `/api/companies/${this.cfg.companyId}/issues`, input); }
  putDocument(id: string, key: string, body: string, title?: string) {
    return this.request<RawRecord>('PUT', `/api/issues/${id}/documents/${encodeURIComponent(key)}`, { format: 'markdown', body, title });
  }
  async deleteDocument(id: string, key: string) { await this.request('DELETE', `/api/issues/${id}/documents/${encodeURIComponent(key)}`); }
  async deleteAttachment(attachmentId: string) { await this.request('DELETE', `/api/attachments/${encodeURIComponent(attachmentId)}`); }
  async listRecentFiles(limit: number) {
    const issues = (await this.listIssues([])).slice(0, 40);
    const per = await Promise.all(issues.map(async (i) =>
      (await this.listAttachments(String(i.id)).catch(() => [])).filter((a) => a.createdByAgentId).map((a) => ({
        ...a, issueId: i.id, identifier: i.identifier, issueTitle: i.title, issueStatus: i.status, originKind: i.originKind,
      }))));
    return per.flat().sort((a, b) => String((b as RawRecord).createdAt ?? '').localeCompare(String((a as RawRecord).createdAt ?? ''))).slice(0, limit) as RawRecord[];
  }
  async listRuns(id: string) { return asArray(await this.request('GET', `/api/issues/${id}/runs`)); }
  async getRunLog(runId: string, limitBytes: number) {
    const out = await this.request<{ content?: unknown }>('GET', `/api/heartbeat-runs/${encodeURIComponent(runId)}/log?offset=0&limitBytes=${limitBytes}`);
    return typeof out?.content === 'string' ? out.content : '';
  }
  readDocument(id: string, key: string) { return this.getDocument(id, key); }
  wakeAgent(agentId: string, issueId: string, commentId: string | null) {
    return this.request<RawRecord>('POST', `/api/agents/${encodeURIComponent(agentId)}/wakeup`, wakeBody(issueId, commentId));
  }
  async listActivity(limit: number) { return asArray(await this.request('GET', `/api/companies/${this.cfg.companyId}/activity?limit=${limit}`)); }
  async listCompanies() { return asArray(await this.request('GET', '/api/companies')); }
  async whoami() {
    const out = await orNull(this.request<RawRecord>('GET', '/api/auth/get-session'));
    return out && typeof out.user === 'object' ? (out.user as RawRecord) : null;
  }
  async listLiveRuns() { return asArray(await this.request('GET', `/api/companies/${this.cfg.companyId}/live-runs`)); }
  // No company-wide document route upstream: read the documents of the
  // tickets that changed most recently. The Postgres path does this in one query.
  async listRecentDocuments(limit: number) {
    const issues = (await this.listIssues([])).slice(0, 40);
    const per = await Promise.all(issues.map(async (i) =>
      (await this.listDocuments(String(i.id)).catch(() => [])).map((d) => ({
        ...d, issueId: i.id, identifier: i.identifier, issueTitle: i.title, issueStatus: i.status, assigneeAgentId: i.assigneeAgentId,
      }))));
    return per.flat().filter((d) => !isHousekeepingKey(String((d as RawRecord).key ?? '')))
      .sort((a, b) => String((b as RawRecord).updatedAt ?? '').localeCompare(String((a as RawRecord).updatedAt ?? ''))).slice(0, limit) as RawRecord[];
  }
}

// ----------------------------------------------------------------- CLI ----

const execFileP = promisify(execFile);

class CliTransport implements Transport {
  readonly kind = 'cli' as const;
  // npx startup is ~1-2 s; cap concurrency so a fan-out doesn't fork 40 of them.
  private slots = 4;
  private queue: (() => void)[] = [];
  constructor(private cfg: Config) {}

  private async run(args: string[]): Promise<unknown> {
    await new Promise<void>((ok) => (this.slots > 0 ? (this.slots--, ok()) : this.queue.push(() => (this.slots--, ok()))));
    try {
      const { stdout } = await execFileP(
        'npx',
        ['--yes', `paperclipai@${this.cfg.cliVersion}`, ...args, '--api-base', this.cfg.apiUrl, '--json'],
        { maxBuffer: 64 * 1024 * 1024, timeout: 120_000, env: { ...process.env, NO_COLOR: '1' } }
      );
      const text = stdout.trim();
      return text ? JSON.parse(text) : null;
    } catch (e) {
      const err = e as { stderr?: string; message: string };
      throw new PaperclipError(502, `paperclipai ${args[0]} ${args[1] ?? ''}: ${(err.stderr || err.message).trim().slice(0, 300)}`);
    } finally {
      this.slots++;
      this.queue.shift()?.();
    }
  }

  async listIssues(statuses: string[], filter?: IssueFilter) {
    const args = ['issue', 'list', '--company-id', this.cfg.companyId];
    if (statuses.length) args.push('--status', statuses.join(','));
    return applyIssueFilter(asArray(await this.run(args)), filter);
  }
  async listComments(id: string) { return asArray(await this.run(['issue', 'comments', id])); }
  async listInteractions(id: string) { return asArray(await this.run(['issue', 'interactions', id])); }
  async listDocuments(id: string) { return asArray(await this.run(['issue', 'documents', id])); }
  async listAgents() { return asArray(await this.run(['agent', 'list', '--company-id', this.cfg.companyId])); }
  getIssue(id: string) { return orNull(this.run(['issue', 'get', id]) as Promise<RawRecord>); }
  getDocument(id: string, key: string) { return orNull(this.run(['issue', 'document:get', id, key]) as Promise<RawRecord>); }
  async createComment(id: string, body: string, attachmentIds?: string[]) {
    const args = ['issue', 'comment', id, '--body', body];
    if (attachmentIds?.length) args.push('--attachment-id', ...attachmentIds);
    return (await this.run(args)) as RawRecord;
  }
  async listAttachments(id: string) { return asArray(await this.run(['issue', 'attachments', id])); }
  // The CLI reads and writes files, so these go through a private temp dir.
  async uploadAttachment(id: string, file: UploadFile) {
    const dir = await mkdtemp(join(tmpdir(), 'crainframe-'));
    try {
      const path = join(dir, safeName(file.name));
      await writeFile(path, file.data);
      return (await this.run(['issue', 'attachment:upload', id, '--company-id', this.cfg.companyId, '--file', path])) as RawRecord;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  async getAttachmentContent(attachmentId: string) {
    const dir = await mkdtemp(join(tmpdir(), 'crainframe-'));
    try {
      const path = join(dir, 'content');
      const meta = await orNull(this.run(['issue', 'attachment:download', attachmentId, '--out', path]) as Promise<RawRecord>);
      if (!meta) return null;
      return {
        contentType: String(meta.contentType ?? 'application/octet-stream'),
        data: await readFile(path),
        filename: typeof meta.originalFilename === 'string' ? meta.originalFilename : null,
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  async respondInteraction(id: string, iid: string, answers: Answer[], summaryMarkdown?: string) {
    const args = ['issue', 'interaction:respond', id, iid, '--answers-json', JSON.stringify(answers)];
    if (summaryMarkdown) args.push('--summary-markdown', summaryMarkdown);
    return (await this.run(args)) as RawRecord;
  }
  async acceptInteraction(id: string, iid: string, selectedOptionIds?: string[]) {
    const args = ['issue', 'interaction:accept', id, iid];
    if (selectedOptionIds?.length) args.push('--selected-option-ids', selectedOptionIds.join(','));
    return (await this.run(args)) as RawRecord;
  }
  async rejectInteraction(id: string, iid: string, reason?: string) {
    const args = ['issue', 'interaction:reject', id, iid];
    if (reason) args.push('--reason', reason);
    return (await this.run(args)) as RawRecord;
  }
  async updateIssue(id: string, patch: IssuePatch) {
    const args = ['issue', 'update', id];
    if (patch.status) args.push('--status', patch.status);
    if (patch.comment) args.push('--comment', patch.comment);
    return (await this.run(args)) as RawRecord;
  }
  async createIssue(input: NewIssue) {
    const args = ['issue', 'create', '--company-id', this.cfg.companyId, '--title', input.title, '--description', input.description, '--status', input.status];
    if (input.assigneeAgentId) args.push('--assignee-agent-id', input.assigneeAgentId);
    return (await this.run(args)) as RawRecord;
  }
  async putDocument(id: string, key: string, body: string, title?: string) {
    const args = ['issue', 'document:put', id, key, '--format', 'markdown', '--body', body];
    if (title) args.push('--title', title);
    return (await this.run(args)) as RawRecord;
  }
  async deleteDocument(): Promise<void> { throw new PaperclipError(501, 'deleting a document needs the REST transport (set PAPERCLIP_API_KEY)'); }
  async listRuns(id: string) { return asArray(await this.run(['issue', 'runs', id])); }
  async getRunLog(): Promise<string> {
    throw new PaperclipError(501, 'run transcripts need the REST transport (set PAPERCLIP_API_KEY)');
  }
  readDocument(id: string, key: string) { return this.getDocument(id, key); }
  async wakeAgent(agentId: string, issueId: string, commentId: string | null) {
    const b = wakeBody(issueId, commentId);
    return (await this.run(['agent', 'wake', agentId, '--source', b.source, '--trigger', b.triggerDetail, '--reason', b.reason,
      '--payload', JSON.stringify(b.payload)])) as RawRecord;
  }
  async listActivity(): Promise<RawRecord[]> { throw new PaperclipError(501, 'the live view needs the REST transport (set PAPERCLIP_API_KEY)'); }
  async listLiveRuns(): Promise<RawRecord[]> { throw new PaperclipError(501, 'the live view needs the REST transport (set PAPERCLIP_API_KEY)'); }
  async listRecentDocuments(): Promise<RawRecord[]> { throw new PaperclipError(501, 'the artifact list needs the REST transport (set PAPERCLIP_API_KEY)'); }
  async listRecentFiles(): Promise<RawRecord[]> { return []; }
  async deleteAttachment(): Promise<void> { throw new PaperclipError(501, 'deleting a file needs the REST transport (set PAPERCLIP_API_KEY)'); }
  async listCompanies(): Promise<RawRecord[]> { return asArray(await this.run(['company', 'list'])); }
  async whoami(): Promise<RawRecord | null> { return null; }
}

/** An on-demand wake scoped to one issue, the shape Paperclip's own wakes
 *  carry (taskId/issueId/taskKey; wakeCommentId names what woke it). */
export function wakeBody(issueId: string, commentId: string | null) {
  return {
    source: 'on_demand' as const,
    triggerDetail: 'manual' as const,
    reason: 'board_comment_addressed',
    payload: { issueId, taskId: issueId, taskKey: issueId, ...(commentId ? { wakeCommentId: commentId } : {}) },
  };
}

/** A file name with no path in it, for the CLI's temp copy (which becomes
 *  the attachment's name upstream). */
export function safeName(name: string): string {
  const n = basename(name.replace(/\\/g, '/')).replace(/[\x00-\x1f]/g, '').trim();
  return n && n !== '.' && n !== '..' ? n.slice(0, 200) : 'file';
}

/** multipart/form-data with one `file` field, the shape upstream's multer expects. */
export function multipart(file: UploadFile): { payload: Buffer; contentType: string } {
  const boundary = `----crainframe-${randomUUID()}`;
  const name = safeName(file.name).replace(/"/g, "'");
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\n` +
    `Content-Type: ${file.contentType || 'application/octet-stream'}\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { payload: Buffer.concat([head, file.data, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** A 404 from Paperclip means "no such record", not a failure. The CLI
 *  surfaces it only as text, so match that too. */
async function orNull(p: Promise<RawRecord>): Promise<RawRecord | null> {
  try {
    return (await p) ?? null;
  } catch (e) {
    if (e instanceof PaperclipError && (e.status === 404 || /\b404\b|not found/i.test(e.message))) return null;
    throw e;
  }
}

export class PaperclipError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
