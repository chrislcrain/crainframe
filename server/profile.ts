import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AgentAppearance, CardFlow, KindDef, RigDef } from '../shared/types.js';

/**
 * A profile: everything about one Paperclip instance that crainframe cannot
 * read from Paperclip itself. With no profile the app still works against
 * any instance: agents get placeholder robots, cards sort into generic
 * kinds, and nothing instance-specific is assumed.
 *
 * A profile is a directory (CRAINFRAME_PROFILE_DIR):
 *   profile.json      rules and names (all optional; see README)
 *   icons/<agent>.png an agent's picture, matched by file name to the
 *                     agent's url key or slugged name (png, jpg, webp, svg, gif)
 *   rigs/rigs.json    optional animated puppets: parts per rig
 *   rigs/rigs.css     their clip paths and keyframes (+ the sheets beside it)
 */

export interface KindMatch {
  /** A message ticket (the reply contract; only when `messages` is on). */
  message?: boolean;
  /** Ticket status, one or several. */
  status?: string | string[];
  /** Regex on the assigned agent's name. */
  assignee?: string;
  /** Regex on the title. */
  title?: string;
  /** Regex on any of the ticket's label names. */
  label?: string;
  /** Assigned to a person rather than an agent. */
  user?: boolean;
  /** Paperclip's originKind, e.g. "manual". */
  origin?: string;
  /** Regex on the ticket's `Key:` line. */
  key?: string;
}

interface KindRuleFile {
  key: string;
  label?: string;
  flow?: CardFlow;
  icon?: KindDef['icon'];
  tone?: string;
  /** One rule, or several: the kind matches when any one of them does. */
  match?: KindMatch | KindMatch[];
  /** The state words its `action.<key>` label takes when set from the app. */
  states?: { open?: string; closed?: string };
}

interface AgentRuleFile {
  /** A file in icons/, or an absolute URL. */
  icon?: string;
  /** A rig in rigs/rigs.json. */
  rig?: string;
  color?: string;
  /** Left-to-right position among siblings on the chart. */
  order?: number;
  /** How bringing this agent in on a ticket reads, as "<verb> <name>": "researching with". */
  verb?: string;
}

interface ProfileFile {
  owner?: string;
  /** "paperclip": draw agents with Paperclip's own avatars where the profile has no picture. Default: the placeholder robot. */
  avatars?: 'paperclip' | 'placeholder';
  chief?: string;
  messages?: boolean;
  briefsTitle?: string;
  ignoreTitles?: string[];
  /** Regular expressions (multi-line) for text in ticket descriptions that is for agents or code; matches are left out of what a person is shown. */
  hideText?: string[];
  ignoreDocumentKeys?: string[];
  ignoreDocumentPrefixes?: string[];
  agents?: Record<string, AgentRuleFile>;
  kinds?: KindRuleFile[];
  /** Names of the calendars the person may put an event on, their main one first; offered on an event proposal that names a calendar without listing the choices itself. */
  calendars?: string[];
}

/** What a card rule is tested against. */
export interface KindSubject {
  message: boolean;
  status: string;
  assigneeName: string | null;
  assignedToUser: boolean;
  title: string;
  labels: string[];
  origin: string | null;
  key: string | null;
}

export interface KindRule extends KindDef {
  test: (s: KindSubject) => boolean;
}

export interface Profile {
  dir: string | null;
  /** How the person using the app is greeted; null = ask Paperclip. */
  owner: string | null;
  /** The agent the say-anything bubble talks to (key as in `agents`); null = Paperclip's ceo, else the top of the chart. */
  chief: string | null;
  /** The message-ticket contract and the send relay are in use. */
  messages: boolean;
  /** Title of the ticket holding per-ticket briefs (`brief-<identifier>` documents); null = none. */
  briefsTitle: string | null;
  /** Titles of tickets that are housekeeping, on top of Paperclip's own routine marker. */
  ignoreTitles: RegExp[];
  hideText: RegExp[];
  ignoreDocumentKeys: string[];
  ignoreDocumentPrefixes: string[];
  kinds: KindRule[];
  calendars: string[];
  rigs: Record<string, RigDef> | null;
  /** The look of an agent, from its Paperclip record. */
  lookOf: (agent: { id: string; name: string; urlKey: string | null; avatarUrl: string | null }) => AgentAppearance;
  isChief: (agent: { id: string; name: string; urlKey: string | null }) => boolean;
}

export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

const FLOW_DEFAULT: Record<CardFlow, { icon: KindDef['icon']; tone: string }> = {
  reply: { icon: 'reply', tone: '#4fc3f7' },
  task: { icon: 'needs', tone: '#f0a93b' },
  calendar: { icon: 'cal', tone: '#a99cff' },
};
const FLOWS = new Set<CardFlow>(['reply', 'task', 'calendar']);
const ICONS = new Set<KindDef['icon']>(['reply', 'needs', 'cal', 'doc']);
const IMAGE_EXT = /\.(png|jpe?g|webp|svg|gif)$/i;
const COLOR_RE = /^#[0-9a-f]{3,8}$/i;

/** A steady, legible colour for an agent nobody picked one for. */
export function colorFor(id: string): string {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  const hue = (h >>> 0) % 360;
  // HSL(h, 78%, 76%) as hex: pastel enough for a dark ground.
  const s = 0.78, l = 0.76, a = s * Math.min(l, 1 - l);
  const f = (n: number) => { const k = (n + hue / 30) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, '0'); };
  return `#${f(0)}${f(8)}${f(4)}`;
}

/** Colour `i` of `n`, spread evenly round the wheel so no two of a roster match. */
export function spreadColor(i: number, n: number): string {
  const hue = Math.round((200 + (360 * i) / Math.max(n, 1)) % 360);
  const s = 0.78, l = 0.76, a = s * Math.min(l, 1 - l);
  const f = (k0: number) => { const k = (k0 + hue / 30) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, '0'); };
  return `#${f(0)}${f(8)}${f(4)}`;
}

const re = (src: string, what: string): RegExp => {
  try { return new RegExp(src, 'i'); } catch { throw new Error(`profile: ${what} is not a valid regular expression: ${src}`); }
};

function compileMatch(m: KindMatch, kind: string): (s: KindSubject) => boolean {
  const statuses = m.status === undefined ? null : new Set(Array.isArray(m.status) ? m.status : [m.status]);
  const assignee = m.assignee ? re(m.assignee, `kind ${kind} match.assignee`) : null;
  const title = m.title ? re(m.title, `kind ${kind} match.title`) : null;
  const label = m.label ? re(m.label, `kind ${kind} match.label`) : null;
  const key = m.key ? re(m.key, `kind ${kind} match.key`) : null;
  return (s) =>
    (m.message === undefined || s.message === m.message)
    && (!statuses || statuses.has(s.status))
    && (!assignee || (s.assigneeName !== null && assignee.test(s.assigneeName)))
    && (!title || title.test(s.title))
    && (!label || s.labels.some((l) => label.test(l)))
    && (m.user === undefined || s.assignedToUser === m.user)
    && (m.origin === undefined || s.origin === m.origin)
    && (!key || (s.key !== null && key.test(s.key)));
}

const word = (v: unknown, fallback: string) => (typeof v === 'string' && /^[a-z][a-z0-9_-]{0,30}$/.test(v) ? v : fallback);
function compileKind(k: KindRuleFile, messages: boolean): KindRule {
  if (!k || typeof k.key !== 'string' || !/^[a-z][a-z0-9-]*$/.test(k.key)) throw new Error('profile: every kind needs a lowercase `key`');
  if (k.key === 'all' || k.key === 'stalled') throw new Error(`profile: kind key "${k.key}" is reserved`);
  const flow = k.flow ?? 'task';
  if (!FLOWS.has(flow)) throw new Error(`profile: kind ${k.key} has unknown flow "${String(k.flow)}" (reply, task, calendar)`);
  if (flow === 'reply' && !messages) throw new Error(`profile: kind ${k.key} uses the reply flow, which needs "messages": true`);
  const tests = (Array.isArray(k.match) ? k.match : [k.match ?? {}]).map((m) => compileMatch(m, k.key));
  return {
    key: k.key,
    label: k.label ?? k.key[0].toUpperCase() + k.key.slice(1),
    flow,
    icon: k.icon && ICONS.has(k.icon) ? k.icon : FLOW_DEFAULT[flow].icon,
    tone: k.tone && COLOR_RE.test(k.tone) ? k.tone : FLOW_DEFAULT[flow].tone,
    states: { open: word(k.states?.open, 'open'), closed: word(k.states?.closed, 'dismissed') },
    test: (s) => tests.some((t) => t(s)),
  };
}

/** The kinds any Paperclip has: what a person was assigned, what an agent
 *  put up for review, and the rest. */
const GENERIC_KINDS: KindRuleFile[] = [
  { key: 'review', label: 'Review', match: { status: 'in_review' } },
  { key: 'yours', label: 'Yours', tone: '#7fe0ad', match: { user: true } },
  { key: 'task', label: 'To do' },
];

export function buildProfile(file: ProfileFile, dir: string | null): Profile {
  const messages = file.messages === true;
  const rules = file.kinds?.length ? file.kinds : [...(messages ? [{ key: 'reply', label: 'Reply', flow: 'reply' as const, match: { message: true } }] : []), ...GENERIC_KINDS];
  const kinds = rules.map((k) => compileKind(k, messages));
  if (new Set(kinds.map((k) => k.key)).size !== kinds.length) throw new Error('profile: kind keys must be unique');

  // Pictures on disk, by the slug of their file name.
  const icons = new Map<string, string>();
  const iconDir = dir ? join(dir, 'icons') : null;
  if (iconDir && existsSync(iconDir)) {
    for (const f of readdirSync(iconDir)) if (IMAGE_EXT.test(f)) icons.set(slug(f.replace(IMAGE_EXT, '')), `/profile/icons/${encodeURIComponent(f)}`);
  }
  let rigs: Record<string, RigDef> | null = null;
  const rigFile = dir ? join(dir, 'rigs', 'rigs.json') : null;
  if (rigFile && existsSync(rigFile)) rigs = JSON.parse(readFileSync(rigFile, 'utf8')) as Record<string, RigDef>;

  const agentRules = new Map(Object.entries(file.agents ?? {}).map(([k, v]) => [slug(k), v]));
  const keysOf = (a: { id: string; name: string; urlKey: string | null }) => [a.id.toLowerCase(), ...(a.urlKey ? [slug(a.urlKey)] : []), slug(a.name)];
  const iconUrl = (icon: string) => (/^https?:\/\//.test(icon) ? icon : icons.get(slug(icon.replace(IMAGE_EXT, ''))) ?? null);

  return {
    dir,
    owner: file.owner?.trim() || null,
    chief: file.chief ? slug(file.chief) : null,
    messages,
    briefsTitle: file.briefsTitle?.trim() || null,
    ignoreTitles: (file.ignoreTitles ?? []).map((s) => re(s, 'ignoreTitles')),
    hideText: (file.hideText ?? []).map((s) => { const r = re(s, 'hideText'); return new RegExp(r.source, 'gim'); }),
    ignoreDocumentKeys: file.ignoreDocumentKeys ?? [],
    ignoreDocumentPrefixes: file.ignoreDocumentPrefixes ?? [],
    kinds,
    calendars: (file.calendars ?? []).map((c) => String(c).trim()).filter(Boolean),
    rigs,
    lookOf(a) {
      const keys = keysOf(a);
      const rule = keys.map((k) => agentRules.get(k)).find(Boolean);
      const rig = rule?.rig && rigs?.[rule.rig] ? rule.rig : null;
      // A picture named in the profile, else one named after the agent, else
      // (when the profile asks for them) Paperclip's own avatar.
      const image = (rule?.icon ? iconUrl(rule.icon) : null) ?? keys.map((k) => icons.get(k)).find(Boolean) ?? (file.avatars === 'paperclip' ? a.avatarUrl : null) ?? null;
      return {
        color: rule?.color && COLOR_RE.test(rule.color) ? rule.color : colorFor(a.id),
        rig,
        image: rig ? null : image,
        order: typeof rule?.order === 'number' ? rule.order : null,
        ...(typeof rule?.verb === 'string' && rule.verb.trim() ? { verb: rule.verb.trim().slice(0, 40) } : {}),
      };
    },
    isChief(a) {
      return this.chief !== null && keysOf(a).includes(this.chief);
    },
  };
}

export const GENERIC_PROFILE = (): Profile => buildProfile({}, null);

/** The profile in `dir`, or the generic one when no directory is named. */
export function loadProfile(dir: string | null | undefined): Profile {
  if (!dir) return GENERIC_PROFILE();
  const root = resolve(dir);
  if (!existsSync(root)) throw new Error(`CRAINFRAME_PROFILE_DIR does not exist: ${root}`);
  const path = join(root, 'profile.json');
  let file: ProfileFile = {};
  if (existsSync(path)) {
    try { file = JSON.parse(readFileSync(path, 'utf8')) as ProfileFile; } catch (e) { throw new Error(`profile: ${path} is not valid JSON (${(e as Error).message})`); }
  }
  return buildProfile(file, root);
}
