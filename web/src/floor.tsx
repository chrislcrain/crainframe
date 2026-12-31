import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { AgentNode, Artifact, Board, Card, KindDef, LiveEvent } from '../../shared/types';
import * as api from './api';
import { ago, cardWhen, clock, endsOf, friendlyDates, layoutChart, routePath, fileKind, searchArtifacts } from './logic';
import { Chip, Icon, Robot } from './ui';

const FALLBACK_KIND: KindDef = { key: 'task', label: 'To do', flow: 'task', icon: 'needs', tone: '#f0a93b' };
/** A card's kind, as this instance defines it. */
export const kindOf = (board: Pick<Board, 'kinds'>, c: Card): KindDef => board.kinds.find((k) => k.key === c.kind) ?? FALLBACK_KIND;
/** The reply kind a card also belongs to: one of another kind whose ticket
 *  carries a message thread (a plan raised in a chat is a calendar entry and
 *  a reply owed). null for a plain card. */
export const alsoReply = (board: Pick<Board, 'kinds'>, c: Card): KindDef | null =>
  (c.flow !== 'reply' && c.channel ? board.kinds.find((k) => k.flow === 'reply') ?? null : null);
/** A card's kind as it reads: "Calendar", or "Calendar + Reply". */
export const kindLabel = (board: Pick<Board, 'kinds'>, c: Card): string => {
  const also = alsoReply(board, c);
  return also ? `${kindOf(board, c).label} + ${also.label}` : kindOf(board, c).label;
};

/** What an agent's line under its name says: what it is doing in the event
 *  on screen, that a run is going, or its Paperclip status. */
function statusLine(a: AgentNode, current: LiveEvent | null, running: boolean): string {
  if (current?.from.id === a.id) return current.to ? `to ${current.to.name}` : 'working';
  if (current?.to?.id === a.id) return `from ${current.from.name}`;
  if (running) return 'running';
  return a.status === 'paused' ? 'paused' : a.status === 'error' ? 'error' : 'idle';
}

/** The org chart: every agent as its robot, on Paperclip's reporting lines.
 *  The event on screen lights the way between its two agents and sends a
 *  spark along it, from the one that acted to the one it acted on. */
export function OrgChart({ agents, chiefId, current, running, onOpen }: {
  agents: AgentNode[]; chiefId: string | null; current: LiveEvent | null; running: Set<string>; onOpen: (id: string) => void;
}) {
  const chart = useMemo(() => layoutChart(agents), [agents]);
  // A person has no place on the chart: their end of an event is the lead agent.
  const root = chiefId ?? chart.nodes.find((n) => n.big)?.id ?? null;
  const ends = current ? endsOf(current, root) : { from: null, to: null };
  const route = ends.from && ends.to ? routePath(chart, ends.from, ends.to) : null;
  const byId = new Map(agents.map((a) => [a.id, a]));
  // A wide roster is drawn smaller to fit the pane, down to a size that still
  // reads; past that it scrolls.
  const pane = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(0);
  useEffect(() => {
    const el = pane.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setRoom(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const fit = room ? Math.max(0.62, Math.min(1, room / chart.width)) : 1;
  return (
    <div ref={pane} style={{ overflowX: 'auto', padding: '10px 0' }}>
      <div style={{ width: chart.width * fit, height: chart.height * fit, margin: '0 auto' }}>
      <div class="chart" style={{ width: chart.width, height: chart.height, margin: 0, transform: fit < 1 ? `scale(${fit})` : undefined, transformOrigin: '0 0' }}>
        <svg width={chart.width} height={chart.height} aria-hidden="true">
          <path class="lines" d={chart.lines} />
          {route && <path key={`g${current!.id}`} class="route glow" d={route} pathLength={1} />}
          {route && <path key={current!.id} class="route" d={route} pathLength={1} />}
        </svg>
        {route && <span key={current!.id} class="spark" style={{ offsetPath: `path('${route}')` }} />}
        {chart.nodes.map((n) => {
          const a = byId.get(n.id)!;
          const hot = running.has(a.id) || current?.from.id === a.id || current?.to?.id === a.id;
          return (
            <button
              key={a.id} class={`node${a.look.rig ? ` c-${a.look.rig}` : ''}${hot ? ' hot' : ''}${a.status === 'paused' ? ' paused' : ''}`}
              style={{ '--c': a.look.color, left: n.x - n.w / 2, top: n.y, width: n.w, height: n.h }}
              onClick={() => onOpen(a.id)} aria-label={`${a.name}, ${statusLine(a, current, running.has(a.id))}. Open conversations.`}
            >
              <Robot agent={a} height={n.big ? 100 : 78} />
              <span class="nn" style={n.big ? { fontSize: 14 } : undefined}>{a.name}</span>
              <span class="ns">{statusLine(a, current, running.has(a.id))}</span>
            </button>
          );
        })}
      </div>
      </div>
    </div>
  );
}

/** "Right now": the last few events, newest at the bottom. A new one pushes
 *  the list up, and the oldest fades out through the top. */
export function Feed({ feed }: { feed: LiveEvent[] }) {
  const last = feed[feed.length - 1]?.id ?? '';
  return (
    <div class="feed" aria-live="polite">
      {feed.length === 0 ? <p class="quiet">Quiet. Nothing has moved in Paperclip for a while.</p> : (
        <ol key={last} style={{ listStyle: 'none', margin: 0, padding: 0, animation: 'upA .7s cubic-bezier(.22, 1, .36, 1)' }}>
          {feed.map((e) => (
            <li key={e.id}>
              <span class="t">{clock(e.ts)}</span>
              <span class="l">
                <b>{e.from.name}</b>{' '}
                {e.to && <><span class="arrow-t">→</span> <b>{e.to.name}</b>{' '}</>}
                <span class="what">{e.text}</span>
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** The cards, filtered by kind (the instance's own kinds, in its order) and
 *  by which agent is asking. Both lists come from the data. */
export function Cards({ board, onOpen }: { board: Board; onOpen: (c: Card) => void }) {
  const { cards, kinds } = board;
  const [filter, setFilter] = useState<string>('all');
  const [agent, setAgent] = useState<string>('');
  const asking = useMemo(() => {
    const seen = new Map<string, string>();
    for (const c of cards) if (c.agent?.kind === 'agent' && c.agent.id) seen.set(c.agent.id, c.agent.name);
    return [...seen].sort((a, b) => a[1].localeCompare(b[1]));
  }, [cards]);
  const mine = agent && asking.some(([id]) => id === agent) ? cards.filter((c) => c.agent?.id === agent) : cards;
  const waiting = mine.filter((c) => !c.stalled), stalled = mine.filter((c) => c.stalled);
  // A card of two kinds is found under either.
  const isOf = (c: Card, k: string) => c.kind === k || alsoReply(board, c)?.key === k;
  const count = (k: string) => waiting.filter((c) => isOf(c, k)).length;
  const active = filter === 'all' || filter === 'stalled' || kinds.some((k) => k.key === filter) ? filter : 'all';
  const shown = active === 'all' ? waiting : active === 'stalled' ? stalled : waiting.filter((c) => isOf(c, active));
  const chip = (f: string, label: string, n: number, icon?: KindDef['icon'], tone?: string) => (
    <button class="chip" key={f} aria-pressed={active === f} onClick={() => setFilter(f)}>
      {icon && <Icon name={icon} style={{ color: tone }} />}{label} <span>{n}</span>
    </button>
  );
  return (
    <section id="needs" aria-label="Needs you">
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12, margin: '0 4px 14px' }}>
        <h2 style={{ fontSize: 22, fontWeight: 600, letterSpacing: '-.03em' }}>Needs you</h2>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          {chip('all', 'All', waiting.length)}
          {kinds.map((k) => chip(k.key, k.label, count(k.key), k.icon, k.tone))}
          {stalled.length > 0 && chip('stalled', 'Stalled', stalled.length)}
          {asking.length > 1 && (
            <select class="chip" aria-label="Only cards from one agent" value={agent} onChange={(e) => setAgent((e.target as HTMLSelectElement).value)} style={{ borderStyle: agent ? 'solid' : 'dashed', color: agent ? '#e8eaf0' : undefined }}>
              <option value="">Any agent</option>
              {asking.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          )}
        </div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 260px), 1fr))', gap: 12 }}>
        {shown.map((c) => {
          const k = kindOf(board, c);
          return (
            <button class="card" key={c.id} onClick={() => onOpen(c)}>
              <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 11 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: k.tone, fontWeight: 600, letterSpacing: '.08em', textTransform: 'uppercase' }}>
                  <Icon name={k.icon} />{c.stalled ? 'Stalled' : kindLabel(board, c)}
                </span>
                <span style={{ color: '#929aaa' }}>{cardWhen(c)}</span>
              </span>
              <span style={{ fontSize: 15, fontWeight: 550, lineHeight: 1.35, letterSpacing: '-.01em' }}>{c.title}</span>
              <span style={{ fontSize: 12.5, lineHeight: 1.5, color: '#b3b9c6' }}>{friendlyDates(c.sub)}</span>
              <span style={{ display: 'flex', alignItems: 'center', gap: 7, marginTop: 'auto', paddingTop: 6, fontSize: 11.5, color: '#929aaa' }}>
                <Chip agent={c.agent} />{c.agent?.name ?? 'Unassigned'} · {c.identifier}{c.duplicates.length ? ` · +${c.duplicates.length} filed twice` : ''}
              </span>
            </button>
          );
        })}
      </div>
      {shown.length === 0 && <p class="muted" style={{ margin: '18px 4px' }}>{active === 'stalled' ? 'Nothing is stalled.' : 'Nothing here is waiting on you.'}</p>}
    </section>
  );
}

/** One artifact: open it, or delete it from Paperclip (asked twice, since
 *  the document is gone for good). */
function ArtifactRow({ a, canDelete, onOpen, onDeleted }: { a: Artifact; canDelete: boolean; onOpen: (a: Artifact) => void; onDeleted: () => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const del = () => {
    setBusy(true);
    api.deleteArtifact(a).then(onDeleted, (e: Error) => { setError(e.message); setBusy(false); });
  };
  return (
    <div class="art">
      <button class="row" onClick={() => onOpen(a)} style={{ alignItems: 'flex-start' }}>
        {a.file && a.file.contentType.startsWith('image/') && !/svg/.test(a.file.contentType)
          ? <img class="av" src={a.file.url} alt="" loading="lazy" style={{ width: 32, height: 32, borderRadius: 10, objectFit: 'cover', background: '#ffffff0f' }} />
          : <span class="av" style={{ width: 32, height: 32, borderRadius: 10, background: '#ffffff0f', color: '#b3b9c6' }}><Icon name={a.file ? 'clip' : 'doc'} /></span>}
        <span style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span style={{ fontSize: 13.5, fontWeight: 550, lineHeight: 1.35, overflowWrap: 'anywhere' }}>{a.title}</span>
          <span style={{ fontSize: 11.5, color: '#929aaa' }}>{a.file ? `${fileKind(a.file.contentType, a.file.name)} · ` : ''}{a.by?.name ?? 'Paperclip'} · {a.identifier} · {ago(a.updatedAt)}</span>
        </span>
      </button>
      {canDelete && !asking && <button class="del" aria-label={`Delete ${a.title}`} title="Delete" onClick={() => setAsking(true)}><Icon name="trash" /></button>}
      {asking && (
        <p class="ask" role="alert">
          <span>{error ? `Could not delete: ${error}` : `Delete this ${a.file ? 'file' : 'document'} from Paperclip for good?`}</span>
          <button class="sec danger" disabled={busy} onClick={del}>{busy ? 'Deleting…' : 'Delete'}</button>
          <button class="sec" disabled={busy} onClick={() => { setAsking(false); setError(null); }}>Keep</button>
        </p>
      )}
    </div>
  );
}

/** What the agents wrote, newest first. */
export function Artifacts({ artifacts, error, canDelete, onOpen, onChanged }: { artifacts: Artifact[] | null; error: string | null; canDelete: boolean; onOpen: (a: Artifact) => void; onChanged: () => void }) {
  const [q, setQ] = useState('');
  const shown = artifacts ? searchArtifacts(artifacts, q) : null;
  return (
    <aside id="artifacts" class="pane" aria-label="Artifacts" style={{ flex: '1 1 280px', minWidth: 0, boxSizing: 'border-box' }}>
      <h2 class="ct" style={{ marginBottom: 12 }}>Artifacts</h2>
      {artifacts !== null && artifacts.length > 0 && (
        <label style={{ position: 'relative', display: 'block', marginBottom: 10 }}>
          <span style={{ position: 'absolute', left: 12, top: 13, color: '#929aaa' }}><Icon name="search" /></span>
          <input class="fld" type="search" aria-label="Search artifacts" value={q} onInput={(e) => setQ(e.currentTarget.value)} placeholder="Search artifacts" style={{ paddingLeft: 36 }} />
        </label>
      )}
      {error && <p class="muted">Could not read the artifacts: {error}</p>}
      {!error && artifacts === null && <p class="skel">Reading what the agents wrote…</p>}
      {artifacts?.length === 0 && <p class="muted">No agent has made anything yet. Ask one for an artifact from its conversations.</p>}
      {artifacts !== null && artifacts.length > 0 && shown?.length === 0 && <p class="muted">Nothing matches “{q.trim()}”.</p>}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        {shown?.map((a) => <ArtifactRow key={`${a.issueId}:${a.key}`} a={a} canDelete={canDelete} onOpen={onOpen} onDeleted={onChanged} />)}
      </div>
    </aside>
  );
}

export function Floor({ board, artifacts, artifactsError, feed, current, running, onAgent, onCard, onArtifact, onArtifactsChanged }: {
  board: Board; artifacts: Artifact[] | null; artifactsError: string | null; feed: LiveEvent[]; current: LiveEvent | null; running: Set<string>;
  onAgent: (id: string) => void; onCard: (c: Card) => void; onArtifact: (a: Artifact) => void; onArtifactsChanged: () => void;
}) {
  return (
    <main>
      <header style={{ margin: '0 4px 26px' }}>
        <h1 style={{ margin: 0, lineHeight: 1.18 }}><img src="/wordmark.png" alt="Crainframe" style={{ display: 'block', height: 46, maxWidth: '100%', objectFit: 'contain', objectPosition: 'left' }} /></h1>
      </header>
      {board.readOnly && <p class="banner">Read-only run: you can look at everything, and every write is refused.</p>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 24, alignItems: 'flex-start' }}>
        <div style={{ flex: '999 1 640px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 24 }}>
          <section id="agents" class="pane" aria-label="Agents">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, margin: '0 0 16px' }}>
              <h2 class="ct">Org chart</h2>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 11, color: '#b3b9c6' }}><span class="live" />Live from Paperclip</span>
            </div>
            <OrgChart agents={board.agents} chiefId={board.chiefId} current={current} running={running} onOpen={onAgent} />
            <h3 class="ct" style={{ margin: '14px 0 4px' }}>Right now</h3>
            <Feed feed={feed} />
          </section>
          <Cards board={board} onOpen={onCard} />
        </div>
        <Artifacts artifacts={artifacts} error={artifactsError} canDelete={!board.readOnly} onOpen={onArtifact} onChanged={onArtifactsChanged} />
      </div>
    </main>
  );
}
