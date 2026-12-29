import type { LiveEvent, LiveInit } from '../shared/types.js';
import { errorText, getLogger } from './observability.js';
import type { RawRecord, Transport } from './paperclip.js';
import { isLiveRun, isRoutineIssue, liveEventOf, type AgentNames, type IssueRef } from './shape.js';

/**
 * The live feed. Paperclip's event socket does not take a board key, so this
 * polls its activity log and its live runs, turns the rows that say
 * something into events (shape.ts), and fans them out to whoever is
 * listening. It polls only while someone is: a closed tab costs Paperclip
 * nothing. Nothing is stored; a restart starts from the log's tail again.
 */

const BUFFER = 40;
/** Rows read per poll, and on the first read (most of the log is plumbing, so history needs a longer look). */
const PAGE = 100;
const FIRST_PAGE = 400;
/** At most this many solo "used a tool" events per agent per poll. */
const WORK_PER_AGENT = 1;

export interface LiveDeps {
  pc: Transport;
  names: () => Promise<AgentNames>;
  /** Tickets the page already lists, for the title and owner of the one an event touched. */
  issues: () => Promise<RawRecord[]>;
  intervalMs: number;
}

type Listener = (msg: { type: 'events'; events: LiveEvent[] } | { type: 'running'; running: string[] }) => void;

export function createLive(d: LiveDeps) {
  const log = getLogger('live');
  const listeners = new Set<Listener>();
  const seen = new Set<string>();
  let buffer: LiveEvent[] = [];
  let running: string[] = [];
  let primed = false;
  let timer: NodeJS.Timeout | null = null;
  let busy = false;
  let failing = false;

  async function poll(): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      const [rows, runs, names, issues] = await Promise.all([d.pc.listActivity(primed ? PAGE : FIRST_PAGE), d.pc.listLiveRuns(), d.names(), d.issues()]);
      const refs = new Map<string, IssueRef>(issues.map((r) => [String(r.id), {
        identifier: String(r.identifier ?? ''), title: String(r.title ?? ''), assigneeAgentId: typeof r.assigneeAgentId === 'string' ? r.assigneeAgentId : null, routine: isRoutineIssue(r),
      }]));
      const fresh: LiveEvent[] = [];
      const work = new Map<string, number>();
      // Oldest first, so events go out in the order they happened.
      for (const row of [...rows].reverse()) {
        const id = String(row.id ?? '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const e = liveEventOf(row, names, refs);
        if (!e) continue;
        if (e.kind === 'work') {
          const n = work.get(e.from.id ?? '') ?? 0;
          if (n >= WORK_PER_AGENT) continue;
          work.set(e.from.id ?? '', n + 1);
        }
        fresh.push(e);
      }
      if (seen.size > 4000) for (const id of [...seen].slice(0, seen.size - 2000)) seen.delete(id);
      buffer = [...buffer, ...fresh].slice(-BUFFER);
      const nowRunning = [...new Set(runs.filter((r) => isLiveRun(String(r.status))).map((r) => String(r.agentId ?? '')).filter(Boolean))].sort();
      const changed = nowRunning.join() !== running.join();
      running = nowRunning;
      // The first read is history: it fills the feed but is not announced as new.
      if (primed && fresh.length) for (const l of listeners) l({ type: 'events', events: fresh });
      if (primed && changed) for (const l of listeners) l({ type: 'running', running });
      primed = true;
      if (failing) log.info({}, 'live feed recovered');
      failing = false;
    } catch (e) {
      if (!failing) log.warn({ error: errorText(e) }, 'live feed failing');
      failing = true;
    } finally {
      busy = false;
    }
  }

  /** What a new listener starts from: the recent events and who is running. */
  async function init(): Promise<LiveInit> {
    if (!primed) await poll();
    return { events: buffer, running };
  }

  function subscribe(l: Listener): () => void {
    listeners.add(l);
    if (!timer) timer = setInterval(() => void poll(), d.intervalMs);
    return () => {
      listeners.delete(l);
      if (!listeners.size && timer) {
        clearInterval(timer);
        timer = null;
        // Whatever happens while nobody watches is history by the next open.
        primed = false;
      }
    };
  }

  return { init, subscribe, poll, listeners: () => listeners.size };
}
