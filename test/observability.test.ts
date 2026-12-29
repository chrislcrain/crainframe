import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The one logger reads its level and format when the module loads.
vi.hoisted(() => {
  process.env.LOG_LEVEL = 'debug';
  process.env.LOG_FORMAT = 'json';
});

import { loadConfig } from '../server/config.js';
import { buildApp } from '../server/index.js';
import { createLogger, degraded, observeUpstream, registry, renderText, startMetricsServer } from '../server/observability.js';

type Line = Record<string, unknown>;

/** A logger writing into an array, parsed. */
function capture(opts: { level?: string; format?: string } = {}) {
  const raw: string[] = [];
  const logger = createLogger({ format: 'json', ...opts, write: (l) => raw.push(l) });
  return { logger, raw, lines: () => raw.map((l) => JSON.parse(l) as Line) };
}

describe('log line shape', () => {
  it('is one JSON object per line: ts, level, logger, msg, and the caller fields flat', () => {
    const { logger, raw, lines } = capture();
    logger.child({ logger: 'warmer' }).info({ tickets: 3, outcome: 'ok' }, 'warm cycle');
    expect(raw[0].endsWith('\n')).toBe(true);
    const [line] = lines();
    expect(Object.keys(line)).toEqual(['level', 'ts', 'logger', 'tickets', 'outcome', 'msg']);
    expect(line).toMatchObject({ level: 'info', logger: 'warmer', msg: 'warm cycle', tickets: 3, outcome: 'ok' });
    expect(line.ts).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  });
  it('names levels debug, info, warning, error, critical', () => {
    const { logger, lines } = capture({ level: 'debug' });
    logger.trace('t'); logger.debug('d'); logger.info('i'); logger.warn('w'); logger.error('e'); logger.fatal('f');
    expect(lines().map((l) => l.level)).toEqual(['debug', 'info', 'warning', 'error', 'critical']);
  });
  it('carries an attached error as exc, the stack as a string', () => {
    const { logger, lines } = capture();
    logger.error({ err: new Error('boom'), ticket: 'ACME-1' }, 'unhandled error');
    const [line] = lines();
    expect(line.exc).toMatch(/^Error: boom\n\s+at /);
    expect(line).toMatchObject({ msg: 'unhandled error', ticket: 'ACME-1' });
    expect(line).not.toHaveProperty('err');
    logger.info('no error');
    expect(lines()[1]).not.toHaveProperty('exc');
  });
  it('honours LOG_LEVEL by its wire names, defaulting to info', () => {
    const quiet = capture({ level: 'warning' });
    quiet.logger.info('i'); quiet.logger.warn('w');
    expect(quiet.lines().map((l) => l.msg)).toEqual(['w']);
    const dflt = capture({ level: 'nonsense' });
    dflt.logger.debug('d'); dflt.logger.info('i');
    expect(dflt.lines().map((l) => l.msg)).toEqual(['i']);
  });
  it('renders the same record as text for a terminal', () => {
    const { logger, raw } = capture({ format: 'text' });
    logger.child({ logger: 'warmer' }).warn({ failed: 2 }, 'warm cycle failed');
    expect(raw[0]).toMatch(/^\d\d:\d\d:\d\d\.\d{3} WARNING  warmer: warm cycle failed {2}failed=2\n$/);
    expect(renderText('not json\n')).toBe('not json\n');
  });
});

// ---------------------------------------------------------------- the app --

/** What the app wrote to stdout, parsed. */
function stdout() {
  const raw: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    raw.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  return { lines: () => raw.join('').split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as Line), restore: () => spy.mockRestore() };
}

// REST transport against a port nothing listens on: every Paperclip call
// fails fast and locally, which is the case worth logging.
const cfg = loadConfig({
  PAPERCLIP_API_URL: 'http://127.0.0.1:1',
  PAPERCLIP_COMPANY_ID: 'c',
  PAPERCLIP_API_KEY: 'board-key',
  ALLOWED_EMAILS: 'sam@example.com',
  WARM_INTERVAL_MS: '0',
});
const me = { 'x-forwarded-email': 'sam@example.com' };

describe('request line', () => {
  const app = buildApp(cfg);
  let out: ReturnType<typeof stdout>;
  beforeEach(() => { out = stdout(); });
  afterEach(() => out.restore());
  const requests = () => out.lines().filter((l) => l.msg === 'request');

  it('is one line per request, with the route template and an echoed request id', async () => {
    const res = await app.request('/api/tasks/ACME-7/dismiss?x=secret', { method: 'POST', headers: { ...me, 'x-request-id': 'req-1', cookie: 'session=abc' } });
    expect(res.status).toBe(502);
    expect(res.headers.get('x-request-id')).toBe('req-1');
    const lines = requests();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 'error', logger: 'access', msg: 'request', method: 'POST', path: '/api/tasks/ACME-7/dismiss',
      route: '/api/tasks/{id}/dismiss', status: 502, request_id: 'req-1', action: 'dismiss', ticket: 'ACME-7',
    });
    expect(typeof lines[0].duration_ms).toBe('number');
    expect(String(lines[0].error)).toMatch(/PATCH \/api\/issues\/ACME-7/);
    // Nothing of the query, the cookie, the board key or who asked.
    expect(JSON.stringify(out.lines())).not.toMatch(/secret|session=abc|board-key|chris@example\.com/);
  });
  it('generates a request id when none (or a hostile one) comes in', async () => {
    const res = await app.request('/api/tasks/x/dismiss', { method: 'POST', headers: { 'x-request-id': 'a b {"level":"info"}' } });
    expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(requests()[0].request_id).toBe(res.headers.get('x-request-id'));
  });
  it('says why the allowlist refused, never who', async () => {
    await app.request('/api/tasks');
    await app.request('/api/tasks', { headers: { 'x-forwarded-email': 'someone@else.com' } });
    expect(requests().map((l) => [l.level, l.status, l.route, l.auth])).toEqual([
      ['warning', 403, '/api/*', 'missing_header'],
      ['warning', 403, '/api/*', 'not_allowed'],
    ]);
    expect(JSON.stringify(out.lines())).not.toContain('someone@else.com');
  });
  it('does not log the health probe', async () => {
    const res = await app.request('/api/health');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-request-id')).toBeNull();
    expect(requests()).toEqual([]);
  });
  it('labels a request no route answers as unmatched', async () => {
    await app.request('/api/nope/ACME-9', { method: 'DELETE', headers: me });
    await app.request('/some/page');
    // The page: its files and the SPA fallback share one template. (200 or
    // 404 depending on whether dist/web is built, so the status is not asserted.)
    expect(requests().map((l) => [l.method, l.route])).toEqual([['DELETE', 'unmatched'], ['GET', '/*']]);
    expect(requests()[0]).toMatchObject({ level: 'warning', status: 404 });
  });
});

describe('upstream and degraded lines', () => {
  let out: ReturnType<typeof stdout>;
  beforeEach(() => { out = stdout(); });
  afterEach(() => out.restore());

  it('logs an outage at its edges, not once per failed call', async () => {
    const fail = () => observeUpstream('test_up', 'listIssues', async () => { throw Object.assign(new Error('GET /x: timeout'), { status: 504 }); });
    await expect(fail()).rejects.toThrow();
    await expect(fail()).rejects.toThrow();
    await expect(fail()).rejects.toThrow();
    // A 404 is an answer: the upstream is back.
    await expect(observeUpstream('test_up', 'getIssue', async () => { throw Object.assign(new Error('nope'), { status: 404 }); })).rejects.toThrow();
    const lines = out.lines().filter((l) => l.logger === 'upstream');
    expect(lines.map((l) => [l.level, l.msg])).toEqual([['warning', 'upstream failing'], ['info', 'upstream recovered']]);
    expect(lines[0]).toMatchObject({ upstream: 'test_up', op: 'listIssues', outcome: 'timeout', status: 504 });
    expect(lines[1]).toMatchObject({ upstream: 'test_up', failures: 3 });
    const text = await registry.metrics();
    expect(text).toContain('crainframe_upstream_requests_total{upstream="test_up",op="listIssues",outcome="timeout"} 3');
    expect(text).toContain('crainframe_upstream_requests_total{upstream="test_up",op="getIssue",outcome="client_error"} 1');
    expect(text).toContain('crainframe_upstream_up{upstream="test_up"} 1');
  });
  it('counts every degraded response but logs a part once a minute', () => {
    degraded('test_part', new Error('attachments 502'), { ticket: 'ACME-1' });
    degraded('test_part', new Error('attachments 502'), { ticket: 'ACME-1' });
    const lines = out.lines().filter((l) => l.logger === 'degraded');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'warning', part: 'test_part', ticket: 'ACME-1', error: 'attachments 502' });
  });
});

describe('metrics listener', () => {
  const server = startMetricsServer(0, '127.0.0.1');
  afterAll(() => { server.close(); });
  const base = async () => {
    if (!server.listening) await new Promise((ok) => server.once('listening', ok));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  it('serves the registry at /metrics, with route templates and no raw paths', async () => {
    const app = buildApp(cfg);
    const quiet = stdout();
    await app.request('/api/tasks/ACME-7/dismiss', { method: 'POST', headers: me });
    await app.request('/api/health');
    quiet.restore();
    const res = await fetch(`${await base()}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/);
    const text = await res.text();
    expect(text).toMatch(/http_requests_total\{method="POST",route="\/api\/tasks\/\{id\}\/dismiss",status="502"\} \d+/);
    expect(text).toMatch(/http_request_duration_seconds_bucket\{le="0.005",method="POST",route="\/api\/tasks\/\{id\}\/dismiss"\}/);
    expect(text).toMatch(/log_messages_total\{level="error"\} \d+/);
    expect(text).toMatch(/crainframe_board_actions_total\{action="dismiss",outcome="error"\} \d+/);
    expect(text).toMatch(/crainframe_upstream_requests_total\{upstream="paperclip_api",op="updateIssue",outcome="error"\} \d+/);
    expect(text).toMatch(/crainframe_auth_rejections_total\{reason="missing_header"\} \d+/);
    expect(text).not.toContain('ACME-7');
    expect(text).not.toContain('/api/health');
  });
  it('answers nothing else', async () => {
    expect((await fetch(`${await base()}/`)).status).toBe(404);
    expect((await fetch(`${await base()}/metrics`, { method: 'POST' })).status).toBe(404);
  });
  it('a port in use is a warning, not a crash', async () => {
    const out = stdout();
    const port = (server.address() as AddressInfo).port;
    const second = startMetricsServer(port, '127.0.0.1');
    await new Promise((ok) => second.once('error', ok));
    out.restore();
    expect(out.lines().find((l) => l.msg === 'metrics listener failed; running without it')).toMatchObject({ level: 'warning', port });
  });
});
