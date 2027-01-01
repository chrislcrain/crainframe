import { useEffect, useRef, useState } from 'preact/hooks';
import type { Artifact, Board, Card, LiveEvent, LiveInit } from '../../shared/types';
import * as api from './api';
import { AgentDialog, ArtifactDialog, CardDialog } from './dialogs';
import { Floor } from './floor';
import { Home } from './home';
import { chiefOf, applyBoardLooks } from './logic';
import { Icon, MentionBox } from './ui';

const FEED = 6;
/** Events remembered for "what did this agent last do". */
const RECENT = 400;
/** How long one event holds the chart before the next takes it. */
const HOLD_MS = 3200;
const ls = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

/**
 * The live feed. The server streams what Paperclip's log says; events are
 * played one at a time so each gets its moment on the chart. `current` is
 * the one on screen (null when Paperclip is quiet), `feed` the last few
 * played, `recent` a longer memory of them (what each agent last did),
 * `running` the agents mid-run.
 */
function useLive() {
  const [feed, setFeed] = useState<LiveEvent[]>([]);
  const [current, setCurrent] = useState<LiveEvent | null>(null);
  const [running, setRunning] = useState<Set<string>>(new Set());
  const [recent, setRecent] = useState<LiveEvent[]>([]);
  const [up, setUp] = useState(false);
  const queue = useRef<LiveEvent[]>([]);
  useEffect(() => {
    const es = new EventSource('/api/live');
    es.addEventListener('open', () => setUp(true));
    es.addEventListener('error', () => setUp(false));
    es.addEventListener('init', (m) => {
      const init = JSON.parse((m as MessageEvent).data) as LiveInit;
      // History fills the list; it is not replayed on the chart.
      setFeed(init.events.slice(-FEED));
      setRecent(init.events.slice(-RECENT));
      setRunning(new Set(init.running));
    });
    es.addEventListener('running', (m) => setRunning(new Set(JSON.parse((m as MessageEvent).data) as string[])));
    es.addEventListener('events', (m) => {
      const events = JSON.parse((m as MessageEvent).data) as LiveEvent[];
      queue.current.push(...events);
      // A burst should not run minutes behind: solo work goes first.
      while (queue.current.length > 8) {
        const i = queue.current.findIndex((e) => !e.to);
        queue.current.splice(i < 0 ? 0 : i, 1);
      }
    });
    // One event on screen at a time, each held for HOLD_MS. An event that
    // arrives while nothing is showing plays at once.
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pump = () => {
      const next = queue.current.shift() ?? null;
      setCurrent(next);
      if (!next) { timer = null; return; }
      setFeed((f) => [...f, next].slice(-FEED));
      setRecent((f) => [...f, next].slice(-RECENT));
      timer = setTimeout(pump, HOLD_MS);
    };
    es.addEventListener('events', () => { if (timer === null) pump(); });
    return () => { es.close(); if (timer !== null) clearTimeout(timer); };
  }, []);
  return { feed, current, running, recent, up };
}

type Open =
  | { type: 'card'; card: Card }
  | { type: 'agent'; id: string; convo: string | null }
  | { type: 'artifact'; artifact: Artifact }
  | null;

/** The say-anything box: a floating bubble that follows every page, and a
 *  panel that sends whatever you type to the lead agent as a new conversation. */
function ChiefBubble({ board, onSent }: { board: Board | null; onSent: (id: string) => void }) {
  const [open, setOpen] = useState(ls.get('cf.cosOpen') === '1');
  const [text, setText] = useState(ls.get('cf.cos') ?? '');
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string; id?: string } | null>(null);
  const chief = board ? chiefOf(board) : null;
  const name = chief?.name ?? 'the lead agent';
  const type = (v: string) => { setText(v); ls.set('cf.cos', v); setNote(null); };
  const toggle = () => { ls.set('cf.cosOpen', open ? '0' : '1'); setOpen(!open); };
  const send = async () => {
    if (!chief || busy || (!text.trim() && !files.length)) return;
    setBusy(true);
    try {
      const out = await api.startChat(chief.id, text, files);
      type('');
      setFiles([]);
      const asked = api.askedLine(out);
      setNote({ ok: true, text: `Delivered${out.identifier ? ` as ${out.identifier}` : ''}. ${asked ?? `Routing to ${name}; open it to watch the reply come in.`}`, id: out.id });
    } catch (e) {
      setNote({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="cos">
      {open && (
        <div class="cos-panel" role="group" aria-label={name}>
          <p style={{ margin: '0 4px 12px', fontSize: 13, color: '#b3b9c6' }}><b style={{ color: '#e8eaf0', fontWeight: 600 }}>{name}</b> · say anything</p>
          <div class="say">
            {/* The clip sits on the far side from Send: a touch that lands beside Send must never open the file picker. */}
            <label class="clip"><input type="file" multiple aria-label="Attach files" onChange={(e) => { const el = e.currentTarget; setFiles([...files, ...Array.from(el.files ?? [])]); el.value = ''; }} /><Icon name="clip" size={20} /></label>
            <MentionBox
              agents={board?.agents ?? []} skip={chief?.id}
              aria-label={`Say anything to ${name}`} rows={3} value={text} placeholder={`Say anything to ${name}. @ tags another agent.`}
              onInput={type}
              onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); } }}
            />
            <button class="arrow" aria-label={`Send to ${name}`} aria-disabled={busy || !chief || board?.readOnly || (!text.trim() && !files.length)} onClick={() => { if (!board?.readOnly) void send(); }}><Icon name="up" size={20} style={{ strokeWidth: 2.4 }} /></button>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', marginTop: 10 }}>
            {files.map((f, i) => <span class="fc" key={`${f.name}${i}`}>{f.name}<button aria-label={`Remove ${f.name}`} onClick={() => setFiles(files.filter((_, j) => j !== i))}>×</button></span>)}
            {busy && <span class="wait" role="status" style={{ margin: 0 }}><span class="dots" aria-hidden="true"><i /><i /><i /></span>Sending to {name}…</span>}
            {note && <span style={{ fontSize: 12, color: note.ok ? '#3fbf7f' : '#ffb4b4' }} role="status">{note.text}{note.id && <> <button class="chip" style={{ minHeight: 28, marginLeft: 6, borderStyle: 'solid' }} onClick={() => onSent(note.id!)}>Open it</button></>}</span>}
            {board?.readOnly && <span class="muted" style={{ fontSize: 12 }}>Read-only run: sending is off.</span>}
          </div>
        </div>
      )}
      <button class="bub" aria-label={`Talk to ${name}`} aria-expanded={open} onClick={toggle}><img src="/mark.png" alt="" style={{ width: 46, height: 36, objectFit: 'contain' }} /></button>
    </div>
  );
}

export function App() {
  const [path, setPath] = useState(location.pathname);
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [artifacts, setArtifacts] = useState<Artifact[] | null>(null);
  const [artifactsError, setArtifactsError] = useState<string | null>(null);
  const [open, setOpen] = useState<Open>(null);
  const [side, setSide] = useState(ls.get('cf.side') === '1');
  const live = useLive();

  const loadBoard = () => api.getBoard().then((b) => { applyBoardLooks(b); setBoard(b); setError(null); }, (e: Error) => setError(e.message));
  const loadArtifacts = () => api.getArtifacts().then((r) => { setArtifacts(r.artifacts); setArtifactsError(null); }, (e: Error) => setArtifactsError(e.message));
  useEffect(() => {
    void loadBoard();
    void loadArtifacts();
    const a = setInterval(() => { if (!document.hidden) void loadBoard(); }, 20_000);
    const b = setInterval(() => { if (!document.hidden) void loadArtifacts(); }, 60_000);
    const pop = () => setPath(location.pathname);
    window.addEventListener('popstate', pop);
    return () => { clearInterval(a); clearInterval(b); window.removeEventListener('popstate', pop); };
  }, []);
  // The board is what an event changed: read it again when something lands.
  useEffect(() => { if (live.current && live.current.kind !== 'work') void loadBoard(); }, [live.current?.id]);

  const go = (to: string) => {
    const [p, hash] = to.split('#');
    if (p !== location.pathname) { history.pushState(null, '', p); setPath(p); }
    if (hash) setTimeout(() => document.getElementById(hash)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
    else window.scrollTo(0, 0);
  };
  const nav = (to: string, label: string, icon: Parameters<typeof Icon>[0]['name'], count?: number) => (
    <a href={to} aria-label={label} aria-current={to === path ? 'page' : undefined} onClick={(e) => { e.preventDefault(); go(to); }}>
      <Icon name={icon} />{side ? <span>{label}</span> : null}
      {count ? (side ? <span class="count">{count}</span> : <span class="dot" aria-hidden="true" />) : null}
    </a>
  );
  const home = path === '/';
  const waiting = board?.cards.filter((c) => !c.stalled).length ?? 0;
  const pin = (id: string, pinned: boolean) => {
    setBoard((b) => (b ? { ...b, pins: pinned ? [id, ...b.pins] : b.pins.filter((x) => x !== id) } : b));
    api.setPin(id, pinned).then((r) => setBoard((b) => (b ? { ...b, pins: r.pins } : b)), (e: Error) => { setError(e.message); void loadBoard(); });
  };
  const agent = open?.type === 'agent' ? board?.agents.find((a) => a.id === open.id) : undefined;

  return (
    <div class={`app${home ? ' home' : ''}`}>
      <div class={`shell${open ? ' dim' : ''}`} aria-hidden={open ? true : undefined}>
        <nav class="rail" aria-label="Crainframe" style={{ width: side ? 208 : 68 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '0 0 14px 2px' }}>
            <img src="/mark.png" alt="Crainframe" style={{ width: 40, height: 31, objectFit: 'contain', flex: 'none' }} />
            {side && <img src="/wordmark.png" alt="" style={{ height: 15 }} />}
          </div>
          {nav('/', 'Home', 'home')}
          {nav('/agents', 'Agents', 'org')}
          {nav('/agents#needs', 'Needs you', 'needs', waiting)}
          {nav('/agents#artifacts', 'Artifacts', 'doc')}
          <button class="grow" style={{ marginTop: 'auto' }} aria-label="Expand or collapse the sidebar" aria-pressed={side} onClick={() => { ls.set('cf.side', side ? '0' : '1'); setSide(!side); }}>
            <Icon name="menu" />{side ? <span>Collapse</span> : null}
          </button>
        </nav>
        {!board && (
          <main>
            {error
              ? <p class="err" role="alert">Could not reach Paperclip: {error}</p>
              : <p class="skel">Reading Paperclip…</p>}
          </main>
        )}
        {board && home && <Home board={board} recent={live.recent} event={live.current} running={live.running} go={go} onAgent={(id) => setOpen({ type: 'agent', id, convo: null })} />}
        {board && !home && (
          <Floor
            board={board} artifacts={artifacts} artifactsError={artifactsError} feed={live.feed} current={live.current} running={live.running}
            onAgent={(id) => setOpen({ type: 'agent', id, convo: null })} onCard={(card) => setOpen({ type: 'card', card })}
            onArtifact={(artifact) => setOpen({ type: 'artifact', artifact })} onArtifactsChanged={() => void loadArtifacts()}
          />
        )}
      </div>
      {board && error && <p class="err" role="alert" style={{ position: 'fixed', left: 90, bottom: 16, zIndex: 45, maxWidth: 420 }}>Paperclip: {error}</p>}
      <ChiefBubble board={board} onSent={(id) => { void loadBoard(); const c = board && chiefOf(board); if (c) setOpen({ type: 'agent', id: c.id, convo: id }); }} />
      {board && open?.type === 'card' && <CardDialog card={board.cards.find((c) => c.id === open.card.id) ?? open.card} board={board} onClose={() => setOpen(null)} onChanged={() => void loadBoard()} />}
      {board && agent && open?.type === 'agent' && (
        <AgentDialog
          key={`${agent.id}:${open.convo ?? ''}`} agent={agent} board={board} initial={open.convo} onClose={() => setOpen(null)} onChanged={loadBoard} onPin={pin}
          onCard={(card) => setOpen({ type: 'card', card })}
        />
      )}
      {open?.type === 'artifact' && <ArtifactDialog artifact={open.artifact} onClose={() => setOpen(null)} onChanged={() => void loadBoard()} />}
    </div>
  );
}
