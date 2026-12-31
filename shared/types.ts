// Wire types between the crainframe server and page. The server normalizes
// Paperclip's issue/comment/interaction records into these; the page never
// sees a raw Paperclip object.

export type TaskStatus = 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'blocked' | 'done' | 'cancelled';
export type Priority = 'critical' | 'high' | 'medium' | 'low' | 'none';

/** A filing agent's fixed ticket layout, parsed out of the description. Any
 *  section the description lacks is absent; `rest` holds whatever markdown
 *  sat outside the five headings. */
export interface Sections {
  source?: string;
  whatChanged?: string;
  whyItMatters?: string;
  proposedAction?: string;
  deadline?: string;
  rest?: string;
}

export interface Actor {
  kind: 'agent' | 'user' | 'system';
  id: string | null;
  name: string;
}

export interface Task {
  id: string;
  identifier: string;
  title: string;
  status: TaskStatus;
  priority: Priority;
  assignee: Actor | null;
  projectId: string | null;
  parentId: string | null;
  description: string;
  /** The description as a person reads it: without the lines that are there for agents and code (`humanText`). */
  summary: string;
  sections: Sections;
  /** Deadline as "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM" (no zone; render local),
   *  parsed from the Deadline line. null when none or unparseable. */
  deadline: string | null;
  /** Recurring housekeeping tickets (Paperclip routine runs, and titles the profile ignores); hidden by default. */
  routine: boolean;
  labels: string[];
  /** What the ticket's `action.<name>` labels declare: each action by name,
   *  with the state it is in ("proposed", "sent", ...). */
  actions: Record<string, string>;
  /** Paperclip's originKind (manual, routine_execution, ...). */
  origin: string | null;
  /** Set on message tickets (a profile with `messages`). */
  message: MessageMeta | null;
  /** What the ticket is about, as a stable key (`dedupeKeyOf`): open tickets
   *  sharing one are the same item filed twice. */
  dedupeKey: string | null;
  /** An agent run holds the ticket right now (Paperclip's execution/checkout
   *  lock): a reply is on its way. */
  working: boolean;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string | null;
  completedAt: string | null;
}

export interface Comment {
  id: string;
  createdAt: string;
  author: Actor;
  body: string;
  /** Files bound to this comment. */
  attachments: Attachment[];
}

/** A file on a ticket. `url` is crainframe's own proxy of Paperclip's
 *  content route, which needs the board's credentials. */
export interface Attachment {
  id: string;
  name: string;
  contentType: string;
  byteSize: number;
  commentId: string | null;
  createdAt: string;
  url: string;
  /** HTML is never rendered from our origin; its link downloads the file. */
  isHtml: boolean;
}

export interface QuestionOption {
  id: string;
  label: string;
  description?: string | null;
}

export interface Question {
  id: string;
  prompt: string;
  selectionMode: 'single' | 'multi';
  required?: boolean;
  allowOther?: boolean;
  options: QuestionOption[];
}

export interface Interaction {
  id: string;
  kind: 'ask_user_questions' | 'request_confirmation' | 'suggest_tasks' | string;
  status: 'pending' | 'accepted' | 'rejected' | 'cancelled' | 'withdrawn' | 'expired' | 'superseded' | string;
  title: string | null;
  summary: string | null;
  createdBy: Actor;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: Actor | null;
  /** How a resolved card ended, as markdown for the thread ("Answered: Sat
   *  10/24", "Declined", "Withdrawn: reason"). null while pending. */
  resolution: string | null;
  /** Present for ask_user_questions. */
  questions?: Question[];
  /** Raw payload for kinds the page renders generically. */
  payload: unknown;
  result: unknown;
}

export interface TaskDocument {
  key: string;
  title: string | null;
  updatedAt: string | null;
}

/** One issue document with its markdown, for the document flyout. */
export interface DocumentBody {
  /** The ticket it belongs to, e.g. ACME-2872. */
  identifier: string;
  key: string;
  title: string | null;
  body: string;
  updatedAt: string | null;
  /** The document on Paperclip's own page. */
  paperclipUrl: string;
}

/** How agents link an issue document: `/<slug>/issues/<IDENT>#document-<key>`. */
export const DOCUMENT_LINK_RE = /\/issues\/([A-Z][A-Z0-9]*-\d+)#document-([A-Za-z0-9_.-]+)$/;

/** Another agent brought in on a ticket: it has a ticket of its own filed
 *  under this one. `working` and `status` are that ticket's. */
export interface Helper {
  id: string;
  identifier: string;
  agent: Actor;
  status: TaskStatus;
  working: boolean;
  createdAt: string;
  completedAt: string | null;
}

export interface TaskDetail extends Task {
  /** The agents the assignee has brought in, oldest first: those still at
   *  it, and those that finished a short while ago. */
  helpers: Helper[];
  comments: Comment[];
  interactions: Interaction[];
  documents: TaskDocument[];
  /** Files on the ticket itself, not bound to any comment. */
  attachments: Attachment[];
}

export interface AgentInfo {
  id: string;
  name: string;
  role: string | null;
  title: string | null;
  status: string | null;
}

export interface TaskList {
  tasks: Task[];
  agents: Record<string, string>;
  /** Every agent that can take a chat, for the sidebar. Terminated ones are left out. */
  agentList: AgentInfo[];
  fetchedAt: string;
  transport: 'rest' | 'cli' | 'pg+rest' | 'pg+cli';
  publicUrl: string;
  companySlug: string;
}

export interface Answer {
  questionId: string;
  optionIds: string[];
  otherText?: string | null;
}

// ------------------------------------------------------------ messages ----
// Message tickets are filed by a drafting agent, one per open
// needs_you item. Its description carries five prose lines (Channel,
// Attention, Thread, Contact, Link); the current draft is the issue document
// keyed `reply-draft`. The page reads drafts here and sends through the
// send relay; Paperclip never sends.

export type MessageChannel = 'imessage' | 'whatsapp' | 'gmail';

export interface MessageMeta {
  channel: MessageChannel;
  /** The attention item's id, e.g. whatsapp|15551234567@s.whatsapp.net|needs_you. */
  attention: string | null;
  /** The thread_key the relay addresses: iMessage handle / chat ROWID /
   *  comma-joined handles; WhatsApp chat JID; Gmail thread id. */
  thread: string;
  contact: string | null;
  link: string | null;
}

export interface ReplyDraft {
  text: string;
  revision: number;
  updatedAt: string | null;
  /** The drafting agent found nothing to send: its draft is a bracketed note
   *  beginning `[No reply to send`. Nothing
   *  is owed, so the ticket does not wait on you. */
  noReply: boolean;
}

export interface MessageSummary {
  id: string;
  identifier: string;
  title: string;
  status: TaskStatus;
  meta: MessageMeta;
  /** See Task.dedupeKey. */
  dedupeKey: string | null;
  assignee: Actor | null;
  createdAt: string;
  lastActivityAt: string | null;
  draft: ReplyDraft | null;
}

export interface RecentMessage {
  fromMe: boolean;
  sender: string;
  text: string;
  ts: string;
  /** A conversation event (background, photo, member change): `text` says what happened. */
  event?: boolean;
  /** Files on the message, proxied at /api/messages/:id/media/:mediaId. */
  attachments?: Attachment[];
}

export interface MessageDetail extends MessageSummary {
  comments: Comment[];
  /** Live tail of the thread from the relay; null when unavailable. */
  recent: RecentMessage[] | null;
  recentError: string | null;
  /** Whether the send buttons work: false for gmail, with no relay, or with RELAY_READONLY. */
  sendable: boolean;
  sendBlockedReason: string | null;
}

export interface MessageList {
  messages: MessageSummary[];
  fetchedAt: string;
  relay: boolean;
  publicUrl: string;
  companySlug: string;
}

export interface SendResult {
  sent: true;
  /** The channel's id for the sent message. */
  id: string;
  /** Set when the message went out but recording it in Paperclip failed. */
  paperclipError?: string;
}

// ---------------------------------------------------------- activity ----
// Who took part in a ticket and what they did: every agent run Paperclip
// associates with it (runs on the ticket itself, and runs on other tickets
// that commented or acted here), each with its transcript on demand, plus
// the brief of the whole conversation.

export interface AgentRun {
  id: string;
  agent: Actor;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | string;
  /** What woke it: automation, a timer, an assignment, a comment. */
  trigger: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  costUsd: number | null;
  /** Set when the run was working on another ticket and touched this one. */
  via: { id: string; identifier: string | null } | null;
}

/** One step of a run, in order: what the agent said, or a tool it called. */
export type TranscriptStep =
  | { kind: 'say'; text: string }
  | {
      kind: 'tool'; id: string; name: string;
      /** What it asked for (a command, a query), when the log says. */
      input: string | null;
      /** What came back, cut to a readable length. */
      output: string | null;
      status: 'pending' | 'completed' | 'failed';
    };

export interface Transcript {
  runId: string;
  steps: TranscriptStep[];
  /** The run is still going: more steps are coming. */
  live: boolean;
  /** Paperclip returned less than the whole log, or a step was cut. */
  truncated: boolean;
}

/** A briefing agent's summary of one ticket, a markdown document it keeps on
 *  a standing ticket the profile names (`briefsTitle`). */
export interface Brief {
  text: string;
  updatedAt: string | null;
  /** The brief's fixed layout, parsed (`parseBrief`); a section the brief
   *  lacks is absent, and `rest` holds anything outside the five headings. */
  sections: BriefSections;
}

export interface BriefSections {
  bottomLine?: string;
  waitingOnYou?: string;
  waitingOnOthers?: string;
  whatHappened?: string;
  openQuestions?: string;
  rest?: string;
}

/** A board comment says whom it is for on its first line: `@<Agent name>: `,
 *  or `@<Agent>, @<Other agent>: ` for several. The agents' instructions
 *  say a comment addressed to other agents is not for them;
 *  crainframe wakes the addressees itself. */
export const ADDRESS_RE = /^@([^:\n]{1,160}):\s*/;

/** The names in an address (`ADDRESS_RE`'s first group). */
export const addressNames = (group: string): string[] => group.split(/,\s*@?/).map((s) => s.trim()).filter(Boolean);

export interface Activity {
  runs: AgentRun[];
  /** Why runs are missing, when they are (e.g. the CLI transport). */
  runsError: string | null;
  brief: Brief | null;
}

// -------------------------------------------------------- crainframe ----
// What the crainframe page reads: the org chart, the cards that wait on
// a person, every conversation with an agent, the artifacts agents wrote, and
// the live feed of who is acting on whose work.

/** How a card is answered: a message to reply to, a task to answer or tick
 *  off, or a task with a date to put on a calendar. */
export type CardFlow = 'reply' | 'task' | 'calendar';

/** One kind of card, as the instance's profile defines it (or the generic
 *  set when it defines none). The key is free-form. */
export interface KindDef {
  key: string;
  label: string;
  flow: CardFlow;
  icon: 'reply' | 'needs' | 'cal' | 'doc';
  tone: string;
  /** The label values that put a card in this kind and take it out again,
   *  for a kind the reader may set by hand; null for one only seen on tickets. */
  states: { open: string; closed: string } | null;
}
export type CardKind = string;

/** An animated puppet: a sheet cut into parts (profile rigs/). */
export interface RigDef {
  w: number;
  parts: string[];
  glows: number;
}

/** How an agent is drawn. With neither a rig nor an image it gets the
 *  placeholder robot in its colour. */
export interface AgentAppearance {
  color: string;
  image: string | null;
  rig: string | null;
  order: number | null;
  /** How bringing this agent in reads, when the profile says ("researching with"); "checking with" otherwise. */
  verb?: string;
}

export interface AgentNode {
  id: string;
  name: string;
  role: string | null;
  title: string | null;
  status: string | null;
  /** The agent this one reports to; null at the top of the chart. */
  reportsTo: string | null;
  capabilities: string | null;
  look: AgentAppearance;
}

export interface Card {
  id: string;
  identifier: string;
  kind: CardKind;
  /** Every kind the card is, its main one first: a plan raised in a chat is
   *  a calendar entry and a reply owed. Filters find it under each. */
  kinds: CardKind[];
  flow: CardFlow;
  title: string;
  /** One or two lines saying what it is. */
  sub: string;
  agent: Actor | null;
  status: TaskStatus;
  /** Blocked rather than waiting on the board: shown under its own filter. */
  stalled: boolean;
  deadline: string | null;
  createdAt: string;
  lastActivityAt: string | null;
  channel: MessageChannel | null;
  contact: string | null;
  /** The ticket whose thread and draft this card's reply works on, when it
   *  is not the card's own: a reply ticket filed under it, which the card
   *  took in rather than leave beside it as a card of its own. */
  replyId: string | null;
  /** Identifiers of other open tickets about the same thing (same dedupe key). */
  duplicates: string[];
}

/** One ticket seen as a conversation with its assignee. */
export interface Conversation {
  id: string;
  identifier: string;
  title: string;
  status: TaskStatus;
  agentId: string | null;
  preview: string;
  createdAt: string;
  lastActivityAt: string | null;
  /** A message ticket (opens with the thread and the draft). */
  message: boolean;
  working: boolean;
}

export interface Board {
  agents: AgentNode[];
  cards: Card[];
  conversations: Conversation[];
  /** Pinned conversation ids, kept on the crainframe settings ticket. */
  pins: string[];
  fetchedAt: string;
  publicUrl: string;
  companySlug: string;
  companyName: string | null;
  /** The card kinds of this instance, in filter order. */
  kinds: KindDef[];
  /** Calendars the person may choose between on an event proposal; empty = no choice offered by this instance. */
  calendars: string[];
  /** The agent the say-anything bubble talks to. */
  chiefId: string | null;
  /** First name of the person using the app, when known. */
  owner: string | null;
  /** Puppet rigs the profile ships, and the stylesheet that animates them. */
  rigs: { css: string; defs: Record<string, RigDef> } | null;
  /** The relay is wired and may send. */
  canSend: boolean;
  /** CRAINFRAME_READONLY=1: every write is refused. */
  readOnly: boolean;
}

/** An issue document an agent wrote. */
export interface Artifact {
  issueId: string;
  identifier: string;
  issueTitle: string;
  key: string;
  title: string;
  by: Actor | null;
  updatedAt: string | null;
  /** Set when the artifact is a file an agent attached (an image, a PDF, a
   *  sheet) and not a document; its key is then `file:<id>`. */
  file: Attachment | null;
}

export interface LiveParty {
  kind: 'agent' | 'user' | 'system';
  id: string | null;
  name: string;
}

/** One thing that just happened in Paperclip, from its activity log. `to`
 *  is null when an agent was working alone. */
export interface LiveEvent {
  id: string;
  ts: string;
  kind: 'handoff' | 'comment' | 'ask' | 'artifact' | 'work';
  from: LiveParty;
  to: LiveParty | null;
  text: string;
  /** ACME-123, when the event is about a ticket. */
  ticket: string | null;
}

/** What the live stream sends: `init` once, then `events` as they happen. */
export interface LiveInit {
  events: LiveEvent[];
  /** Agent ids with a run queued or running. */
  running: string[];
}
