import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  AgentNode, Answer, Artifact, Attachment, Board, Card, Comment, Conversation, DocumentBody, Helper, Interaction, MessageDetail, TaskDetail,
} from '../../shared/types';
import * as api from './api';
import { kindLabel, kindOf } from './floor';
import { acceptWithChanges, ago, cardWhen, CHANNEL, clockLabel, dayLabel, detailRows, type DetailRow, type DetailValue, emailsIn, eventChanges, type EventEdit, eventEditOf, eventSheet, type Guest, guestOf, guestsOf, guestText, linksIn, consultLine, fileKind, friendlySummary, helperLine, icsFor, replyState, sizeLabel, writtenSince } from './logic';
import { Area, Bubble, Chip, CloseX, Dialog, Err, Files, Icon, Markdown, MentionBox, Robot, Smooth } from './ui';

/** Run one write: a busy flag, the error on screen if it fails, and a line
 *  saying where a tagged agent was asked when the write brought one in. */
function useAct() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState<string | null>(null);
  const act = async (fn: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    setAsked(null);
    try {
      const r = await fn();
      if (r && typeof r === 'object') setAsked(api.askedLine(r as api.Asked));
      return true;
    } catch (e) { setError((e as Error).message); return false; } finally { setBusy(false); }
  };
  return { busy, error, asked, act, setError };
}
const AskedNote = ({ text }: { text: string | null }) => (text ? <p class="ok" role="status" style={{ marginTop: 10 }}>{text}</p> : null);

/** Load something when the dialog opens, and again every `everyMs` while it
 *  stays open (a thread is live: the agent may answer while you read). */
function useLoad<T>(load: () => Promise<T>, key: string, everyMs = 0) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const tick = useRef(0);
  const reload = () => {
    const mine = ++tick.current;
    return load().then((d) => { if (mine === tick.current) { setData(d); setError(null); } }, (e: Error) => { if (mine === tick.current) setError(e.message); });
  };
  useEffect(() => {
    setData(null);
    void reload();
    if (!everyMs) return;
    const t = setInterval(() => { if (!document.hidden) void reload(); }, everyMs);
    return () => clearInterval(t);
  }, [key]);
  return { data, error, reload };
}

/** What happens to a message after it is sent, at the foot of the thread:
 *  on its way, being worked on, or not picked up. While it is on its way or
 *  being worked on the thread is read again every two seconds, so the answer
 *  lands soon after it is written. */
function Waiting({ t, agentName, sending, started, reload }: { t: TaskDetail | null; agentName: string; sending?: boolean; started?: boolean; reload: () => unknown }) {
  const st = t ? replyState(t, Date.now(), started) : null;
  const stage = sending ? 'sending' : st?.stage ?? null;
  const fast = stage === 'routing' || stage === 'working' || stage === 'consulting';
  const [, tick] = useState(0);
  useEffect(() => {
    if (!fast) return;
    const i = setInterval(() => { if (!document.hidden) { void reload(); tick((n) => n + 1); } }, 2000);
    return () => clearInterval(i);
  }, [fast, t?.id]);
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => { row.current?.scrollIntoView({ block: 'nearest' }); }, [stage]);
  if (!stage) return null;
  const who = st?.to ?? agentName;
  const helpers = stage === 'sending' ? [] : st?.helpers ?? [];
  const line = stage === 'sending' ? 'Sending…'
    : stage === 'routing' ? `Delivered. Routing to ${who}…`
    : stage === 'consulting' ? `${agentName} is ${consultLine(helpers)}…`
    : stage === 'working' ? `${agentName} is working on a reply…`
    : `Delivered. ${who} has not picked it up yet.`;
  return (
    <div class="waitbox" role="status" ref={row}>
      <p class={`wait ${stage}`}>{stage === 'quiet' ? <span class="wait-off" /> : <span class="dots" aria-hidden="true"><i /><i /><i /></span>}{line}</p>
      {helpers.some((h) => h.status !== 'done') && (
        <ul class="helpers">
          {helpers.filter((h) => h.status !== 'done').map((h) => <li key={h.id} class={h.status === 'done' ? 'done' : h.working ? 'on' : ''}><Chip agent={h.agent} size={20} /><b>{h.agent.name}</b><span>{helperLine(h)} · {h.identifier}</span></li>)}
        </ul>
      )}
    </div>
  );
}

/** The agents brought in that have answered, each to be drawn in the chat
 *  at the moment it did. */
const answered = (t: TaskDetail) => (t.helpers ?? []).filter((h) => h.status === 'done' && h.completedAt);
const Answered = ({ h }: { h: Helper }) => (
  <p class="answered"><Chip agent={h.agent} size={18} /><b>{h.agent.name}</b> answered · {h.identifier} · {ago(h.completedAt!)}</p>
);

const authorSide = (c: Comment) => (c.author.kind === 'user' ? 'me' : c.author.kind === 'system' ? 'sys' : 'them');

function Comments({ comments, empty }: { comments: Comment[]; empty: string }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest' }); }, [comments.length]);
  return (
    <div class="thread">
      {comments.length === 0 && <p class="muted" style={{ margin: 'auto', textAlign: 'center' }}>{empty}</p>}
      {comments.map((c) => (
        <Bubble key={c.id} who={c.author.kind === 'user' ? 'You' : c.author.name} side={authorSide(c)} text={c.body} markdown when={ago(c.createdAt)}>
          {c.attachments.length > 0 && <span class="files" style={{ marginTop: 2 }}>{c.attachments.map((a) => <a class="fc" style={{ paddingRight: 10 }} key={a.id} href={a.url} target="_blank" rel="noreferrer">{a.name}</a>)}</span>}
        </Bubble>
      ))}
      <div ref={end} />
    </div>
  );
}

const Steps = ({ steps, at }: { steps: string[]; at: number }) => (
  <ol class="steps" aria-label="Approval path">{steps.map((s, i) => <li key={s} class={i < at ? 'past' : i === at ? 'now' : ''}>{s}</li>)}</ol>
);

/** Confirm closing the ticket without doing what it asks. */
function DismissStrip({ card, busy, onKeep, onDismiss }: { card: Card; busy: boolean; onKeep: () => void; onDismiss: (reason: string) => void }) {
  const [reason, setReason] = useState('');
  return (
    <div class="strip danger">
      <p>This closes {card.identifier} in Paperclip as done, with a note that you dismissed it here. {card.agent ? `${card.agent.name} stops working on it.` : ''}{card.duplicates.length ? ` ${card.duplicates.join(', ')} ${card.duplicates.length === 1 ? 'is' : 'are'} about the same thing and stay open.` : ''}</p>
      <label class="lab" style={{ marginTop: 10 }}>Reason, optional<input class="fld" value={reason} onInput={(e) => setReason(e.currentTarget.value)} placeholder="Already handled in person" /></label>
      <div class="acts"><button class="sec" onClick={onKeep}>Keep it</button><button class="sec dng" disabled={busy} onClick={() => onDismiss(reason)}>Dismiss and close ticket</button></div>
    </div>
  );
}

/** The live end of a message thread, as the relay reads it now. Opens at
 *  its newest message. */
function ThreadTail({ m, tall }: { m: MessageDetail; tall?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { const el = box.current; if (el) el.scrollTop = el.scrollHeight; }, [m.recent?.length]);
  return (
    <div class={`thread${tall ? ' tall' : ''}`} ref={box}>
      {m.recent?.map((r, i) => (r.event
        ? <Bubble key={i} who={ago(r.ts)} side="sys" text={r.text} />
        : <Bubble key={i} who={r.fromMe ? 'You' : r.sender} side={r.fromMe ? 'me' : 'them'} text={r.text} when={ago(r.ts)}>
            {r.attachments?.map((a) => (a.contentType.startsWith('image/')
              ? <a key={a.id} href={a.url} target="_blank" rel="noreferrer"><img src={a.url} alt={a.name} style={{ maxWidth: 220, maxHeight: 200, borderRadius: 10 }} /></a>
              : <a class="fc" style={{ paddingRight: 10 }} key={a.id} href={a.url} target="_blank" rel="noreferrer">{a.name}</a>))}
          </Bubble>))}
      {!m.recent && <p class="muted">The live thread is not available here{m.recentError ? `: ${m.recentError}` : '.'}{m.meta.link ? <> <a href={m.meta.link} target="_blank" rel="noreferrer">Open it where it lives.</a></> : null}</p>}
    </div>
  );
}

/** What a card that carries a message thread can say there: to whom, whether
 *  a send would go out, what an agent suggests, and the send itself. */
type Tell = {
  who: string; channel: string; sendable: boolean; blocked: string | null;
  /** The reply as it stands in the card's reply box; clear empties it. */
  text: string; clear: () => void;
  send: (text: string) => Promise<void>;
};

type CardProps = { card: Card; board: Board; onClose: () => void; onChanged: () => void };

/** A card, opened. Each kind has its own way to say yes. */
export function CardDialog(p: CardProps) {
  const k = kindOf(p.board, p.card);
  return (
    <Dialog label={p.card.title} onClose={p.onClose} wide pinned>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 10 }}>
        <span class="kicker" style={{ color: k.tone }}>{kindLabel(p.board, p.card)} · {p.card.identifier}</span>
        <CloseX onClose={p.onClose} />
      </div>
      <h2>{p.card.title}</h2>
      <p class="meta">
        {p.card.agent?.name ?? 'Unassigned'} · {cardWhen(p.card)} · <a href={`${p.board.publicUrl}/${p.board.companySlug}/issues/${p.card.identifier}`} target="_blank" rel="noreferrer">Open in Paperclip</a>
      </p>
      <KindPicker {...p} />
      {p.card.flow === 'reply' ? <ReplyBody {...p} /> : <TaskBody {...p} />}
    </Dialog>
  );
}

/** What the card is, to change by hand: one chip per kind of this instance.
 *  Pressing one sets the ticket's label, and the card follows the board. */
function KindPicker({ card, board, onChanged }: CardProps) {
  const { busy, error, act } = useAct();
  const kinds = board.kinds.filter((k) => k.states);
  if (board.readOnly || kinds.length < 2) return null;
  const has = (key: string) => (card.kinds ?? [card.kind]).includes(key);
  return (
    <>
      <div class="kindrow" role="group" aria-label="What this card is">
        {kinds.map((k) => (
          <button key={k.key} class="chip" aria-pressed={has(k.key)} disabled={busy || (has(k.key) && card.kinds.length < 2)} title={has(k.key) ? `No longer ${k.label}` : `Also ${k.label}`}
            onClick={() => act(() => api.setAction(card.id, k.key, !has(k.key))).then((ok) => ok && onChanged())}>
            <Icon name={k.icon} style={{ color: k.tone }} />{k.label}
          </button>
        ))}
      </div>
      <Err error={error} />
    </>
  );
}

function ReplyBody({ card, board, onClose, onChanged }: CardProps) {
  const { data: m, error: loadError, reload } = useLoad<MessageDetail>(() => api.getMessage(card.id), card.id, 8000);
  const [tab, setTab] = useState<'thread' | 'agent'>('thread');
  const [text, setText] = useState('');
  const [note, setNote] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [confirm, setConfirm] = useState<null | 'send' | 'dismiss'>(null);
  const [copied, setCopied] = useState(false);
  const { busy, error, asked, act } = useAct();
  const who = card.contact ?? 'them';
  const channel = CHANNEL[card.channel ?? ''] ?? 'Message';
  const draft = m?.draft && !m.draft.noReply ? m.draft : null;
  const out = text.trim() || draft?.text || '';
  const gmail = card.channel === 'gmail';
  const done = () => { onChanged(); onClose(); };
  const copy = async (t: string) => { await navigator.clipboard.writeText(t).catch(() => {}); setCopied(true); setTimeout(() => setCopied(false), 1600); };
  const send = () => act(async () => {
    const usingDraft = draft !== null && out === draft.text;
    const r = await api.sendMessage(card.id, { kind: usingDraft ? 'draft' : 'own', text: out, draftRevision: usingDraft ? draft.revision : undefined });
    if (r.paperclipError) throw new Error(`Sent, but the ticket did not close: ${r.paperclipError}. Do not send again; dismiss it instead.`);
    done();
  }).then((ok) => { if (!ok) setConfirm(null); });

  return (
    <>
      <Steps steps={[`${card.agent?.name ?? 'The agent'} drafts`, 'You review', gmail ? 'You send from Gmail' : 'Sent from your account', 'Ticket closes']} at={1} />
      <div class="tabs" role="tablist" aria-label="Parts of this card">
        <button class="tab" role="tab" aria-selected={tab === 'thread'} onClick={() => setTab('thread')}>{who} · {channel}</button>
        <button class="tab" role="tab" aria-selected={tab === 'agent'} onClick={() => setTab('agent')}>{card.agent?.name ?? 'Agent'}{m?.comments.length ? ` · ${m.comments.length}` : ''}</button>
      </div>
      {!m && !loadError && <p class="skel">Reading the thread…</p>}
      <Err error={loadError} />
      <Smooth k={tab} end>
      {m && tab === 'thread' && (
        <>
          <ThreadTail m={m} />
          {draft ? (
            <div class="draft">
              <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', fontSize: 11 }}><b style={{ letterSpacing: '.08em', textTransform: 'uppercase', color: 'var(--acc)' }}>Suggested reply</b><span style={{ color: '#929aaa' }}>draft {draft.revision} · {ago(draft.updatedAt)}</span></div>
              <p>{draft.text}</p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                <button class="chip" style={{ borderStyle: 'solid' }} onClick={() => setText(draft.text)}>Use and edit</button>
                <button class="chip" style={{ borderStyle: 'solid' }} onClick={() => void copy(draft.text)}>{copied ? 'Copied' : 'Copy'}</button>
              </div>
            </div>
          ) : <p class="block">{m.draft?.noReply ? m.draft.text : 'No suggested reply yet. The agent writes one on its next pass; you can also write your own below.'}</p>}
          <label class="lab" style={{ marginTop: 14 }}>Your reply
            <Area class="fld" rows={3} value={text} onInput={setText} placeholder={draft ? 'Leave empty to send the suggested reply as written' : `Write to ${who}`} />
          </label>
        </>
      )}
      {m && tab === 'agent' && (
        <>
          <Comments comments={m.comments} empty="Nothing said to the agent about this one yet." />
          <label class="lab">Tell {card.agent?.name ?? 'the agent'} how to change the draft
            <MentionBox agents={board.agents} skip={card.agent?.id} class="fld" rows={3} value={note} onInput={setNote} placeholder="Shorter. Say Sunday works too. @ tags another agent." />
          </label>
          <Files files={files} onChange={setFiles}>
            <button class="sec" style={{ marginLeft: 'auto' }} disabled={busy || (!note.trim() && !files.length)}
              onClick={() => act(async () => { const r = await api.postWithFiles(card.id, note, files); setNote(''); setFiles([]); await reload(); return r; })}>Send to {card.agent?.name ?? 'Agent'}<Icon name="right" /></button>
          </Files>
        </>
      )}
      </Smooth>
      <AskedNote text={asked} />
      <Err error={error} />
      {confirm === 'send' && (
        <div class="strip">
          <p>Send this to {who} on {channel}? It goes out from your account right away and cannot be taken back.</p>
          <p class="block" style={{ marginTop: 10, whiteSpace: 'pre-wrap' }}>{out}</p>
          <div class="acts"><button class="sec" onClick={() => setConfirm(null)}>Not yet</button><button class="btn" disabled={busy} onClick={() => void send()}>{busy ? 'Sending…' : 'Send now'}</button></div>
        </div>
      )}
      {confirm === 'dismiss' && <DismissStrip card={card} busy={busy} onKeep={() => setConfirm(null)} onDismiss={(r) => act(() => api.dismiss(card.id, r)).then((ok) => ok && done())} />}
      {confirm === null && (
        <div class="foot">
          {(gmail || (m && !m.sendable)) && <span class="note">{gmail ? 'Email is draft-only: copy the reply, send it from Gmail, then mark it replied.' : m!.sendBlockedReason}</span>}
          <div class="acts">
            <button class="sec dng" onClick={() => setConfirm('dismiss')}>Dismiss</button>
            <button class="sec" disabled={busy} onClick={() => act(() => api.markDone(card.id, 'Replied outside crainframe.')).then((ok) => ok && done())}>I replied myself</button>
            {gmail
              ? <button class="btn" disabled={!out} onClick={() => { void copy(out); if (m?.meta.link) window.open(m.meta.link, '_blank', 'noopener'); }}>{copied ? 'Copied' : 'Copy and open Gmail'}</button>
              : <button class="btn" disabled={!m?.sendable || !out || busy} onClick={() => setConfirm('send')}>Send<Icon name="right" /></button>}
          </div>
        </div>
      )}
    </>
  );
}

/** The reader's unsent changes to proposals, by proposal, kept in this
 *  browser so they are still there after leaving the tab, the card or the
 *  page. Only the newest few are kept; one is dropped once it is sent or put back. */
const EDITS = 'cf.edits';
const keptEdits = (): Record<string, EventEdit> => { try { return JSON.parse(localStorage.getItem(EDITS) ?? '{}') as Record<string, EventEdit>; } catch { return {}; } };
function useKeptEdit(id: string): [EventEdit | null, (next: EventEdit | null) => void] {
  const [edit, set] = useState<EventEdit | null>(() => { const e = keptEdits()[id]; return e && Array.isArray(e.guests) && typeof e.calendar === 'string' ? e : null; });
  const keep = (next: EventEdit | null) => {
    set(next);
    const all = keptEdits();
    delete all[id];
    if (next) all[id] = next;
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - 30))) delete all[k];
    try { localStorage.setItem(EDITS, JSON.stringify(all)); } catch { /* private mode */ }
  };
  return [edit, keep];
}

/** Every address written on a ticket: in what was said and in what was proposed. */
const addressesOn = (t: TaskDetail): Guest[] => emailsIn([
  t.description, ...t.comments.map((c) => c.body),
  ...t.interactions.map((i) => { const d = (i.payload as { detailsMarkdown?: unknown } | null)?.detailsMarkdown; return typeof d === 'string' ? d : null; }),
]);

/** A pending card an agent put on the ticket: questions to answer, or a
 *  proposal to accept or decline. */
function InteractionCard({ taskId, it, onDone, acceptLabel, tell, known, calendars }: { taskId: string; it: Interaction; onDone: () => void; acceptLabel: string; tell?: Tell | null; /** Addresses written on the ticket, offered as guests. */ known?: Guest[]; /** The instance's calendars, offered when the sheet names one without listing the choices. */ calendars?: string[] }) {
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  /** What to tell the thread on accepting: null until typed in, so a draft
   *  that arrives late still fills the box. */
  const [confirm, setConfirm] = useState(false);
  const { busy, error, asked, act } = useAct();
  /** The reply as it stands in the card's reply box, sent along with a yes. */
  const say = tell?.sendable ? tell.text.trim() : '';
  /** The message first, then the yes: a send that fails accepts nothing. */
  const sendAndAccept = () => act(async () => {
    await tell!.send(say);
    tell!.clear();
    setConfirm(false);
    try { await yes(); } catch (e) { throw new Error(`The message went out, but accepting failed: ${(e as Error).message}. Accept again; it will not send twice.`); }
  }).then((ok) => { if (ok) onDone(); else setConfirm(false); });
  const questions = it.questions ?? [];
  const toggle = (qid: string, oid: string, multi: boolean) =>
    setPicked((s) => ({ ...s, [qid]: multi ? (s[qid]?.includes(oid) ? s[qid].filter((x) => x !== oid) : [...(s[qid] ?? []), oid]) : [oid] }));
  const answers: Answer[] = questions.map((q) => ({ questionId: q.id, optionIds: picked[q.id] ?? [], otherText: other[q.id]?.trim() || null }));
  const complete = questions.every((q, i) => !q.required || answers[i].optionIds.length > 0 || answers[i].otherText);
  const pl = it.payload as { bodyMarkdown?: unknown; detailsMarkdown?: unknown; prompt?: unknown } | null;
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null);
  const details = detailRows(str(pl?.detailsMarkdown));
  if (calendars?.length && details.rows.some((r) => /^calendar$/i.test(r.label)) && !details.rows.some((r) => /^calendars$/i.test(r.label))) details.rows.push({ label: 'Calendars', value: calendars.join(', ') });
  /** An event proposal can be changed before saying yes: the yes then goes
   *  as a comment that lists the changes, which the agent reads as an
   *  acceptance of the changed event. */
  const sheet = questions.length ? null : eventSheet(details.rows);
  const [edit, setEdit] = useKeptEdit(it.id);
  const [changed, setChanged] = useState(false);
  const changes = sheet && edit ? eventChanges(sheet, edit) : null;
  const yes = async () => {
    if (!changes) return api.accept(taskId, it.id);
    await api.postComment(taskId, acceptWithChanges(changes));
    setEdit(null);
    setChanged(true);
  };
  const text = [it.summary, str(pl?.prompt), str(pl?.bodyMarkdown), details.rest || null].filter(Boolean).join('\n\n');
  return (
    <div class="draft" style={{ marginTop: 10 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', fontSize: 11 }}><b style={{ letterSpacing: '.08em', textTransform: 'uppercase', color: 'var(--acc)' }}>{it.title ?? (questions.length ? 'A question for you' : 'Waiting for your go-ahead')}</b><span style={{ color: '#929aaa' }}>{it.createdBy.name} · {ago(it.createdAt)}</span></div>
      {text && <Markdown text={text} class="bub-body-plain" />}
      <Details rows={details.rows} edit={edit} onEdit={sheet ? setEdit : undefined} known={known} />
      {changed && <p class="ok" role="status" style={{ marginTop: 10 }}>Your changes went to {it.createdBy.name}. It adds the event as you edited it, or comes back if something does not fit.</p>}
      {questions.map((q) => (
        <fieldset key={q.id} style={{ border: 0, padding: 0, margin: '10px 0 0' }}>
          <legend style={{ fontSize: 14, fontWeight: 550, padding: 0, marginBottom: 4 }}>{q.prompt}</legend>
          {q.options.map((o) => (
            <label class="opt" key={o.id}>
              <input type={q.selectionMode === 'multi' ? 'checkbox' : 'radio'} name={`${it.id}-${q.id}`} checked={picked[q.id]?.includes(o.id) ?? false} onChange={() => toggle(q.id, o.id, q.selectionMode === 'multi')} />
              <span>{o.label}{o.description ? <small>{o.description}</small> : null}</span>
            </label>
          ))}
          {(q.allowOther || q.options.length === 0) && <input class="fld" aria-label="Another answer" placeholder="Something else" value={other[q.id] ?? ''} onInput={(e) => setOther((s) => ({ ...s, [q.id]: e.currentTarget.value }))} style={{ marginTop: 6 }} />}
        </fieldset>
      ))}
      <AskedNote text={asked} />
      <Err error={error} />
      {questions.length > 0 ? (
        <div class="strip-acts" style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
          <button class="btn" disabled={busy || !complete} onClick={() => act(() => api.respond(taskId, it.id, answers)).then((ok) => ok && onDone())}>Send answers</button>
        </div>
      ) : (
        <>
          {confirm ? (
            <div class="strip">
              <p>Send this to {tell!.who} on {tell!.channel}, then accept? It goes out from your account right away and cannot be taken back.</p>
              <p class="block" style={{ marginTop: 10, whiteSpace: 'pre-wrap' }}>{say}</p>
              <div class="acts"><button class="sec" onClick={() => setConfirm(false)}>Not yet</button><button class="btn" disabled={busy} onClick={() => void sendAndAccept()}>{busy ? 'Sending…' : 'Send and accept'}</button></div>
            </div>
          ) : (
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap', marginTop: 12 }}>
              <button class="sec" disabled={busy} onClick={() => act(() => api.reject(taskId, it.id)).then((ok) => ok && onDone())}>Decline</button>
              {say && <button class="sec" disabled={busy} onClick={() => act(yes).then((ok) => ok && onDone())}>{changes ? 'Accept with my changes' : acceptLabel} only</button>}
              <button class="btn" disabled={busy} onClick={() => (say ? setConfirm(true) : void act(yes).then((ok) => ok && onDone()))}>{say ? (changes ? 'Accept with my changes and send the reply' : 'Accept and send the reply') : changes ? 'Accept with my changes' : acceptLabel}</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

const Aside = ({ v }: { v: DetailValue }) => (
  <>
    {v.unconfirmed && <span class="tocheck">to confirm</span>}
    {v.aside && <small>{v.aside}</small>}
  </>
);
const Rows = ({ rows }: { rows: DetailRow[] }) => (
  <dl class="drows">{rows.map((r) => <div key={r.label}><dt>{r.label}</dt><dd><Markdown text={r.value} class="bub-body-plain" /></dd></div>)}</dl>
);

/** The links in what is typed into a field, each one to press. */
function Links({ text }: { text: string }) {
  const links = linksIn(text);
  if (!links.length) return null;
  return <div class="linkrow">{links.map((l) => <a key={l.url} class="chip" style={{ borderStyle: 'solid' }} href={l.url} target="_blank" rel="noreferrer" title={l.url}><Icon name="right" />Open {l.host}</a>)}</div>;
}

/** A one-line field whose text runs past its edge: a finger dragged along
 *  it slides the text, which touch browsers do not do on their own. */
const drag = new WeakMap<HTMLInputElement, { x: number; left: number }>();
const swipe = {
  onTouchStart: (ev: TouchEvent) => { const el = ev.currentTarget as HTMLInputElement; drag.set(el, { x: ev.touches[0].clientX, left: el.scrollLeft }); },
  onTouchMove: (ev: TouchEvent) => { const el = ev.currentTarget as HTMLInputElement, d = drag.get(el); if (d) el.scrollLeft = d.left - (ev.touches[0].clientX - d.x); },
};

/** Addresses the reader has invited before, kept in this browser only. */
const RECENT = 'cf.guests';
const recent = (): Guest[] => { try { return guestsOf((JSON.parse(localStorage.getItem(RECENT) ?? '[]') as string[]).join(',')); } catch { return []; } };
const remember = (gs: Guest[]) => {
  const all = [...gs, ...recent().filter((r) => !gs.some((g) => g.email.toLowerCase() === r.email.toLowerCase()))].slice(0, 200);
  try { localStorage.setItem(RECENT, JSON.stringify(all.map(guestText))); } catch { /* private mode */ }
};

/** Who is invited, as a row of addresses: Enter, Tab, a comma or a space
 *  after a whole address settles it and leaves the caret for the next one.
 *  Typing offers the addresses already seen on the ticket or invited before.
 *  A settled guest always shows the address itself, never a name in its place:
 *  it is what the invitation goes to, and a phone has no hover to check it. */
function GuestField({ value, onChange, known }: { value: Guest[]; onChange: (next: Guest[]) => void; known: Guest[] }) {
  const [text, setText] = useState('');
  /** The offer the arrow keys are on; -1 until they are used. */
  const [at, setAt] = useState(-1);
  const [bad, setBad] = useState(false);
  const [focus, setFocus] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const has = (email: string, among = value) => among.some((g) => g.email.toLowerCase() === email.toLowerCase());
  const pool = useMemo(() => { const out: Guest[] = []; for (const g of [...known, ...recent()]) if (!has(g.email, out)) out.push(g); return out; }, [known, value.length]);
  const q = text.trim().toLowerCase();
  const offers = q ? pool.filter((g) => !has(g.email) && `${g.name} ${g.email}`.toLowerCase().includes(q)).slice(0, 5) : [];
  const add = (gs: Guest[]) => {
    const fresh = gs.filter((g, i) => !has(g.email) && !has(g.email, gs.slice(0, i)));
    if (fresh.length) { onChange([...value, ...fresh]); remember(fresh); }
    setText(''); setAt(-1); setBad(false);
  };
  /** Settle what is typed: the offer the arrows chose, else the address as
   *  typed, else the first offer. False when it is not an address yet. */
  const settle = (offer = true): boolean => {
    if (!text.trim()) return false;
    const typed = guestsOf(text);
    const g = at >= 0 && offers[at] ? [offers[at]] : typed.length ? typed : offer && offers[0] ? [offers[0]] : [];
    if (!g.length) { setBad(true); return false; }
    add(g);
    return true;
  };
  const key = (ev: KeyboardEvent) => {
    if (ev.isComposing) return;
    if (ev.key === 'Enter' || ev.key === ',' || ev.key === ';') { if (text.trim() || ev.key !== 'Enter') ev.preventDefault(); settle(); }
    else if (ev.key === 'Tab' && !ev.shiftKey && text.trim()) { ev.preventDefault(); settle(); }
    else if (ev.key === ' ' && guestOf(text)) { ev.preventDefault(); settle(false); }
    else if (ev.key === 'Backspace' && !text && value.length) onChange(value.slice(0, -1));
    else if (ev.key === 'ArrowDown' && offers.length) { ev.preventDefault(); setAt((i) => (i + 1) % offers.length); }
    else if (ev.key === 'ArrowUp' && offers.length) { ev.preventDefault(); setAt((i) => (i <= 0 ? offers.length - 1 : i - 1)); }
    else if (ev.key === 'Escape' && text) { ev.stopPropagation(); setText(''); setAt(-1); setBad(false); }
  };
  const paste = (ev: ClipboardEvent) => {
    const got = guestsOf(ev.clipboardData?.getData('text'));
    if (got.length > 1 || (got.length === 1 && !text.trim())) { ev.preventDefault(); add(got); }
  };
  return (
    <div class={`guests${focus ? ' on' : ''}${bad ? ' bad' : ''}`} onClick={() => input.current?.focus()}>
      {value.map((g) => (
        <span class="guest" key={g.email} title={g.email}>
          <span>{g.name || g.email}</span>
          <button type="button" aria-label={`Remove ${g.email}`} onClick={(ev) => { ev.stopPropagation(); onChange(value.filter((x) => x !== g)); }}>×</button>
        </span>
      ))}
      <input
        ref={input} type="email" inputMode="email" autocapitalize="off" autocorrect="off" spellcheck={false} autocomplete="off" enterkeyhint="done"
        aria-label="Add a guest by email" aria-invalid={bad} role="combobox" aria-expanded={offers.length > 0} aria-autocomplete="list"
        placeholder={value.length ? 'Add another' : 'Type an email, then Enter'} value={text}
        onInput={(ev) => { setText(ev.currentTarget.value); setAt(-1); setBad(false); }} onKeyDown={key} onPaste={paste}
        onFocus={() => setFocus(true)} onBlur={() => { setFocus(false); if (text.trim()) settle(false); }}
      />
      {focus && offers.length > 0 && (
        <ul class="guest-offers" role="listbox">
          {offers.map((g, i) => (
            // Before the field loses the caret: a press on an offer must not blur it.
            <li key={g.email} role="option" aria-selected={i === at} class={i === at ? 'on' : ''} onMouseDown={(ev) => { ev.preventDefault(); add([g]); }} onTouchStart={(ev) => { ev.preventDefault(); add([g]); }}>
              {g.name && <b>{g.name}</b>}<span>{g.email}</span>
            </li>
          ))}
        </ul>
      )}
      {bad && <small class="guest-bad" role="alert">That is not an email address yet.</small>}
    </div>
  );
}

/** What a proposal spells out. Rows that name a start read as an event:
 *  the day, the hours, the place (with a map link) and the notes; anything
 *  else is a plain list of labels and values. */
function Details({ rows, edit, onEdit, known = [] }: { rows: DetailRow[]; /** The reader's version of the event, while it is being changed. */ edit?: EventEdit | null; onEdit?: (next: EventEdit | null) => void; /** Addresses to offer as guests. */ known?: Guest[] }) {
  if (!rows.length) return null;
  const e = eventSheet(rows);
  if (!e || !e.start) return <Rows rows={rows} />;
  const { start, end, location } = e;
  const sameDay = !end?.date || end.date === start.date;
  const set = (patch: Partial<EventEdit>) => onEdit?.({ ...(edit ?? eventEditOf(e)), ...patch });
  if (onEdit) {
    // A proposal still open is its own form: the fields are the sheet.
    const v = edit ?? eventEditOf(e);
    const text = (k: 'title' | 'location', label: string, ph: string) => <input class="fld swipe" aria-label={label} value={v[k]} placeholder={ph} onInput={(ev) => set({ [k]: ev.currentTarget.value })} {...swipe} />;
    return (
      <div class="event editing">
        <div class="event-h">{text('title', 'Title', 'Title')}{eventChanges(e, v) && <button class="chip" style={{ borderStyle: 'solid', flex: 'none' }} onClick={() => onEdit(null)}>Put it back</button>}</div>
        <div class="event-g">
          <label class="event-c"><span class="ct"><Icon name="cal" />Date</span><input class="fld" type="date" value={v.date} onInput={(ev) => set({ date: ev.currentTarget.value })} />
            {v.endDate && <><span>to</span><input class="fld" type="date" aria-label="End date" value={v.endDate} min={v.date} onInput={(ev) => set({ endDate: ev.currentTarget.value })} /></>}
          </label>
          <label class="event-c"><span class="ct">Start</span><input class="fld" type="time" value={v.start} onInput={(ev) => set({ start: ev.currentTarget.value })} /><Aside v={start} /></label>
          <label class="event-c"><span class="ct">End</span><input class="fld" type="time" value={v.end} onInput={(ev) => set({ end: ev.currentTarget.value })} />{end && <Aside v={end} />}</label>
        </div>
        {e.zone && <p class="event-z">Times in {e.zone.replace(/_/g, ' ')}</p>}
        <div class="event-c wide"><span class="ct">Location</span>{text('location', 'Location', 'A place, an address or a link')}{location && <Aside v={location} />}
          {linksIn(v.location).length > 0 ? <Links text={v.location} /> : v.location.trim() && <a class="chip" style={{ borderStyle: 'solid', alignSelf: 'flex-start', marginTop: 4 }} href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(v.location.trim())}`} target="_blank" rel="noreferrer">Open in Maps</a>}
        </div>
        <div class="event-c wide"><span class="ct">Notes</span><Area class="fld" rows={3} aria-label="Notes" value={v.notes} onInput={(n) => set({ notes: n })} placeholder="Links, dial-in details, anything you want on the event" /><Links text={v.notes} /></div>
        <div class="event-c wide"><span class="ct">Guests</span><GuestField value={v.guests} onChange={(guests) => set({ guests })} known={known} />
          <span>{v.guests.length ? `Accepting emails an invitation from you to ${v.guests.length === 1 ? 'this guest' : `these ${v.guests.length} guests`}.` : 'Nobody is invited. The event goes on your calendar only.'}</span>
        </div>
        {e.calendars.length > 1 && (
          <label class="event-c wide"><span class="ct">Calendar</span>
            <select class="fld" value={v.calendar} onChange={(ev) => set({ calendar: ev.currentTarget.value })}>{e.calendars.map((c) => <option key={c} value={c}>{c}</option>)}</select>
          </label>
        )}
        {e.calendars.length === 1 && <Rows rows={[{ label: 'Calendar', value: e.calendars[0] }]} />}
        {e.more.length > 0 && <Rows rows={e.more} />}
      </div>
    );
  }
  return (
    <div class="event">
      {e.title && <p class="event-t">{e.title}</p>}
      <div class="event-g">
        <div class="event-c">
          <span class="ct"><Icon name="cal" />Date</span>
          <b>{start.date ? dayLabel(start.date) : start.text}</b>
          {!sameDay && end?.date && <span>to {dayLabel(end.date)}</span>}
        </div>
        <div class="event-c">
          <span class="ct">Start</span>
          <b>{start.time ? clockLabel(start.time) : start.date ? 'All day' : '—'}</b>
          <Aside v={start} />
        </div>
        <div class="event-c">
          <span class="ct">End</span>
          <b>{end?.time ? clockLabel(end.time) : '—'}</b>
          {end && <Aside v={end} />}
        </div>
      </div>
      {e.zone && <p class="event-z">Times in {e.zone.replace(/_/g, ' ')}</p>}
      <div class="event-c wide">
        <span class="ct">Location</span>
        {location ? (
          <>
            <b>{location.text}</b>
            <Aside v={location} />
            <a class="chip" style={{ borderStyle: 'solid', alignSelf: 'flex-start', marginTop: 4 }} href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(location.text)}`} target="_blank" rel="noreferrer">Open in Maps</a>
          </>
        ) : <span>None given</span>}
      </div>
      {e.notes && <div class="event-c wide"><span class="ct">Notes</span><Markdown text={e.notes} class="bub-body-plain" /></div>}
      {e.guests.length > 0 && <div class="event-c wide"><span class="ct">Guests</span><div class="guests still">{e.guests.map((g) => <span class="guest" key={g.email} title={g.name || g.email}><span>{g.email}</span></span>)}</div></div>}
      {e.calendar && <Rows rows={[{ label: 'Calendar', value: e.calendar }]} />}
      {e.more.length > 0 && <Rows rows={e.more} />}
    </div>
  );
}

/** A ticket as one stream, oldest first: what was said, and each card an
 *  agent put on it at the moment it did. A card still waiting is drawn in
 *  place, ready to answer; one already settled is a line saying how it
 *  ended. The stream opens at its newest end. */
function Timeline({ t, agentName, taskId, acceptLabel, onDone, apart, sending, reload, reply, calendars }: { calendars?: string[]; /** A reply drafted for the card's thread: shown where it was written, with the way to it. */ reply?: { text: string; at: string | null; who: string; open: () => void } | null; t: TaskDetail; agentName: string; taskId: string; acceptLabel: string; onDone: () => void; /** Waiting cards are drawn elsewhere. */ apart?: boolean; sending?: boolean; reload: () => unknown }) {
  const box = useRef<HTMLDivElement>(null);
  const items = useMemo(() => [
    ...t.comments.map((c) => ({ at: c.createdAt, c, it: null as Interaction | null, h: null as Helper | null })),
    ...t.interactions.filter((it) => !apart || it.status !== 'pending').map((it) => ({ at: it.createdAt, c: null as Comment | null, it, h: null as Helper | null })),
    ...answered(t).map((h) => ({ at: h.completedAt!, c: null as Comment | null, it: null as Interaction | null, h })),
    // A draft with no date goes last: it is the newest thing known.
    ...(reply ? [{ at: reply.at ?? '9', c: null as Comment | null, it: null as Interaction | null, h: null as Helper | null }] : []),
  ].sort((a, b) => a.at.localeCompare(b.at)), [t, apart, reply?.text, reply?.at]);
  useEffect(() => { const el = box.current; if (el) el.scrollTop = el.scrollHeight; }, [items.length]);
  const known = useMemo(() => addressesOn(t), [t]);
  if (!items.length) return <Waiting t={t} agentName={agentName} sending={sending} reload={reload} />;
  return (
    <div class="thread tall" ref={box} style={{ marginTop: 12 }}>
      {items.map(({ c, it, h }) => (h ? <Answered key={h.id} h={h} /> : !c && !it ? (
        <div class="draft suggested" key="reply">
          <b class="ct">Suggested reply to {reply!.who}</b>
          <p class="block" style={{ whiteSpace: 'pre-wrap' }}>{reply!.text}</p>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}><button class="btn" onClick={reply!.open}>Review and send<Icon name="right" /></button></div>
        </div>
      ) : c ? (
        <Bubble key={c.id} who={c.author.kind === 'user' ? 'You' : c.author.name} side={authorSide(c)} text={c.body} markdown when={ago(c.createdAt)}>
          {c.attachments.length > 0 && <span class="files" style={{ marginTop: 2 }}>{c.attachments.map((a) => <a class="fc" style={{ paddingRight: 10 }} key={a.id} href={a.url} target="_blank" rel="noreferrer">{a.name}</a>)}</span>}
        </Bubble>
      ) : it!.status === 'pending' ? (
        <InteractionCard key={it!.id} taskId={taskId} it={it!} acceptLabel={acceptLabel} onDone={onDone} known={known} calendars={calendars} />
      ) : (
        <Bubble key={it!.id} who={`${it!.createdBy.name || agentName} · ${it!.title ?? 'a card'}`} side="sys" text={it!.resolution ?? it!.status} markdown when={ago(it!.resolvedAt ?? it!.createdAt)} />
      )))}
      <Waiting t={t} agentName={agentName} sending={sending} reload={reload} />
    </div>
  );
}

/** Lines of a proposed action that read as steps: a markdown list, ticked locally. */
const stepsOf = (md: string | undefined) => (md ?? '').split(/\r?\n/).map((l) => /^\s*(?:[-*]|\d+[.)])\s+(?:\[[ x]\]\s*)?(.+)$/.exec(l)?.[1]?.trim()).filter((x): x is string => Boolean(x));

function TaskBody({ card, board, onClose, onChanged }: CardProps) {
  const { data: t, error: loadError, reload } = useLoad<TaskDetail>(() => api.getTask(card.id), card.id, 8000);
  // The ticket is read more often than the board. When what it declares
  // itself to be changes while the card is open, the board is read at once,
  // so the card changes in front of you and not on the next opening.
  const declared = t ? JSON.stringify(t.actions) : null;
  const seen = useRef<string | null>(null);
  useEffect(() => {
    if (declared === null) return;
    if (seen.current !== null && seen.current !== declared) onChanged();
    seen.current = declared;
  }, [declared]);
  const [note, setNote] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [ticked, setTicked] = useState<Record<number, boolean>>({});
  const { busy, error, asked, act } = useAct();
  const [tab, setTab] = useState<'main' | 'reply' | 'agent'>('main');
  const k = kindOf(board, card), agentName = card.agent?.name ?? 'the agent';
  const cal = card.flow === 'calendar';
  // A card that also carries a message thread (a plan raised in a chat):
  // the thread is read live, and a reply can go out from here.
  const chat = card.channel !== null;
  /** The card gained its thread while it was open: the new tab grows in
   *  and calls attention to itself, rather than being there from the start. */
  const without = useRef(!chat);
  if (!chat) without.current = true;
  const grew = chat && without.current;
  // The reply part can be taken away while its tab is open.
  useEffect(() => { if (!chat) setTab((x) => (x === 'reply' ? 'main' : x)); }, [chat]);
  /** The thread is the card's own, or that of a reply ticket the card took in. */
  // The key says whether there is a thread at all: a card that gains one
  // while it is open starts reading it then, not on the next opening.
  const replyTicket = card.replyId ?? card.id;
  const { data: m, reload: reloadChat } = useLoad<MessageDetail | null>(() => (chat ? api.getMessage(replyTicket) : Promise.resolve(null)), `chat:${chat ? replyTicket : 'none'}`, chat ? 8000 : 0);
  const [typed, setReply] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const who = card.contact ?? 'them', channel = CHANNEL[card.channel ?? ''] ?? 'Message';
  const draft = m?.draft && !m.draft.noReply ? m.draft : null;
  /** You wrote in the thread after this came up: nothing more is suggested. */
  const replied = writtenSince(m?.recent, draft?.updatedAt ?? card.createdAt);
  const sendText = async (text: string) => {
    const usingDraft = draft !== null && text === draft.text;
    const r = await api.sendMessage(replyTicket, { kind: usingDraft ? 'draft' : 'own', text, draftRevision: usingDraft ? draft.revision : undefined });
    await Promise.all([reloadChat(), reload()]);
    if (r.paperclipError) throw new Error(`Sent, but the ticket has no record of it: ${r.paperclipError}. Do not send again.`);
  };
  /** The newest thing said in the thread, for the closed panel's one line. */
  const last = m?.recent?.filter((r) => !r.event && r.text).at(-1) ?? null;
  /** The reply box: the suggestion until it is typed over. */
  const reply = typed ?? (replied ? '' : draft?.text ?? '');
  const tell: Tell | null = m ? { who, channel, sendable: m.sendable, blocked: m.sendBlockedReason, text: reply, clear: () => setReply(''), send: sendText } : null;
  const pending = t?.interactions.filter((i) => i.status === 'pending') ?? [];
  const steps = stepsOf(t?.sections.proposedAction);
  const done = () => { onChanged(); onClose(); };
  const s = t?.sections;
  const labelled = s && (s.whatChanged || s.whyItMatters || s.proposedAction);
  /** Nothing said and nothing asked yet: the description is all there is. */
  const quiet = !!t && t.comments.length === 0 && t.interactions.length === 0;
  const say = () => act(async () => { const r = await api.postWithFiles(card.id, note, files); setNote(''); setFiles([]); await reload(); return r; });
  const finish = () => act(async () => {
    if (files.length) await api.postWithFiles(card.id, note, files);
    await api.markDone(card.id, files.length ? '' : note);
  }).then((ok) => ok && done());
  const ics = () => {
    const blob = new Blob([icsFor(card.title, card.deadline!, `${board.publicUrl}/${board.companySlug}/issues/${card.identifier}`)], { type: 'text/calendar' });
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `${card.identifier}.ics` });
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <>
      <Steps
        steps={cal ? ['Proposed', 'You accept', `${card.agent?.name ?? 'The agent'} writes it to your calendar`, 'Ticket closes'] : [`Filed by ${card.agent?.name ?? 'an agent'}`, pending.length ? 'You answer' : 'You do it', 'You tick it off', 'Ticket closes']}
        at={1}
      />
      {!t && !loadError && <p class="skel">Reading the ticket…</p>}
      <Err error={loadError} />
      {t && (
        <>
          <div class="tabs" role="tablist" aria-label="Parts of this card">
            <button class="tab" role="tab" aria-selected={tab === 'main'} onClick={() => setTab('main')}>{k.label}{pending.length ? ` · ${pending.length} waiting` : ''}</button>
            {chat && m ? <button class={`tab${grew ? ' born' : ''}`} role="tab" aria-selected={tab === 'reply'} onClick={() => setTab('reply')}>Reply · {who}</button>
              : !chat && card.kinds?.some((key) => board.kinds.find((x) => x.key === key)?.flow === 'reply') && <span class="tab born" aria-disabled="true" style={{ opacity: 0.55, cursor: 'default' }}>Reply · being drafted…</span>}
            <button class="tab" role="tab" aria-selected={tab === 'agent'} onClick={() => setTab('agent')}>{agentName}{t.comments.length ? ` · ${t.comments.length}` : ''}</button>
          </div>
          <Smooth k={tab} end={tab !== 'main'}>
          {tab === 'main' && (
            <>
          {steps.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 10 }}>
              {steps.map((x, i) => <label class="check" key={i}><input type="checkbox" checked={ticked[i] ?? false} onChange={() => setTicked((v) => ({ ...v, [i]: !v[i] }))} />{x}</label>)}
            </div>
          )}
          <details class="more" open={quiet}>
            <summary>Ticket details</summary>
          {labelled ? (
            <>
              {s.whatChanged && <div class="block"><span class="ct">What changed</span><Markdown text={s.whatChanged} /></div>}
              {s.whyItMatters && <div class="block"><span class="ct">Why it matters</span><Markdown text={s.whyItMatters} /></div>}
              {s.proposedAction && steps.length === 0 && <div class="block"><span class="ct">Proposed action</span><Markdown text={s.proposedAction} /></div>}
              {s.deadline && <div class="block"><span class="ct">Deadline</span><Markdown text={s.deadline} /></div>}
            </>
          ) : (t.summary || t.description).trim() && <div class="block"><Markdown text={friendlySummary(t.summary || t.description)} /></div>}
          </details>
              {pending.map((it) => <InteractionCard key={it.id} taskId={card.id} it={it} acceptLabel={cal ? 'Accept and add to calendar' : 'Accept'} onDone={() => { onChanged(); void reload(); }} tell={tell} known={addressesOn(t)} calendars={board.calendars} />)}
              {pending.length === 0 && <p class="muted" style={{ margin: '12px 0 0', fontSize: 13 }}>Nothing is waiting for an answer here.{t.comments.length ? ` The conversation is under ${agentName}.` : ''}</p>}
              {m && pending.length > 0 && m.sendable && reply.trim() && <p class="muted" style={{ margin: '8px 0 0', fontSize: 12.5 }}>The reply under Reply · {who} goes out with "Accept and send the reply".</p>}
            </>
          )}
          {tab === 'reply' && m && (
            <>
          {m && (
            <section class="sect chatbox">
              <h3 class="sect-h"><Icon name="reply" />Thread<span>{who} · {channel}{replied ? ' · you have written since this came up' : last ? ` · last ${ago(last.ts)}` : ''}</span></h3>
              <ThreadTail m={m} />
            </section>
          )}
          {m && (
            <section class="sect">
              <div class="draft">
                <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', fontSize: 11 }}><b style={{ letterSpacing: '.08em', textTransform: 'uppercase', color: 'var(--acc)' }}>Reply to {who}</b><span style={{ color: '#929aaa' }}>{replied ? 'you have already written here' : draft ? `suggested · draft ${draft.revision} · ${ago(draft.updatedAt)}${typed !== null && typed !== draft.text ? ' · edited' : ''}` : m.draft?.noReply ? m.draft.text : 'no suggestion yet'}</span></div>
                <Area class="fld" rows={2} style={{ marginTop: 8 }} aria-label={`Reply to ${who}`} value={m.sendable ? reply : draft && !replied ? draft.text : ''} readOnly={!m.sendable} onInput={(v) => { setReply(v); setSending(false); }} placeholder={`Message ${who} on ${channel}`} />
                {!m.sendable && <p class="muted" style={{ margin: '6px 0 0', fontSize: 12.5 }}>{m.sendBlockedReason ?? 'Sending is not available here.'}</p>}
                {sending ? (
                  <div class="strip">
                    <p>Send this to {who} on {channel}? It goes out from your account right away and cannot be taken back. The ticket stays open.</p>
                    <p class="block" style={{ marginTop: 10, whiteSpace: 'pre-wrap' }}>{reply.trim()}</p>
                    <div class="acts"><button class="sec" onClick={() => setSending(false)}>Not yet</button><button class="btn" disabled={busy} onClick={() => void act(() => sendText(reply.trim())).then((ok) => { setSending(false); if (ok) setReply(''); })}>{busy ? 'Sending…' : 'Send now'}</button></div>
                  </div>
                ) : (
                  <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 8 }}>
                    {draft && typed !== null && typed !== draft.text && <button class="sec" onClick={() => setReply(null)}>Back to the suggestion</button>}
                    <button class="sec" disabled={!m.sendable || !reply.trim() || busy} onClick={() => setSending(true)}>Send the reply only<Icon name="right" /></button>
                  </div>
                )}
              </div>
            </section>
          )}
            </>
          )}
          {tab === 'agent' && (
            <>
          <Timeline t={t} agentName={card.agent?.name ?? 'the agent'} taskId={card.id} acceptLabel={cal ? 'Accept and add to calendar' : 'Accept'} onDone={() => { onChanged(); void reload(); }} apart sending={busy && tab === 'agent'} reload={reload} reply={m && draft ? { text: draft.text, at: draft.updatedAt, who, open: () => setTab('reply') } : null} />
          <label class="lab" style={{ marginTop: 12 }}>Talk to {card.agent?.name ?? 'the agent'}
            <MentionBox agents={board.agents} skip={card.agent?.id} class="fld" rows={2} value={note} onInput={setNote} placeholder={cal ? 'Make it 8 instead of 7:30. @ tags another agent.' : 'Ask a question or say how it went. @ tags another agent.'} />
          </label>
          <Files files={files} onChange={setFiles} />
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}><button class="sec" disabled={busy || (!note.trim() && !files.length)} onClick={() => void say()}>Send to {agentName}<Icon name="right" /></button></div>
            </>
          )}
          </Smooth>
        </>
      )}
      <AskedNote text={asked} />
      <Err error={error} />
      {confirm
        ? <DismissStrip card={card} busy={busy} onKeep={() => setConfirm(false)} onDismiss={(r) => act(() => api.dismiss(card.id, r)).then((ok) => ok && done())} />
        : (
          <div class="foot">
            <div class="acts">
              <button class="sec dng" onClick={() => setConfirm(true)}>Dismiss</button>
              {cal && card.deadline && <button class="sec" onClick={ics}>Download .ics</button>}
              <button class="btn" disabled={busy || !t} onClick={() => void finish()}>{cal ? 'Mark handled' : 'Tick it off'}</button>
            </div>
          </div>
        )}
    </>
  );
}

// ---------------------------------------------------------------- agent ----

const MODES: { id: api.ChatKind; label: string; ph: string; send: string }[] = [
  { id: 'message', label: 'Message', ph: 'Say something', send: 'Send' },
  { id: 'task', label: 'New task', ph: 'Describe the task. It becomes a new ticket for this agent.', send: 'Create task' },
  { id: 'artifact', label: 'New artifact', ph: 'Describe the document you want. It lands under Artifacts when it is written.', send: 'Ask for it' },
];

/** An agent, opened: its conversations (searchable, pinnable), and inside
 *  one, the thread and a box that can also start a task or ask for an artifact. */
export function AgentDialog({ agent, board, initial, onClose, onChanged, onPin, onCard }: {
  agent: AgentNode; board: Board; initial: string | null; onClose: () => void; onChanged: () => Promise<unknown>;
  onPin: (id: string, pinned: boolean) => void; onCard: (c: Card) => void;
}) {
  const [q, setQ] = useState('');
  /** A conversation id, 'new' for one not started yet, or null for the list. */
  const [open, setOpen] = useState<string | null>(initial);
  const mine = useMemo(() => board.conversations.filter((c) => c.agentId === agent.id), [board, agent.id]);
  const needle = q.trim().toLowerCase();
  const hit = (c: Conversation) => !needle || `${c.title} ${c.preview} ${c.identifier}`.toLowerCase().includes(needle);
  const pinned = mine.filter((c) => board.pins.includes(c.id) && hit(c)), others = mine.filter((c) => !board.pins.includes(c.id) && hit(c));
  const row = (c: Conversation, isPinned: boolean) => (
    <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
      <button class="row" onClick={() => setOpen(c.id)}>
        <span style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span style={{ fontSize: 14, fontWeight: 550 }}>{c.title}</span>
          <span class="pre">{c.identifier} · {c.preview}</span>
        </span>
        {c.working && <span class="tag live-t">working</span>}
        {(c.status === 'done' || c.status === 'cancelled') && <span class="tag">closed</span>}
        {c.status === 'in_review' && <span class="tag" style={{ color: '#f0a93b', borderColor: '#f0a93b55' }}>needs you</span>}
        <span style={{ fontSize: 11.5, color: '#929aaa', flex: 'none' }}>{ago(c.lastActivityAt ?? c.createdAt)}</span>
      </button>
      <button class="x" aria-label={isPinned ? 'Unpin conversation' : 'Pin conversation'} aria-pressed={isPinned} disabled={board.readOnly} onClick={() => onPin(c.id, !isPinned)}
        style={isPinned ? { color: 'var(--acc)', borderColor: 'color-mix(in srgb, var(--acc) 45%, transparent)' } : undefined}>
        <Icon name="pin" style={isPinned ? { fill: 'currentColor' } : undefined} />
      </button>
    </div>
  );
  return (
    <Dialog label={agent.name} onClose={onClose}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: 14 }}>
        <Robot agent={agent} height={64} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <h2 style={{ fontSize: 22, letterSpacing: '-.03em' }}>{agent.name}</h2>
          <p style={{ marginTop: 3, fontSize: 12.5, lineHeight: 1.5, color: '#929aaa' }}>{agent.capabilities ?? agent.title ?? ''}</p>
        </div>
        <CloseX onClose={onClose} />
      </div>
      {open === null ? (
        <>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
            <label style={{ flex: '1 1 220px', position: 'relative', display: 'block' }}>
              <span style={{ position: 'absolute', left: 12, top: 13, color: '#929aaa' }}><Icon name="search" /></span>
              <input class="fld" type="search" aria-label="Search conversations" value={q} onInput={(e) => setQ(e.currentTarget.value)} placeholder="Search conversations" style={{ paddingLeft: 36 }} />
            </label>
            <button class="btn" onClick={() => setOpen('new')}><Icon name="plus" />New conversation</button>
          </div>
          {pinned.length > 0 && <h3 class="ct" style={{ margin: '16px 0 4px' }}>Pinned</h3>}
          {pinned.map((c) => row(c, true))}
          <h3 class="ct" style={{ margin: '16px 0 4px' }}>Conversations</h3>
          {others.map((c) => row(c, false))}
          {pinned.length + others.length === 0 && <p class="muted" style={{ margin: '10px 4px' }}>{needle ? 'No conversation matches that search.' : `Nothing with ${agent.name} in the last week. Start one.`}</p>}
        </>
      ) : (
        <Chat agent={agent} board={board} convo={mine.find((c) => c.id === open) ?? null} onBack={() => setOpen(null)} onOpen={setOpen} onChanged={onChanged} onCard={onCard} />
      )}
    </Dialog>
  );
}

function Chat({ agent, board, convo, onBack, onOpen, onChanged, onCard }: {
  agent: AgentNode; board: Board; convo: Conversation | null; onBack: () => void; onOpen: (id: string) => void;
  onChanged: () => Promise<unknown>; onCard: (c: Card) => void;
}) {
  const { data: t, error: loadError, reload } = useLoad<TaskDetail | null>(() => (convo ? api.getTask(convo.id) : Promise.resolve(null)), convo?.id ?? 'new', convo ? 5000 : 0);
  const [mode, setMode] = useState<api.ChatKind>('message');
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [made, setMade] = useState<string | null>(null);
  /** The conversation this dialog just started: its first message is yours. */
  const [started, setStarted] = useState<string | null>(null);
  const { busy, error, asked, act } = useAct();
  const m = MODES.find((x) => x.id === mode)!;
  const card = convo ? board.cards.find((c) => c.id === convo.id) : undefined;
  const pending = t?.interactions.some((i) => i.status === 'pending');
  const send = () => act(async () => {
    setMade(null);
    let woke: api.Asked = {};
    if (convo && mode === 'message') {
      // The agent is the assignee, so the comment wakes it.
      woke = await api.postWithFiles(convo.id, text, files);
      await reload();
    } else {
      const out = woke = await api.startChat(agent.id, text, files, mode);
      await onChanged();
      if (convo) setMade(`${mode === 'artifact' ? 'Asked' : 'Created'} as ${out.identifier ?? 'a new ticket'}. It is the newest conversation with ${agent.name}.`);
      else { setStarted(out.id); onOpen(out.id); }
    }
    setText('');
    setFiles([]);
    return woke;
  });
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <button class="sec" onClick={onBack} style={{ padding: '0 12px 0 8px' }}><Icon name="back" />Conversations</button>
        <h3 style={{ fontSize: 15, fontWeight: 550, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{convo ? convo.title : `New conversation with ${agent.name}`}</h3>
      </div>
      <Err error={loadError} />
      <div style={{ minHeight: 120 }}>
        {convo && !t && !loadError && <p class="skel">Reading the conversation…</p>}
        {t && (
          <div class="thread" style={{ maxHeight: 'min(340px, 40vh)' }}>
            {(t.summary || t.description).trim() && <Bubble who={`${t.identifier} · how it started`} side="sys" text={friendlySummary(t.summary || t.description)} markdown />}
            {[...t.comments.map((c) => ({ at: c.createdAt, c, h: null as Helper | null })), ...answered(t).map((h) => ({ at: h.completedAt!, c: null as Comment | null, h }))].sort((a, b) => a.at.localeCompare(b.at)).map(({ c, h }) => (h
              ? <Answered key={h.id} h={h} />
              : <Bubble key={c!.id} who={c!.author.kind === 'user' ? 'You' : c!.author.name} side={authorSide(c!)} text={c!.body} markdown when={ago(c!.createdAt)} />))}
            <Waiting t={t} agentName={agent.name} sending={busy} started={started === t.id} reload={reload} />
          </div>
        )}
        {!t && busy && <Waiting t={null} agentName={agent.name} sending reload={reload} />}
        {!convo && <p class="muted" style={{ padding: '40px 0', textAlign: 'center' }}>Start it off. A message, a task or an artifact.</p>}
      </div>
      {card && (pending || card.flow === 'reply') && (
        <p class="strip" style={{ marginTop: 0, marginBottom: 12, display: 'flex', gap: 12, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <span>{card.flow === 'reply' ? 'There is a reply to review on this one.' : 'A card on this conversation is waiting on you.'}</span>
          <button class="sec" onClick={() => onCard(card)}>Open the card</button>
        </p>
      )}
      <div role="group" aria-label="What to send" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
        {MODES.map((x) => <button key={x.id} class="chip" aria-pressed={mode === x.id} onClick={() => setMode(x.id)}>{x.label}</button>)}
      </div>
      <MentionBox agents={board.agents} skip={agent.id} class="fld" rows={3} aria-label={m.ph} value={text} onInput={setText} placeholder={`${m.ph}${mode === 'message' ? '. @ tags another agent.' : ''}`} />
      <Files files={files} onChange={setFiles}>
        <button class="btn" style={{ marginLeft: 'auto' }} disabled={busy || board.readOnly || (!text.trim() && !files.length)} onClick={() => void send()}>{busy ? 'Sending…' : m.send}<Icon name="right" /></button>
      </Files>
      {made && <p class="ok" style={{ marginTop: 10 }}>{made}</p>}
      <AskedNote text={asked} />
      <Err error={error} />
    </>
  );
}

// -------------------------------------------------------------- artifact ----

/** A document an agent wrote, with a box to say what should change. */
/** A file an agent made, shown as what it is: a picture, a PDF, text or
 *  markdown read in place; anything else (and HTML, which is never run from
 *  here) is offered as a download. */
function FileView({ file }: { file: Attachment }) {
  const t = file.contentType.split(';')[0].trim().toLowerCase();
  const image = /^image\/(png|jpeg|gif|webp)$/.test(t), pdf = t === 'application/pdf';
  const markdown = /markdown/.test(t) || /\.md$/i.test(file.name);
  const texty = !file.isHtml && (markdown || t.startsWith('text/') || /json|csv/.test(t)) && file.byteSize <= 400_000;
  const { data: text, error } = useLoad<string | null>(() => (texty ? fetch(file.url).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`${r.status}`)))) : Promise.resolve(null)), `file:${file.id}`);
  if (image) return <a href={file.url} target="_blank" rel="noreferrer"><img class="fileimg" src={file.url} alt={file.name} /></a>;
  if (pdf) return <iframe class="filepdf" src={file.url} title={file.name} />;
  if (texty) {
    if (error) return <Err error={error} />;
    if (text === null) return <p class="skel">Opening the file…</p>;
    return markdown ? <div class="block doc"><Markdown text={text} /></div> : <pre class="block filetext">{text}</pre>;
  }
  return <p class="block">{fileKind(file.contentType, file.name)} files are not shown here. Download it to open it{file.isHtml ? '; a web page is never run from this app' : ''}.</p>;
}

export function ArtifactDialog({ artifact, onClose, onChanged }: { artifact: Artifact; onClose: () => void; onChanged: () => void }) {
  const file = artifact.file;
  const { data: doc, error: loadError } = useLoad<DocumentBody | null>(() => (file ? Promise.resolve(null) : api.getDocument(artifact.issueId, artifact.key)), `${artifact.issueId}:${artifact.key}`);
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [sent, setSent] = useState(false);
  const { busy, error, asked, act } = useAct();
  const by = artifact.by?.name ?? 'the agent';
  const send = () => act(async () => {
    const body = `Revision request for the ${file ? `file \`${file.name}\`` : `\`${artifact.key}\` document (“${artifact.title}”)`}:\n\n${text.trim()}`;
    const r = await api.postWithFiles(artifact.issueId, body, files, artifact.by?.kind === 'agent' && artifact.by.id ? [artifact.by.id] : undefined);
    setText('');
    setFiles([]);
    setSent(true);
    onChanged();
    return r;
  });
  return (
    <Dialog label={artifact.title} onClose={onClose}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 10 }}>
        <span class="kicker" style={{ color: 'var(--acc)' }}>{file ? `${fileKind(file.contentType, file.name)} · ${sizeLabel(file.byteSize)}` : 'Artifact'} · {artifact.identifier}</span>
        <CloseX onClose={onClose} />
      </div>
      <h2>{artifact.title}</h2>
      <p class="meta" style={{ marginBottom: 16, display: 'flex', gap: 7, alignItems: 'center' }}><Chip agent={artifact.by} />By {by} · {ago(artifact.updatedAt)} · on “{artifact.issueTitle}”</p>
      {file && <FileView file={file} />}
      {!file && !doc && !loadError && <p class="skel">Opening the document…</p>}
      <Err error={loadError} />
      {doc && <div class="block doc"><Markdown text={doc.body} /></div>}
      <label class="lab" style={{ marginTop: 16 }}>Ask {by} for a revision
        <Area class="fld" rows={3} value={text} onInput={(v) => { setText(v); setSent(false); }} placeholder="Say what should change" />
      </label>
      <Files files={files} onChange={setFiles}>
        <button class="sec" style={{ marginLeft: 'auto' }} disabled={busy || !text.trim()} onClick={() => void send()}>{busy ? 'Sending…' : 'Send revision'}<Icon name="right" /></button>
      </Files>
      {sent && <p class="ok" style={{ marginTop: 10 }}>Sent to {by} on {artifact.identifier}. The thread is under their conversations.</p>}
      <AskedNote text={asked} />
      <Err error={error} />
      <div class="foot" style={{ justifyContent: 'flex-end' }}>
        {doc && <a class="btn" href={doc.paperclipUrl} target="_blank" rel="noreferrer">Open in Paperclip<Icon name="out" /></a>}
        {file && <a class="btn" href={file.url} download={file.name}>Download<Icon name="out" /></a>}
      </div>
    </Dialog>
  );
}
