import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { Context, MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';
import { pino, type Logger } from 'pino';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';

/**
 * Logs and metrics for the crainframe server.
 *
 * Logs: one pino instance writing one JSON object per line to stdout
 * (`ts`, `level`, `logger`, `msg`, `exc` when an error is attached, plus the
 * caller's fields flat). On a TTY the same records render as text.
 *
 * Metrics: a prom-client registry served on its own listener
 * (`METRICS_PORT`), never on the page's port, which the internet reaches.
 *
 * What is logged is chosen for this app: it stores nothing and does nothing
 * on its own, so what an operator needs is (a) whether its upstreams
 * (Paperclip's API, Paperclip's Postgres, the send relay) answer,
 * (b) whether the warmer keeps the list fresh, and (c) a record of every
 * action with an effect outside this process: a board write that wakes an
 * agent, and above all a message sent to a person. Reads the page polls are
 * metrics, not log lines. No line ever carries a comment, a message text, a
 * thread key (a phone number), a contact, or an identity header.
 */

// ------------------------------------------------------------------ logs --

const PINO_LEVEL: Record<string, string> = {
  trace: 'trace', debug: 'debug', info: 'info', warn: 'warn', warning: 'warn', error: 'error', fatal: 'fatal', critical: 'fatal',
};
/** pino's level names as they appear on the wire. */
const WIRE_LEVEL: Record<string, string> = { trace: 'debug', warn: 'warning', fatal: 'critical' };

export const registry = new Registry();

const logMessages = new Counter({
  name: 'log_messages_total', help: 'Log lines written, by level.', labelNames: ['level'], registers: [registry],
});

export type LogFormat = 'json' | 'text';

export interface LoggerOptions {
  /** debug | info | warning | error | critical. Unknown or unset = info. */
  level?: string;
  /** Unset = text on a TTY, JSON otherwise. */
  format?: string;
  /** Where lines go; stdout by default. */
  write?: (line: string) => void;
}

/** One JSON record as a line a person reads in a terminal. */
export function renderText(line: string): string {
  let rec: Record<string, unknown>;
  try {
    rec = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return line;
  }
  const { ts, level, logger, msg, exc, ...rest } = rec;
  const fields = Object.entries(rest).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' ');
  const head = `${String(ts ?? '').slice(11, 23)} ${String(level ?? '').toUpperCase().padEnd(8)} ${logger ? `${String(logger)}: ` : ''}${String(msg ?? '')}`;
  return `${head}${fields ? `  ${fields}` : ''}\n${exc ? `${String(exc)}\n` : ''}`;
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  const format: LogFormat = opts.format === 'json' || opts.format === 'text' ? opts.format : process.stdout.isTTY ? 'text' : 'json';
  // Resolved per line, so a test can stand in for stdout.
  const out = opts.write ?? ((line: string) => void process.stdout.write(line));
  return pino(
    {
      level: PINO_LEVEL[(opts.level ?? '').trim().toLowerCase()] ?? 'info',
      base: undefined,
      messageKey: 'msg',
      timestamp: () => `,"ts":"${new Date().toISOString()}"`,
      formatters: {
        level: (label) => ({ level: WIRE_LEVEL[label] ?? label }),
        // An attached error becomes `exc`, its stack as one string.
        log: (obj) => {
          if (!(obj.err instanceof Error)) return obj;
          const { err, ...rest } = obj;
          return { ...rest, exc: err.stack ?? String(err) };
        },
      },
      hooks: {
        logMethod(args, method, level) {
          const label = pino.levels.labels[level] ?? 'info';
          logMessages.inc({ level: WIRE_LEVEL[label] ?? label });
          method.apply(this, args);
        },
      },
    },
    { write: (line: string) => out(format === 'json' ? line : renderText(line)) }
  );
}

// The one instance. LOG_LEVEL and LOG_FORMAT are read once, at start.
const root = createLogger({ level: process.env.LOG_LEVEL, format: process.env.LOG_FORMAT });

/** A named logger: `logger` is the part of the app speaking. */
export const getLogger = (name: string): Logger => root.child({ logger: name });

const log = getLogger('observability');

/** An error's message, capped: upstream error bodies can be long. */
export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 300);

// --------------------------------------------------------------- metrics --

const counter = <T extends string>(name: string, help: string, labelNames: T[] = []) =>
  new Counter<T>({ name, help, labelNames, registers: [registry] });

const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

const httpRequests = counter('http_requests_total', 'Requests served, by method, route template and status.', ['method', 'route', 'status']);
const httpDuration = new Histogram({
  name: 'http_request_duration_seconds', help: 'Request duration, by method and route template.',
  labelNames: ['method', 'route'], buckets: DURATION_BUCKETS, registers: [registry],
});

export const metrics = {
  /** Calls to Paperclip (API, CLI, Postgres) and the relay. */
  upstreamRequests: counter('crainframe_upstream_requests_total',
    'Calls to an upstream (paperclip_api, paperclip_cli, paperclip_pg, relay), by operation and outcome (ok, client_error, denied, timeout, error).',
    ['upstream', 'op', 'outcome']),
  upstreamDuration: new Histogram({
    name: 'crainframe_upstream_request_duration_seconds', help: 'Duration of calls to an upstream, by operation.',
    labelNames: ['upstream', 'op'], buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60], registers: [registry],
  }),
  upstreamUp: new Gauge({
    name: 'crainframe_upstream_up', help: '1 when the last call to the upstream was answered, 0 when it failed (error, timeout, denied).',
    labelNames: ['upstream'], registers: [registry],
  }),
  /** The background warmer that keeps the list and open threads in memory. */
  warmCycles: counter('crainframe_warm_cycles_total',
    'Warm cycles, by outcome: ok, partial (some threads failed), error (the list failed), skipped (the previous cycle was still running).', ['outcome']),
  warmDuration: new Histogram({
    name: 'crainframe_warm_duration_seconds', help: 'Duration of a warm cycle.', buckets: [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120], registers: [registry],
  }),
  warmTickets: new Gauge({ name: 'crainframe_warm_tickets', help: 'Open threads the last warm cycle kept in memory.', registers: [registry] }),
  warmLastSuccess: new Gauge({
    name: 'crainframe_warm_last_success_timestamp_seconds', help: 'When a warm cycle last refreshed the list (unix seconds); the page is this stale at worst.', registers: [registry],
  }),
  /** The inbox itself, as of the last warm cycle. */
  openTickets: new Gauge({
    name: 'crainframe_open_tickets', help: 'Open tickets shown, by kind (task, message) and Paperclip status; in_review waits on the board.',
    labelNames: ['kind', 'status'], registers: [registry],
  }),
  /** Writes from the page: each one lands in Paperclip and most wake an agent. */
  boardActions: counter('crainframe_board_actions_total',
    'Writes made from the page, by action and outcome (ok, rejected = 4xx, error = 5xx).', ['action', 'outcome']),
  agentWakes: counter('crainframe_agent_wakes_total', 'On-demand wakes of an agent a comment was addressed to, by outcome (ok, error).', ['outcome']),
  /** Sends to a real person through the relay. */
  messageSends: counter('crainframe_message_sends_total',
    'Message sends, by channel, kind (draft, own) and outcome: sent, sent_unrecorded (sent, but Paperclip was not updated), failed, refused.',
    ['channel', 'kind', 'outcome']),
  authRejections: counter('crainframe_auth_rejections_total', 'Requests to /api refused by the email allowlist, by reason (missing_header, not_allowed).', ['reason']),
  degraded: counter('crainframe_degraded_responses_total',
    'Responses served without one of their parts because its read failed, by part (attachments, brief, runs, display, draft, thread_tail).', ['part']),
};

/** node-postgres pool sizes, read at scrape time. */
interface PoolCounts { totalCount: number; idleCount: number; waitingCount: number }
let pgPool: PoolCounts | null = null;
new Gauge({
  name: 'crainframe_pg_pool_connections', help: 'Postgres read pool (max 3): open and idle connections, and queries waiting for one.',
  labelNames: ['state'], registers: [registry],
  collect() {
    if (!pgPool) return;
    this.set({ state: 'total' }, pgPool.totalCount);
    this.set({ state: 'idle' }, pgPool.idleCount);
    this.set({ state: 'waiting' }, pgPool.waitingCount);
  },
});
export const watchPgPool = (pool: PoolCounts): void => { pgPool = pool; };

// ------------------------------------------------------------- upstreams --

type Outcome = 'ok' | 'client_error' | 'denied' | 'timeout' | 'error';

/** What a thrown error says about the upstream. A 4xx (or our own 501) is
 *  an answer, so the upstream is up; 401/403 means our credential or Host is
 *  wrong, which breaks everything and counts as down. */
function outcomeOf(e: unknown): Outcome {
  const status = typeof (e as { status?: unknown })?.status === 'number' ? (e as { status: number }).status : 0;
  if (status === 504 || /timeout|timed out/i.test(errorText(e))) return 'timeout';
  if (status === 401 || status === 403) return 'denied';
  if ((status >= 400 && status < 500) || status === 501) return 'client_error';
  return 'error';
}

const upstreamLog = getLogger('upstream');
const down = new Map<string, { since: number; failures: number }>();

/**
 * Run one call to an upstream: count it, time it, and log only the edges.
 * The first failure after a success is one warning, the first success after
 * failures is one info with how long it was down and how many calls failed.
 * Every failure in between is a counter, not a line: an outage with the
 * page polling would otherwise write hundreds of identical lines a minute.
 */
export async function observeUpstream<T>(upstream: string, op: string, fn: () => Promise<T>): Promise<T> {
  const end = metrics.upstreamDuration.startTimer({ upstream, op });
  let outcome: Outcome = 'ok';
  try {
    return await fn();
  } catch (e) {
    outcome = outcomeOf(e);
    if (outcome !== 'client_error') {
      const state = down.get(upstream);
      if (state) state.failures++;
      else {
        down.set(upstream, { since: Date.now(), failures: 1 });
        upstreamLog.warn({ upstream, op, outcome, status: (e as { status?: number }).status, error: errorText(e) }, 'upstream failing');
      }
      metrics.upstreamUp.set({ upstream }, 0);
    }
    throw e;
  } finally {
    end();
    metrics.upstreamRequests.inc({ upstream, op, outcome });
    if (outcome === 'ok' || outcome === 'client_error') {
      const state = down.get(upstream);
      if (state) {
        down.delete(upstream);
        upstreamLog.info({ upstream, op, failures: state.failures, down_ms: Date.now() - state.since }, 'upstream recovered');
      }
      metrics.upstreamUp.set({ upstream }, 1);
    }
  }
}

/** Every method of a client goes through observeUpstream, named by method. */
export function instrumentUpstream<T extends object>(upstream: string, target: T): T {
  return new Proxy(target, {
    get(t, prop) {
      const v = Reflect.get(t, prop, t) as unknown;
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => observeUpstream(upstream, String(prop), async () => (v as (...a: unknown[]) => unknown).apply(t, args));
    },
  });
}

// -------------------------------------------------------------- degraded --

const degradedLog = getLogger('degraded');
const DEGRADED_EVERY_MS = 60_000;
const lastDegraded = new Map<string, { at: number; suppressed: number }>();

/**
 * A response went out without one of its parts (the file chips, the brief,
 * the run list, the live thread tail) because that read failed. The page
 * shows the gap quietly, so this is the only trace. Counted every time,
 * logged at most once a minute per part: the page polls.
 */
export function degraded(part: string, err: unknown, fields: Record<string, unknown> = {}): void {
  metrics.degraded.inc({ part });
  const now = Date.now();
  const last = lastDegraded.get(part);
  if (last && now - last.at < DEGRADED_EVERY_MS) {
    last.suppressed++;
    return;
  }
  degradedLog.warn({ part, ...fields, error: errorText(err), suppressed: last?.suppressed ?? 0 }, 'served without a part');
  lastDegraded.set(part, { at: now, suppressed: 0 });
}

// ------------------------------------------------------------------ http --

export type ObservedEnv = { Variables: { requestId: string; logFields: Record<string, unknown> } };

/** Add fields to this request's log line (`action`, `ticket`, ...). Never a body. */
export function annotate(c: Context, fields: Record<string, unknown>): void {
  const bag = c.get('logFields') as Record<string, unknown> | undefined;
  if (bag) Object.assign(bag, fields);
}

const SLOW_MS = 1_000;
const accessLog = getLogger('access');

/** The route template the response came from: `/api/tasks/{id}`, never the
 *  raw path. A request no route answered is `unmatched`. */
function routeOf(c: Context, status: number): string {
  const hit = matchedRoutes(c)[c.req.routeIndex];
  if (!hit || (hit.method === 'ALL' && status === 404)) return 'unmatched';
  return hit.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

/**
 * One line per request, `msg: "request"`, and the two HTTP metrics. `skip`
 * paths (the health probe) are neither logged nor counted.
 *
 * Level says what the request was. A write is `info`: it changed Paperclip
 * and usually woke an agent, and the handler names it (`action`). A read is
 * `debug`, because the page polls an open thread every 4 s and the metrics
 * already carry that; a read slower than a second is `info` with
 * `slow: true`. Any 4xx is `warning`, any 5xx `error`. The line holds the
 * path only: no query string, body, cookie or identity header.
 */
export function httpObservability(skip: string[] = []): MiddlewareHandler<ObservedEnv> {
  return async (c, next) => {
    if (skip.includes(c.req.path)) return next();
    const start = performance.now();
    const inbound = c.req.header('x-request-id');
    const requestId = inbound && /^[\w.:-]{1,128}$/.test(inbound) ? inbound : randomUUID();
    const fields: Record<string, unknown> = {};
    c.set('requestId', requestId);
    c.set('logFields', fields);
    await next();
    c.header('X-Request-ID', requestId);

    const seconds = (performance.now() - start) / 1000;
    const status = c.res.status;
    const method = c.req.method;
    const route = routeOf(c, status);
    httpRequests.inc({ method, route, status: String(status) });
    httpDuration.observe({ method, route }, seconds);
    if (typeof fields.action === 'string') {
      metrics.boardActions.inc({ action: fields.action, outcome: status >= 500 ? 'error' : status >= 400 ? 'rejected' : 'ok' });
    }

    const read = method === 'GET' || method === 'HEAD';
    const slow = seconds * 1000 >= SLOW_MS;
    const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : !read || slow ? 'info' : 'debug';
    accessLog[level]({
      method, path: c.req.path, route, status, duration_ms: Math.round(seconds * 1000 * 10) / 10, request_id: requestId,
      ...(read && slow ? { slow: true } : {}), ...fields,
    }, 'request');
  };
}

// ----------------------------------------------------------------- setup --

/** The metrics listener: GET /metrics and nothing else. A port already in
 *  use is a warning, never a crash: the app matters more than its metrics. */
export function startMetricsServer(port: number, host = '0.0.0.0'): http.Server {
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' || (req.url ?? '').split('?')[0] !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    registry.metrics().then(
      (body) => res.writeHead(200, { 'Content-Type': registry.contentType }).end(body),
      (e: unknown) => res.writeHead(500).end(errorText(e))
    );
  });
  server.on('error', (e) => log.warn({ port, error: errorText(e) }, 'metrics listener failed; running without it'));
  server.listen(port, host, () => log.info({ port }, 'metrics listening'));
  return server;
}

let ready = false;

/**
 * Call once, first, from the entrypoint. Registers the process collectors,
 * makes a crash a `critical` JSON line (with the stack) before the process
 * exits, and starts the metrics listener when METRICS_PORT is set. Unset
 * means no listener, so several apps run side by side on a laptop.
 */
export function setupObservability(env: NodeJS.ProcessEnv = process.env): http.Server | null {
  if (ready) return null;
  ready = true;
  collectDefaultMetrics({ register: registry });
  const crash = getLogger('process');
  process.on('uncaughtException', (err) => {
    crash.fatal({ err }, 'uncaught exception');
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    crash.fatal(reason instanceof Error ? { err: reason } : { reason: String(reason) }, 'unhandled rejection');
    process.exit(1);
  });
  const raw = env.METRICS_PORT?.trim();
  if (!raw) return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    log.warn({ value: raw }, 'METRICS_PORT is not a port; running without metrics');
    return null;
  }
  return startMetricsServer(port);
}
