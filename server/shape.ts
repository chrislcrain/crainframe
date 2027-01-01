import type {
  AgentAppearance, AgentNode, Artifact, Card, Conversation, Helper, LiveEvent, LiveParty,
  Actor, AgentInfo, AgentRun, Attachment, Brief, BriefSections, Comment, Transcript, TranscriptStep, Interaction, MessageChannel, MessageMeta, Priority, Question, ReplyDraft, Sections, Task, TaskDocument, TaskStatus,
} from '../shared/types.js';
import { isHousekeepingKey, type RawRecord } from './paperclip.js';
import { colorFor, GENERIC_PROFILE, spreadColor, type KindRule } from './profile.js';

/** Pure normalization from Paperclip records to wire types. No I/O; every
 *  function here is deterministic given its inputs and `now`. */

const str = (v: unknown): string | null => (typeof v === 'string' && v.length ? v : null);

export type AgentNames = Record<string, string>;

export function agentNames(raw: RawRecord[]): AgentNames {
  const out: AgentNames = {};
  for (const a of raw) {
    const id = str(a.id);
    if (id) out[id] = str(a.name) ?? id.slice(0, 8);
  }
  return out;
}

/** A chat's ticket title: its first line, cut at a word near 80 characters. */
export function chatTitle(body: string): string {
  const line = body.trim().split('\n')[0].replace(/[#*_`>]/g, '').trim() || 'New chat';
  if (line.length <= 80) return line;
  const cut = line.slice(0, 80);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 40 ? cut.lastIndexOf(' ') : 80)}…`;
}

/** Agents for the sidebar, by name. Terminated agents cannot take a chat. */
export function agentInfos(raw: RawRecord[]): AgentInfo[] {
  return raw
    .map((a): AgentInfo | null => {
      const id = str(a.id);
      if (!id) return null;
      return { id, name: str(a.name) ?? id.slice(0, 8), role: str(a.role), title: str(a.title), status: str(a.status) };
    })
    .filter((a): a is AgentInfo => a !== null && a.status !== 'terminated')
    .sort((a, b) => a.name.localeCompare(b.name));
}

// What the instance's profile says about reading tickets. Set once at
// startup (`configureShape`); the default assumes nothing about the instance.
export interface ShapeRules {
  messages: boolean;
  briefsTitle: string | null;
  ignoreTitles: RegExp[];
  kinds: KindRule[];
  /** Text in a ticket's description that is for agents or code, not a person: each match is left out of `summary`. */
  hideText?: RegExp[];
}
let rules: ShapeRules = { messages: false, briefsTitle: null, ignoreTitles: [], kinds: GENERIC_PROFILE().kinds };
export function configureShape(next: ShapeRules): void { rules = next; }
export const shapeRules = (): ShapeRules => rules;

export function actorOf(agentId: unknown, userId: unknown, names: AgentNames): Actor {
  const a = str(agentId);
  if (a) return { kind: 'agent', id: a, name: names[a] ?? a.slice(0, 8) };
  const u = str(userId);
  if (u) return { kind: 'user', id: u, name: 'You' };
  return { kind: 'system', id: null, name: 'Paperclip' };
}

// Housekeeping tickets by title, as the profile lists them. Paperclip's own
// routine runs are caught by their origin (`isRoutineIssue`).
export const isRoutine = (title: string): boolean => rules.ignoreTitles.some((re) => re.test(title.trim()));
export const isRoutineIssue = (raw: RawRecord): boolean => raw.originKind === 'routine_execution' || isRoutine(String(raw.title ?? ''));
/** Label names off an issue, whichever way the transport spells them. */
// ------------------------------------------------------------ actions ----
// A ticket says what it asks of its reader with key-value labels:
// `action.<name>` set to a state word. Any name is an action; nothing here
// knows the list. A handful of state words mean the action is over, and
// every other value means it is still open.

export const ACTION_PREFIX = 'action.';
const CLOSED_STATES = new Set(['accepted', 'declined', 'sent', 'retired', 'done', 'dismissed', 'closed', 'cancelled']);
export const actionOpen = (state: string): boolean => !CLOSED_STATES.has(state.trim().toLowerCase());
export function actionsOf(raw: RawRecord): Record<string, string> {
  const kv = raw.kvLabels ?? raw.kv_labels, out: Record<string, string> = {};
  if (!kv || typeof kv !== 'object' || Array.isArray(kv)) return out;
  for (const [k, v] of Object.entries(kv as RawRecord)) {
    const name = k.toLowerCase().startsWith(ACTION_PREFIX) ? k.slice(ACTION_PREFIX.length).trim().toLowerCase() : '';
    if (name && typeof v === 'string' && v.trim()) out[name] = v.trim().toLowerCase();
  }
  return out;
}
/** The key of the profile's reply kind, which is also the name of the reply action. */
const replyKey = (): string | null => rules.kinds.find((k) => k.flow === 'reply')?.key ?? null;
/** The labels to write when a reply goes out from a ticket that declares a
 *  reply action still open; null when it declares none. */
export function sentLabels(raw: RawRecord): Record<string, string> | null {
  const key = replyKey(), state = key ? actionsOf(raw)[key] : undefined;
  return key && state && actionOpen(state) ? { [`${ACTION_PREFIX}${key}`]: 'sent' } : null;
}
/** Action names on these tickets that are not kinds of the profile, in the
 *  order first seen: each becomes a kind of its own on the board. */
export function extraActions(tasks: Task[]): string[] {
  const known = new Set(rules.kinds.map((k) => k.key)), out: string[] = [];
  for (const t of tasks) for (const name of Object.keys(t.actions)) if (!known.has(name) && !out.includes(name)) out.push(name);
  return out;
}

export const labelsOf = (raw: RawRecord): string[] =>
  (Array.isArray(raw.labels) ? raw.labels : []).map((l) => (typeof l === 'string' ? l : str((l as RawRecord)?.name))).filter((l): l is string => Boolean(l));

// A filing agent's ticket layout: **Source:** / **What changed:** / **Why it
// matters:** / **Proposed action:** / **Deadline:**. Headings may appear as
// bold markdown or bare "Heading:" at line start.
const SECTION_KEYS: [RegExp, keyof Sections][] = [
  [/^source$/i, 'source'],
  [/^what changed$/i, 'whatChanged'],
  [/^why it matters$/i, 'whyItMatters'],
  [/^proposed action$/i, 'proposedAction'],
  [/^deadline$/i, 'deadline'],
];
const HEADING_RE = /^\s*(?:\*\*|__)?\s*([A-Za-z][A-Za-z ]{2,30}?)\s*:\s*(?:\*\*|__)?\s*(.*)$/;

export function parseSections(description: string): Sections {
  const out: Sections = {};
  let current: keyof Sections | null = null;
  const rest: string[] = [];
  for (const line of description.split(/\r?\n/)) {
    const m = HEADING_RE.exec(line);
    const key = m ? SECTION_KEYS.find(([re]) => re.test(m[1]))?.[1] : undefined;
    if (m && key) {
      current = key;
      out[key] = m[2].trim();
      continue;
    }
    if (current) out[current] = `${out[current] ?? ''}\n${line}`.trim();
    else rest.push(line);
  }
  const r = rest.join('\n').trim();
  if (r) out.rest = r;
  return out;
}

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11,
};
const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Deadline text -> "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM" (no zone). Handles the
 * forms agents write: "none", ISO dates, "Nov 6", "Mon 10/26 11:59pm ET",
 * "11/6/2026", "by Friday Nov 6 at 5pm". Year is inferred from `now` when
 * absent: a month/day more than 30 days in the past rolls to next year.
 */
export function parseDeadline(text: string | undefined, now: Date): string | null {
  if (!text) return null;
  const t = text.trim();
  if (!t || /^(none|n\/a|no deadline|—|-)\b/i.test(t)) return null;

  let y: number | null = null, mo: number | null = null, d: number | null = null;
  const iso = /(\d{4})-(\d{2})-(\d{2})/.exec(t);
  const slash = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/.exec(t);
  const named = /\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/i.exec(t);
  if (iso) [y, mo, d] = [Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])];
  else if (slash) [mo, d, y] = [Number(slash[1]) - 1, Number(slash[2]), slash[3] ? Number(slash[3].length === 2 ? `20${slash[3]}` : slash[3]) : null];
  else if (named) [mo, d, y] = [MONTHS[named[1].toLowerCase().slice(0, named[1].toLowerCase().startsWith('sept') ? 4 : 3)], Number(named[2]), named[3] ? Number(named[3]) : null];
  if (mo === null || d === null || mo < 0 || mo > 11 || d < 1 || d > 31) return null;

  if (y === null) {
    y = now.getFullYear();
    const candidate = new Date(y, mo, d);
    if (candidate.getTime() < now.getTime() - 30 * 86400e3) y += 1;
  }
  let out = `${y}-${pad(mo + 1)}-${pad(d)}`;

  const time = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(t) ?? /\b(\d{1,2}):(\d{2})\b/.exec(t);
  if (time) {
    let h = Number(time[1]);
    const min = Number(time[2] ?? 0);
    const ap = (time[3] ?? '').toLowerCase();
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    if (h >= 0 && h < 24 && min >= 0 && min < 60) out += `T${pad(h)}:${pad(min)}`;
  }
  return out;
}

const STATUSES = new Set<TaskStatus>(['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done', 'cancelled']);
const PRIORITIES = new Set<Priority>(['critical', 'high', 'medium', 'low', 'none']);

export function normalizeIssue(raw: RawRecord, names: AgentNames, now: Date): Task {
  const description = str(raw.description) ?? '';
  const sections = parseSections(description);
  const status = str(raw.status) as TaskStatus | null;
  const priority = str(raw.priority) as Priority | null;
  const title = str(raw.title) ?? '(untitled)';
  const assigneeAgent = str(raw.assigneeAgentId);
  const assigneeUser = str(raw.assigneeUserId);
  return {
    id: String(raw.id),
    identifier: str(raw.identifier) ?? String(raw.id).slice(0, 8),
    title,
    status: status && STATUSES.has(status) ? status : 'todo',
    priority: priority && PRIORITIES.has(priority) ? priority : 'none',
    assignee: assigneeAgent || assigneeUser ? actorOf(assigneeAgent, assigneeUser, names) : null,
    projectId: str(raw.projectId),
    parentId: str(raw.parentId),
    description,
    summary: humanText(description),
    sections,
    deadline: parseDeadline(sections.deadline, now),
    routine: isRoutineIssue(raw),
    labels: labelsOf(raw),
    actions: actionsOf(raw),
    origin: str(raw.originKind),
    message: messageMetaOf(description),
    dedupeKey: dedupeKeyOf(description),
    working: Boolean(str(raw.executionRunId) ?? str(raw.checkoutRunId)),
    createdAt: str(raw.createdAt) ?? '',
    updatedAt: str(raw.updatedAt) ?? '',
    lastActivityAt: str(raw.lastActivityAt),
    completedAt: str(raw.completedAt) ?? str(raw.cancelledAt),
  };
}

/** Where Paperclip lives, for links that leave crainframe. */
export interface PaperclipLinks {
  publicUrl: string;
  companySlug: string;
}

/** A comment, with its files: those bound to it, plus any file on the ticket
 *  its body links to (agents often upload to the issue and link the file in
 *  prose). Links are rewritten by `resolveLinks`. */
export function normalizeComment(
  raw: RawRecord, names: AgentNames, attachments: Attachment[] = [], links?: PaperclipLinks
): Comment | null {
  if (raw.deletedAt) return null;
  const id = String(raw.id);
  const body = str(raw.body) ?? '';
  const linked = linkedAttachmentIds(body);
  return {
    id,
    createdAt: str(raw.createdAt) ?? '',
    author: actorOf(raw.authorAgentId ?? raw.derivedAuthorAgentId, raw.authorUserId, names),
    body: links ? resolveLinks(body, attachments, links) : body,
    attachments: attachments.filter((a) => a.commentId === id || linked.has(a.id)),
  };
}

const ATTACHMENT_LINK = /\/api\/attachments\/([0-9a-f-]{36})(?:\/content)?(?:\?[^\s)"'>]*)?/gi;

export function linkedAttachmentIds(body: string): Set<string> {
  return new Set([...body.matchAll(ATTACHMENT_LINK)].map((m) => m[1].toLowerCase()));
}

/**
 * Agents write links relative to Paperclip (`/api/attachments/<id>/content`,
 * `/ACME/issues/ACME-12`), which resolve against crainframe's origin and go
 * nowhere. An attachment link becomes our proxy of that file (which
 * downloads HTML rather than rendering it); any other root-relative markdown
 * link gets Paperclip's origin.
 */
export function resolveLinks(body: string, attachments: Attachment[], links: PaperclipLinks): string {
  const byId = new Map(attachments.map((a) => [a.id.toLowerCase(), a]));
  const out = body.replace(ATTACHMENT_LINK, (match, id: string) => {
    const a = byId.get(id.toLowerCase());
    return a ? a.url : `${links.publicUrl}${match}`;
  });
  return out.replace(/\]\((\/(?!\/)[^)\s]*)\)/g, (_, path: string) =>
    path.startsWith('/api/attachments/') ? `](${path})` : `](${links.publicUrl}${path})`);
}

export function normalizeAttachment(raw: RawRecord): Attachment {
  const id = String(raw.id);
  const name = str(raw.originalFilename) ?? 'file';
  const contentType = str(raw.contentType) ?? 'application/octet-stream';
  return {
    id,
    name,
    contentType,
    byteSize: Number(raw.byteSize ?? 0),
    commentId: str(raw.issueCommentId),
    createdAt: str(raw.createdAt) ?? '',
    url: `/api/attachments/${encodeURIComponent(id)}`,
    isHtml: /^(text\/html|application\/xhtml\+xml)\b/i.test(contentType) || /\.x?html?$/i.test(name),
  };
}

/** Types the browser may render inline from our origin. Everything else is
 *  served as a download, so an uploaded HTML or SVG file can never run here. */
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/plain']);
export const inlineSafe = (contentType: string) => INLINE_TYPES.has(contentType.split(';')[0].trim().toLowerCase());

function questionsOf(payload: unknown): Question[] | undefined {
  const qs = (payload as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(qs)) return undefined;
  return qs.map((q) => {
    const r = q as RawRecord;
    const options = Array.isArray(r.options) ? (r.options as RawRecord[]) : [];
    return {
      id: String(r.id),
      prompt: str(r.prompt) ?? '',
      selectionMode: r.selectionMode === 'multi' ? 'multi' : 'single',
      required: r.required === true,
      allowOther: r.allowOther === true || options.some((o) => o.freeText === true),
      options: options
        .filter((o) => o.freeText !== true)
        .map((o) => ({ id: String(o.id), label: str(o.label) ?? String(o.id), description: str(o.description) })),
    };
  });
}

export function normalizeInteraction(raw: RawRecord, names: AgentNames): Interaction {
  return {
    id: String(raw.id),
    kind: str(raw.kind) ?? 'unknown',
    status: str(raw.status) ?? 'unknown',
    title: str(raw.title),
    summary: str(raw.summary),
    createdBy: actorOf(raw.createdByAgentId, raw.createdByUserId, names),
    createdAt: str(raw.createdAt) ?? '',
    resolvedAt: str(raw.resolvedAt),
    resolvedBy: raw.resolvedByAgentId || raw.resolvedByUserId ? actorOf(raw.resolvedByAgentId, raw.resolvedByUserId, names) : null,
    resolution: resolutionOf(raw),
    questions: questionsOf(raw.payload),
    payload: raw.payload ?? null,
    result: raw.result ?? null,
  };
}

const OUTCOME_LABEL: Record<string, string> = {
  answered: 'Answered', accepted: 'Accepted', rejected: 'Declined', withdrawn: 'Withdrawn',
  superseded: 'Superseded', expired: 'Expired', cancelled: 'Cancelled',
};

/** One line (or a short list) saying how a card ended: the options picked,
 *  the agent's summary, or the reason it was withdrawn. */
export function resolutionOf(raw: RawRecord): string | null {
  const status = str(raw.status) ?? 'unknown';
  if (status === 'pending') return null;
  const result = (raw.result ?? {}) as { outcome?: string; reason?: string; summaryMarkdown?: string; answers?: RawRecord[] };
  const outcome = str(result.outcome) ?? status;
  const head = OUTCOME_LABEL[outcome] ?? outcome.replace(/_/g, ' ');
  const questions = questionsOf(raw.payload) ?? [];
  const answers = (Array.isArray(result.answers) ? result.answers : []).map((a) => {
    const q = questions.find((x) => x.id === a.questionId);
    const picked = (Array.isArray(a.optionIds) ? (a.optionIds as string[]) : [])
      .map((id) => q?.options.find((o) => o.id === id)?.label ?? id);
    const other = str(a.otherText);
    return [...picked, ...(other ? [other] : [])].join('; ');
  }).filter(Boolean);
  const detail = answers.length === 1 ? answers[0] : answers.length ? `\n${answers.map((x) => `- ${x}`).join('\n')}` : str(result.reason);
  const line = detail ? `**${head}:** ${detail}` : `**${head}**`;
  const summary = str(result.summaryMarkdown);
  return summary ? `${line}\n\n${summary}` : line;
}

export function normalizeDocument(raw: RawRecord): TaskDocument {
  return { key: str(raw.key) ?? String(raw.id ?? ''), title: str(raw.title), updatedAt: str(raw.updatedAt) };
}

const byTime = (a: { createdAt: string }, b: { createdAt: string }) => a.createdAt.localeCompare(b.createdAt);
export const sortChronological = <T extends { createdAt: string }>(xs: T[]): T[] => [...xs].sort(byTime);

// The message-ticket lines (a profile with `messages`): **Channel:** / **Attention:** /
// **Thread:** / **Contact:** / **Link:**, bold or bare, anywhere in the
// description. A ticket is a message ticket iff it has Channel and Thread.
// The lines may be written bare or as a markdown list (`- **Channel:** chat`): agents do both.
const META_RE = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?\s*(channel|attention|thread|contact|link)\s*:\s*(?:\*\*|__)?\s*(.*?)\s*$/i;
const CHANNELS = new Set<MessageChannel>(['imessage', 'whatsapp', 'gmail']);
const NONE_RE = /^(none|n\/a|—|-)?$/i;
// Values may come wrapped in backticks or as a markdown link.
const unwrap = (v: string) => v.replace(/^`(.*)`$/, '$1').replace(/^<(.*)>$/, '$1').replace(/^\[[^\]]*\]\((.*)\)$/, '$1').trim();

export function parseMessageMeta(description: string): MessageMeta | null {
  const found: Record<string, string> = {};
  for (const line of description.split(/\r?\n/)) {
    const m = META_RE.exec(line);
    if (m && !(m[1].toLowerCase() in found)) found[m[1].toLowerCase()] = unwrap(m[2]);
  }
  const channel = found.channel?.toLowerCase() as MessageChannel | undefined;
  const thread = found.thread;
  if (!channel || !CHANNELS.has(channel) || !thread || NONE_RE.test(thread)) return null;
  const opt = (v: string | undefined) => (v && !NONE_RE.test(v) ? v : null);
  return { channel, attention: opt(found.attention), thread, contact: opt(found.contact), link: opt(found.link) };
}

/** The message meta of a ticket, on instances that use the message contract. */
export const messageMetaOf = (description: string): MessageMeta | null => (rules.messages ? parseMessageMeta(description) : null);

export const DRAFT_KEY = 'reply-draft';

/** The comment that closes a duplicate. Naming the kept ticket is also how
 *  Paperclip links the two: it records the mention as a reference and shows
 *  it on both tickets. */
export const duplicateComment = (keep: string) => `Duplicate of ${keep}: same item, tracked there. Closed from crainframe.`;

// ------------------------------------------------------------- dedupe ----
// Agents file the same item more than once (two runs, or two agents on one
// thread). What makes two tickets "the same" is the thing they are about,
// which the agents write into the description: a `**Key:**` line, else a
// message ticket's `**Attention:**` line, else an attention item named in
// the Source prose of tickets
// filed before the contract. Keys compare case-insensitively.

const KEY_LINE_RE = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?\s*(key|attention)\s*:\s*(?:\*\*|__)?\s*(.*?)\s*$/i;
const ATTENTION_PROSE_RE = /attention (?:item|mark) `?([a-z]+\|[^\s`|,]+\|[a-z_]+)`?/i;

export function dedupeKeyOf(description: string): string | null {
  const lines: Record<string, string> = {};
  for (const line of description.split(/\r?\n/)) {
    const m = KEY_LINE_RE.exec(line);
    if (m && !(m[1].toLowerCase() in lines)) lines[m[1].toLowerCase()] = unwrap(m[2]);
  }
  const k = [lines.key, lines.attention, ATTENTION_PROSE_RE.exec(description)?.[1]].find((v) => v && !NONE_RE.test(v));
  return k ? k.toLowerCase() : null;
}

/** The `reply-draft` issue document (API: body + latestRevisionNumber; the
 *  Postgres read returns the same names) -> the draft, or null. */
export function normalizeDraft(raw: RawRecord | null): ReplyDraft | null {
  if (!raw) return null;
  const text = typeof raw.body === 'string' ? raw.body : null;
  if (text === null) return null;
  const rev = Number(raw.latestRevisionNumber);
  return { text, revision: Number.isFinite(rev) ? rev : 1, updatedAt: str(raw.updatedAt), noReply: NO_REPLY_RE.test(text) };
}

/** The drafting agent's "nothing to send" draft. */
const NO_REPLY_RE = /^\s*\[\s*no reply to send\b/i;

/** Markdown blockquote of the exact text sent, for the record comment. */
/** Whether sending on this ticket is the whole of it. A reply card is done
 *  once the reply is out; any other kind of card that carries a thread (a
 *  plan someone raised in a chat) still has its own action to take. */
export const closesOnSend = (t: Task) => cardKindOf(t).flow === 'reply';

export function sentComment(text: string, kind: 'draft' | 'own', revision?: number): string {
  const how = kind === 'draft' ? `draft rev ${revision}` : 'own reply';
  return `Sent via crainframe (${how}):\n\n${text.split(/\r?\n/).map((l) => `> ${l}`).join('\n')}`;
}

// ----------------------------------------------------------- activity ----
// Agent runs Paperclip associates with a ticket (`GET /api/issues/:id/runs`)
// and their logs (`GET /api/heartbeat-runs/:id/log`). A log is NDJSON of
// {ts, stream, chunk}; the stdout chunks, joined, are the adapter's own NDJSON
// events (acpx: text deltas, tool calls, a result). Everything here reads
// only what a transcript needs and ignores the rest.

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function normalizeRun(
  raw: RawRecord, names: AgentNames, issueId: string, identifiers: Record<string, string> = {},
): AgentRun | null {
  const id = str(raw.runId) ?? str(raw.id);
  if (!id) return null;
  const usage = (raw.usageJson ?? {}) as RawRecord;
  const context = str(raw.contextIssueId);
  return {
    id,
    agent: actorOf(raw.agentId, null, names),
    status: str(raw.status) ?? 'queued',
    trigger: str(raw.invocationSource),
    startedAt: str(raw.startedAt),
    finishedAt: str(raw.finishedAt),
    createdAt: str(raw.createdAt) ?? str(raw.startedAt) ?? '',
    costUsd: num(usage.costUsd) ?? num(usage.total_cost_usd),
    via: context && context !== issueId ? { id: context, identifier: identifiers[context] ?? null } : null,
  };
}

const LIVE_RUN = new Set(['queued', 'running']);
export const isLiveRun = (status: string) => LIVE_RUN.has(status);

/** Longest text kept for one tool input / output; the rest is cut with a note. */
export const STEP_TEXT_MAX = 4000;

const clip = (s: string, max = STEP_TEXT_MAX): [string, boolean] =>
  s.length > max ? [`${s.slice(0, max)}\n… (${s.length - max} more characters)`, true] : [s, false];

/** A tool's name as a person reads it: MCP tools lose their gateway prefix
 *  (`mcp__paperclip-assigned__mcp_app-…-65313df0_list-attention` ->
 *  `list-attention`), the shell is "Shell". */
export function toolName(raw: string): string {
  const last = raw.split('__').pop() ?? raw;
  const bare = last.replace(/^mcp_app-.*?[0-9a-f]{8}_/, '').replace(/^mcp_/, '');
  return bare === 'Terminal' || bare === 'Bash' ? 'Shell' : bare || raw;
}

/** A run log -> its transcript: the agent's words and its tool calls, in order. */
export function parseTranscript(runId: string, content: string, opts: { live?: boolean; partial?: boolean } = {}): Transcript {
  let stdout = '';
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as { stream?: string; chunk?: string };
      if (rec.stream === 'stdout' && typeof rec.chunk === 'string') stdout += rec.chunk;
    } catch { /* a torn last line while the run writes */ }
  }
  const steps: TranscriptStep[] = [];
  const tools = new Map<string, Extract<TranscriptStep, { kind: 'tool' }>>();
  let truncated = Boolean(opts.partial);
  let said = '';
  const flush = () => {
    const text = said.trim();
    if (text) steps.push({ kind: 'say', text });
    said = '';
  };
  for (const line of stdout.split('\n')) {
    let e: Record<string, unknown>;
    try { e = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
    if (e.type === 'acpx.text_delta') {
      if (e.channel === undefined || e.channel === 'output') said += String(e.text ?? '');
      continue;
    }
    if (e.type !== 'acpx.tool_call') continue;
    const id = str(e.toolCallId);
    if (!id) continue;
    const text = String(e.text ?? '');
    let step = tools.get(id);
    if (!step) {
      flush();
      step = { kind: 'tool', id, name: toolName(str(e.name) ?? 'tool'), input: null, output: null, status: 'pending' };
      tools.set(id, step);
      steps.push(step);
    }
    const done = /^tool call \((completed|failed)\):\s?/.exec(text);
    if (e.status === 'completed' || e.status === 'failed' || done) {
      step.status = e.status === 'failed' || done?.[1] === 'failed' ? 'failed' : 'completed';
      const [out, cut] = clip(text.replace(/^tool call \((?:completed|failed)\):\s?/, ''));
      step.output = out || null;
      truncated ||= cut;
    } else if (e.status !== 'pending' && text && text !== 'tool call' && text !== str(e.name) && step.input === null) {
      // The first plain update says what was asked: the command, the query.
      const [inp, cut] = clip(text.replace(new RegExp(`^${escapeRe(str(e.name) ?? '')}:\\s*`), ''), 2000);
      step.input = inp;
      truncated ||= cut;
    }
  }
  flush();
  return { runId, steps, live: Boolean(opts.live), truncated };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ------------------------------------------------------------- briefs ----
// A briefing agent may keep one markdown summary per open
// ticket as a document on its own standing ticket, so writing a brief never
// touches (or wakes anyone on) the ticket it describes. The key is the
// ticket's identifier, lowercased: `brief-acme-2594`.

export const BRIEF_PREFIX = 'brief-';
export const briefKey = (identifier: string) => `${BRIEF_PREFIX}${identifier.toLowerCase()}`;

export function normalizeBrief(raw: RawRecord | null): Brief | null {
  const text = typeof raw?.body === 'string' ? raw.body.trim() : '';
  return text ? { text, updatedAt: str(raw?.updatedAt), sections: parseBrief(text) } : null;
}

// The brief's layout: **Bottom line:** / **Waiting on you:** / **Waiting
// on others:** / **What happened:** / **Open questions:**, bold or bare.
const BRIEF_KEYS: [RegExp, keyof BriefSections][] = [
  [/^bottom line$/i, 'bottomLine'],
  [/^waiting on you$/i, 'waitingOnYou'],
  [/^waiting on others$/i, 'waitingOnOthers'],
  [/^what happened$/i, 'whatHappened'],
  [/^open questions$/i, 'openQuestions'],
];
const BRIEF_HEAD_RE = /^\s*(?:\*\*|__)?([A-Za-z ]{3,30}?)\s*:\s*(?:\*\*|__)?\s*(.*)$/;

export function parseBrief(text: string): BriefSections {
  const out: BriefSections = {};
  const rest: string[] = [];
  let cur: keyof BriefSections | null = null;
  const buf: Partial<Record<keyof BriefSections, string[]>> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = BRIEF_HEAD_RE.exec(line);
    const key = m ? BRIEF_KEYS.find(([re]) => re.test(m[1].trim()))?.[1] : undefined;
    if (m && key) {
      cur = key;
      buf[key] = m[2] ? [m[2]] : [];
      continue;
    }
    if (cur) buf[cur]!.push(line);
    else rest.push(line);
  }
  for (const [, key] of BRIEF_KEYS) {
    const v = buf[key]?.join('\n').trim();
    if (v) out[key] = v;
  }
  const r = rest.join('\n').trim();
  if (r) out.rest = r;
  return out;
}

/** A board comment addressed to one or more agents:
 *  `@<Agent name>, @<Other>: <text>` (ADDRESS_RE, shared/types.ts). */
export const addressComment = (agentNames: string[], text: string) => `${agentNames.map((n) => `@${n}`).join(', ')}: ${text}`;

/** Bringing another agent in. Paperclip runs only a ticket's owner on that
 *  ticket: a wake for anyone else is cancelled before it starts. So an agent
 *  tagged on a ticket it does not own gets a ticket of its own that carries
 *  the words and points back, and the original says where the ask went. */
export function askTicket(from: { identifier: string; title: string }, text: string): { title: string; description: string } {
  const quoted = text.trim().split('\n').map((l) => `> ${l}`).join('\n');
  return {
    title: chatTitle(`On ${from.identifier}: ${text.replace(/^(@[^:\n]{1,80}:\s*)/, '')}`),
    description: [
      `You were tagged on ${from.identifier} (“${from.title}”):`,
      quoted,
      `Read ${from.identifier} for the context, then answer in a comment on this ticket.`,
    ].join('\n\n'),
  };
}
/** The agents brought in on a ticket: tickets filed under it for an agent
 *  other than its own, open or finished. One that answered stays: the chat
 *  shows it at the moment it did. `keepMs` bounds how far back that goes. */
export const HELPER_KEEP_MS = Infinity;
export function helpersOf(issue: RawRecord, all: RawRecord[], names: AgentNames, now: Date, keepMs = HELPER_KEEP_MS): Helper[] {
  const id = str(issue.id), owner = str(issue.assigneeAgentId);
  if (!id) return [];
  const out: Helper[] = [];
  const seen = new Set<string>();
  for (const r of all) {
    if (str(r.parentId) !== id || seen.has(String(r.id))) continue;
    seen.add(String(r.id));
    const t = normalizeIssue(r, names, now);
    if (t.assignee?.kind !== 'agent' || !t.assignee.id || t.assignee.id === owner || t.routine) continue;
    const closed = t.status === 'done' || t.status === 'cancelled';
    const ended = t.completedAt ?? t.updatedAt;
    if (closed && (t.status === 'cancelled' || now.getTime() - Date.parse(ended) > keepMs)) continue;
    out.push({ id: t.id, identifier: t.identifier, agent: t.assignee, status: t.status, working: t.working, createdAt: t.createdAt, completedAt: closed ? ended : null });
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export const askedNote = (asked: { name: string; identifier: string }[]) =>
  `_${asked.map((a) => `${a.name} was asked in ${a.identifier}`).join('; ')}._`;

// --------------------------------------------------------- crainframe ----
// The board: the org chart, the cards that wait on a person, and each ticket
// as a conversation. All of it derived from the same issue and agent
// records; nothing is stored.

/** crainframe's own settings ticket (pins): cancelled and unassigned so no
 *  agent picks it up, found by title, created on the first save. */
export const CF_SETTINGS_TITLE = 'crainframe settings';
export const PINS_KEY = 'crainframe-pins';
export const CF_SETTINGS_DESCRIPTION = [
  'Settings for crainframe: which conversations are pinned.',
  `The \`${PINS_KEY}\` document holds them. Edit them from crainframe.`,
  'Cancelled and unassigned on purpose: nothing here is work for an agent.',
].join('\n\n');

/** Tickets that are plumbing for a page, never work. */
export const isPlumbing = (title: string) => title === CF_SETTINGS_TITLE || (rules.briefsTitle !== null && title === rules.briefsTitle);

type LookOf = (a: { id: string; name: string; urlKey: string | null; avatarUrl: string | null }) => AgentAppearance;

export function agentNodes(raw: RawRecord[], lookOf: LookOf = GENERIC_PROFILE().lookOf): AgentNode[] {
  const nodes = raw
    .map((a): AgentNode | null => {
      const id = str(a.id);
      if (!id) return null;
      const name = str(a.name) ?? id.slice(0, 8);
      return {
        id, name, role: str(a.role), title: str(a.title), status: str(a.status),
        reportsTo: str(a.reportsTo), capabilities: str(a.capabilities),
        look: lookOf({ id, name, urlKey: str(a.urlKey), avatarUrl: str(a.avatarUrl) }),
      };
    })
    .filter((a): a is AgentNode => a !== null && a.status !== 'terminated');
  const ids = new Set(nodes.map((n) => n.id));
  // Agents nobody chose a colour for share the wheel evenly, in id order, so
  // a roster's colours are distinct and stay put from one read to the next.
  const unset = nodes.filter((n) => n.look.color === colorFor(n.id)).sort((a, b) => a.id.localeCompare(b.id));
  unset.forEach((n, i) => { n.look = { ...n.look, color: spreadColor(i, unset.length) }; });
  // A manager that is gone leaves its reports at the top rather than nowhere.
  return nodes.map((n) => (n.reportsTo && !ids.has(n.reportsTo) ? { ...n, reportsTo: null } : n)).sort((a, b) => a.name.localeCompare(b.name));
}

/** The kind of card a ticket makes: the first of the profile's kinds whose
 *  rule it meets, else the last one (the catch-all). */
export function cardKindOf(t: Task): KindRule {
  const subject = {
    message: t.message !== null, status: t.status, title: t.title, labels: t.labels, origin: t.origin, key: t.dedupeKey,
    assigneeName: t.assignee?.kind === 'agent' ? t.assignee.name : null, assignedToUser: t.assignee?.kind === 'user',
  };
  return rules.kinds.find((k) => k.test(subject)) ?? rules.kinds[rules.kinds.length - 1];
}

const plain = (md: string) => md.replace(/```[\s\S]*?```/g, ' ').replace(/[*_`>#]/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim();
const cut = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, s.lastIndexOf(' ', n) > n * 0.6 ? s.lastIndexOf(' ', n) : n)}…`);

/** A ticket's description as a person reads it. Filing code and agents put
 *  lines in a description for each other: a `Key:` line, and whatever sits
 *  under a "For agents" heading. Those go, and so does
 *  anything the profile's `hideText` matches. */
export function humanText(description: string): string {
  let s = description.replace(/\r\n/g, '\n');
  const marker = /^(?:#{1,6}\s*for agents\b.*|for agents:?)\s*$/im.exec(s);
  if (marker) s = s.slice(0, marker.index);
  s = s.replace(/^key:[ \t].*$/gim, '');
  for (const re of rules.hideText ?? []) s = s.replace(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`), '');
  return s.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

/** What the newest card still waiting on a ticket asks, as one line; null when none is waiting or it does not say. */
export function pendingAsk(interactions: RawRecord[]): string | null {
  const waiting = interactions.filter((r) => r.status === 'pending').sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))[0];
  if (!waiting) return null;
  const p = (waiting.payload ?? {}) as RawRecord;
  const first = Array.isArray(p.questions) ? (p.questions[0] as RawRecord | undefined) : undefined;
  const said = str(p.prompt) ?? str(waiting.title) ?? str(first?.prompt) ?? str(first?.question) ?? str(waiting.summary);
  return said ? cut(plain(said), 150) : null;
}

/** A line or two about a ticket, from the parts of its description that say the most. */
export function previewOf(t: Task, max = 150): string {
  if (t.message && cardKindOf(t).flow === 'reply') {
    const who = t.message.contact ? `${t.message.contact} · ` : '';
    return `${who}${CHANNEL_LABEL[t.message.channel]}`;
  }
  const s = t.sections;
  return cut(plain(s.proposedAction || s.whatChanged || s.whyItMatters || t.summary || t.description), max);
}

const CHANNEL_LABEL: Record<MessageChannel, string> = { imessage: 'iMessage', whatsapp: 'WhatsApp', gmail: 'Gmail' };

/**
 * The cards: open tickets that wait on a person (`in_review`, Paperclip's
 * "waiting on the board", and anything assigned to a person), every open
 * message ticket, and blocked tickets as `stalled`. Routine and plumbing tickets never make a card. Tickets
 * sharing a dedupe key fold into the newest one.
 */
export function cardsOf(tasks: Task[]): Card[] {
  const open = tasks.filter((t) => t.status !== 'done' && t.status !== 'cancelled' && !t.routine && !isPlumbing(t.title));
  const wanted = open.filter((t) => t.message !== null || t.status === 'in_review' || t.status === 'blocked' || t.assignee?.kind === 'user');
  const newestFirst = [...wanted].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const byKey = new Map<string, Card>();
  const out: Card[] = [];
  for (const t of newestFirst) {
    const kept = t.dedupeKey ? byKey.get(t.dedupeKey) : undefined;
    if (kept) {
      kept.duplicates.push(t.identifier);
      continue;
    }
    const kind = cardKindOf(t);
    const card: Card = {
      id: t.id, identifier: t.identifier, kind: kind.key, kinds: [kind.key], flow: kind.flow, title: t.title, sub: previewOf(t), agent: t.assignee, status: t.status,
      stalled: t.status === 'blocked' && t.message === null, deadline: t.deadline, createdAt: t.createdAt, lastActivityAt: t.lastActivityAt,
      channel: t.message?.channel ?? null, contact: t.message?.contact ?? null, replyId: null, duplicates: [],
    };
    if (t.dedupeKey) byKey.set(t.dedupeKey, card);
    out.push(card);
  }
  // A card changes with its ticket. A reply ticket filed under a card that
  // has no thread of its own becomes that card's reply: the card gains the
  // thread, and the reply ticket is not a second card. The newest one wins.
  const cards = new Map(out.map((c) => [c.id, c]));
  const gone = new Set<string>();
  for (const t of newestFirst) {
    const parent = t.message && t.parentId ? cards.get(t.parentId) : undefined;
    if (!t.message || !parent || !cards.has(t.id) || parent.channel !== null || gone.has(parent.id)) continue;
    parent.channel = t.message.channel;
    parent.contact = t.message.contact;
    parent.replyId = t.id;
    gone.add(t.id);
  }
  // What the labels declare wins over what was read from the ticket: an open
  // action is a kind the card is, a closed one is a kind it is no longer. An
  // open action on a ticket filed under a card is the card's too, and that
  // ticket is not a second card.
  const reply = replyKey(), byId = new Map(tasks.map((t) => [t.id, t]));
  for (const t of open) {
    const parent = t.parentId ? cards.get(t.parentId) : undefined;
    if (!parent || gone.has(parent.id)) continue;
    const mine = Object.entries(t.actions).filter(([, state]) => actionOpen(state));
    if (!mine.length) continue;
    const own = byId.get(parent.id)?.actions ?? {};
    for (const [name] of mine) if (!(name in own) && !parent.kinds.includes(name)) parent.kinds.push(name);
    if (reply && t.message && t.actions[reply] && actionOpen(t.actions[reply]) && parent.flow !== 'reply' && !parent.replyId) {
      parent.channel = t.message.channel;
      parent.contact = t.message.contact;
      parent.replyId = t.id;
    }
    gone.add(t.id);
  }
  for (const c of out) {
    if (gone.has(c.id)) continue;
    if (reply && c.channel && c.flow !== 'reply' && !c.kinds.includes(reply)) c.kinds.push(reply);
    const own = Object.entries(byId.get(c.id)?.actions ?? {});
    const on = own.filter(([, state]) => actionOpen(state)).map(([name]) => name);
    const off = own.filter(([, state]) => !actionOpen(state)).map(([name]) => name);
    // A ticket that declares an open action is what it declares, not what it was read as.
    if (on.length) c.kinds = [...on, ...c.kinds.filter((k) => k !== c.kind && !on.includes(k))];
    c.kinds = c.kinds.filter((k) => !off.includes(k));
    if (!c.kinds.length) c.kinds = [c.kind];
    if (!c.kinds.includes(c.kind)) {
      c.kind = c.kinds[0];
      c.flow = rules.kinds.find((k) => k.key === c.kind)?.flow ?? 'task';
    }
    // The main kind, then the profile's kinds in its order, then the rest as found.
    const rank = (k: string) => { const i = rules.kinds.findIndex((r) => r.key === k); return i < 0 ? rules.kinds.length : i; };
    c.kinds = [c.kind, ...c.kinds.filter((k) => k !== c.kind).sort((a, b) => rank(a) - rank(b))];
    if (reply && off.includes(reply) && c.flow !== 'reply') { c.channel = null; c.contact = null; c.replyId = null; }
  }
  return out.filter((c) => !gone.has(c.id));
}

export function conversationsOf(tasks: Task[]): Conversation[] {
  return tasks
    .filter((t) => !t.routine && !isPlumbing(t.title))
    .map((t) => ({
      id: t.id, identifier: t.identifier, title: t.title, status: t.status, agentId: t.assignee?.kind === 'agent' ? t.assignee.id : null,
      preview: previewOf(t, 110), createdAt: t.createdAt, lastActivityAt: t.lastActivityAt, message: t.message !== null, working: t.working,
    }))
    .sort((a, b) => (b.lastActivityAt ?? b.createdAt).localeCompare(a.lastActivityAt ?? a.createdAt));
}

/** The pinned conversation ids out of the settings document (JSON in a fence). */
export function parsePins(body: string | null | undefined): string[] {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(body ?? '');
  try {
    const raw = JSON.parse(fenced ? fenced[1] : body ?? '') as { pins?: unknown };
    return Array.isArray(raw?.pins) ? [...new Set(raw.pins.filter((x): x is string => typeof x === 'string' && /^[0-9a-f-]{36}$/i.test(x)))] : [];
  } catch {
    return [];
  }
}

export const renderPins = (pins: string[]) =>
  `Pinned conversations in crainframe (ticket ids). Edited from crainframe.\n\n\`\`\`json\n${JSON.stringify({ pins }, null, 2)}\n\`\`\`\n`;

export function normalizeArtifact(raw: RawRecord, names: AgentNames): Artifact | null {
  const issueId = str(raw.issueId);
  const issueTitle = str(raw.issueTitle) ?? '';
  if (!issueId || raw.originKind === 'routine_execution' || isRoutine(issueTitle) || isPlumbing(issueTitle)) return null;
  // A file an agent attached: it has a name and no document key.
  if (str(raw.originalFilename) && !str(raw.key)) {
    const file = normalizeAttachment(raw), maker = str(raw.createdByAgentId);
    return {
      issueId, identifier: str(raw.identifier) ?? issueId.slice(0, 8), issueTitle, key: `file:${file.id}`,
      title: file.name, by: maker ? actorOf(maker, null, names) : null, updatedAt: str(raw.createdAt), file,
    };
  }
  const key = str(raw.key);
  if (!key || isHousekeepingKey(key)) return null;
  const author = str(raw.updatedByAgentId) ?? str(raw.createdByAgentId) ?? str(raw.assigneeAgentId);
  return {
    issueId, identifier: str(raw.identifier) ?? issueId.slice(0, 8), issueTitle, key,
    title: str(raw.title) ?? key, by: author ? actorOf(author, null, names) : null, updatedAt: str(raw.updatedAt), file: null,
  };
}

// --------------------------------------------------------------- live ----
// Paperclip's activity log, read as "who just did something to whose work".
// Most of the log is plumbing (leases, cost events, tool-gateway decisions);
// only the rows below become an event. No text from a comment or a message
// ever rides on one: an event names the ticket and what kind of thing happened.

/** What an event needs to know about the ticket it touched. */
export interface IssueRef {
  identifier: string;
  title: string;
  assigneeAgentId: string | null;
  /** A Paperclip routine run, or a title the profile ignores. */
  routine?: boolean;
}

const YOU: LiveParty = { kind: 'user', id: null, name: 'You' };
const SYSTEM: LiveParty = { kind: 'system', id: null, name: 'Paperclip' };

export function liveEventOf(raw: RawRecord, names: AgentNames, issues: Map<string, IssueRef>): LiveEvent | null {
  const id = str(raw.id);
  const action = str(raw.action);
  if (!id || !action) return null;
  const details = (raw.details ?? {}) as RawRecord;
  const actorType = str(raw.actorType);
  const actorAgent = actorType === 'agent' ? str(raw.actorId) ?? str(raw.agentId) : null;
  const from: LiveParty = actorAgent ? { kind: 'agent', id: actorAgent, name: names[actorAgent] ?? 'Agent' } : actorType === 'user' ? YOU : SYSTEM;
  const issueId = raw.entityType === 'issue' ? str(raw.entityId) : null;
  const ref = issueId ? issues.get(issueId) : undefined;
  const isDoc = action.startsWith('issue.document_');
  const title = (isDoc ? null : str(details.title)) ?? ref?.title ?? '';
  const ticket = str(details.identifier) ?? ref?.identifier ?? null;
  const agent = (aid: string | null): LiveParty | null => (aid ? { kind: 'agent', id: aid, name: names[aid] ?? 'Agent' } : null);
  const ev = (kind: LiveEvent['kind'], to: LiveParty | null, text: string): LiveEvent =>
    ({ id, ts: str(raw.createdAt) ?? '', kind, from, to, text, ticket });
  const named = title ? `“${cut(title, 70)}”` : ticket ?? 'a ticket';

  // An agent at work on its own, routine cycles included: no ticket named.
  if (action === 'tool_gateway.call_completed') {
    if (from.kind !== 'agent') return null;
    const tool = str(details.tool);
    return { ...ev('work', null, `used ${tool ? toolName(tool.split(':').pop() ?? tool) : 'a tool'}`), ticket: null };
  }
  // Housekeeping tickets are not news.
  if (ref?.routine || [title, ref?.title].some((x) => x && (isRoutine(x) || isPlumbing(x)))) return null;

  if (action === 'issue.created') {
    const to = agent(str(details.assigneeAgentId));
    if (!to || to.id === from.id) return null;
    return ev('handoff', to, from.kind === 'user' ? `asked for ${named}` : `handed over ${named}`);
  }
  if (action === 'issue.updated') {
    const changes = (details.changes ?? {}) as Record<string, { to?: unknown; from?: unknown }>;
    const newAssignee = str(changes.assigneeAgentId?.to);
    if (newAssignee && newAssignee !== from.id) return ev('handoff', agent(newAssignee), `passed on ${named}`);
    if (changes.status?.to === 'in_review' && from.kind === 'agent') return ev('ask', YOU, `is waiting on you for ${named}`);
    return null;
  }
  if (action === 'issue.comment_added') {
    if (!ref) return null;
    const owner = ref.assigneeAgentId;
    if (from.kind === 'user') return owner ? ev('comment', agent(owner), `replied on ${named}`) : null;
    if (from.kind !== 'agent') return null;
    if (owner && owner !== from.id) return ev('comment', agent(owner), `commented on ${named}`);
    return ev('comment', YOU, `posted an update on ${named}`);
  }
  if (action === 'issue.thread_interaction_created') {
    if (from.kind !== 'agent') return null;
    return ev('ask', YOU, `${details.interactionKind === 'request_confirmation' ? 'asked you to confirm' : 'has a question for you'} on ${named}`);
  }
  if (action === 'issue.document_created' || action === 'issue.document_updated') {
    const key = str(details.key);
    if (!key || isHousekeepingKey(key) || from.kind !== 'agent') return null;
    return ev('artifact', YOU, `wrote ${str(details.title) && details.title !== key ? `“${cut(String(details.title), 60)}”` : key} on ${ticket ?? 'a ticket'}`);
  }
  return null;
}
