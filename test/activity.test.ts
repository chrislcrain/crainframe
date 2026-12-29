import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { briefKey, normalizeBrief, normalizeDraft, parseBrief, normalizeRun, parseTranscript, toolName, STEP_TEXT_MAX } from '../server/shape';

const log = readFileSync(new URL('./fixtures/run-log.ndjson', import.meta.url), 'utf8');

describe('parseTranscript', () => {
  const t = parseTranscript('r1', log);
  it('keeps what the agent said and each tool call, in order', () => {
    expect(t.steps.map((s) => (s.kind === 'say' ? `say:${s.text}` : `tool:${s.name}:${s.status}`))).toEqual([
      "say:I'll check the attention list first.",
      'tool:list-attention:completed',
      'say:Nothing open. Reading the ticket.',
      'tool:Shell:failed',
      'say:Done: no changes.',
    ]);
  });
  it('reads a tool call input and output, dropping the placeholders', () => {
    const [, attention, , shell] = t.steps;
    expect(attention).toMatchObject({ input: null, output: '{"open": []}' });
    expect(shell).toMatchObject({ input: 'curl -s "$PAPERCLIP_API_BASE/api/issues/ACME-1"', output: 'Exit code 1' });
  });
  it('skips thinking, stderr and a torn last line', () => {
    expect(JSON.stringify(t.steps)).not.toMatch(/thinking aloud|Adapter execution/);
    expect(t.truncated).toBe(false);
  });
  it('cuts a long output and says so', () => {
    const big = JSON.stringify({ stream: 'stdout', chunk: `${JSON.stringify({ type: 'acpx.tool_call', name: 'Read', toolCallId: 'x', status: 'completed', text: `tool call (completed): ${'a'.repeat(STEP_TEXT_MAX + 10)}` })}\n` });
    const cut = parseTranscript('r2', big);
    expect(cut.truncated).toBe(true);
    expect(cut.steps[0]).toMatchObject({ kind: 'tool', status: 'completed' });
    expect((cut.steps[0] as { output: string }).output).toMatch(/… \(10 more characters\)$/);
  });
});

describe('toolName', () => {
  it('drops MCP gateway prefixes and names the shell', () => {
    expect(toolName('mcp__paperclip-assigned__mcp_app-gallery-link-be949dc3-085e-4dcb-b0f1-a69b951d2261-8acb6533_due-soon')).toBe('due-soon');
    expect(toolName('Terminal')).toBe('Shell');
    expect(toolName('ToolSearch')).toBe('ToolSearch');
  });
});

describe('normalizeRun', () => {
  const names = { a1: 'Watcher' };
  const raw = { runId: 'r1', agentId: 'a1', status: 'succeeded', invocationSource: 'automation', startedAt: '2026-11-10T21:00:00Z', finishedAt: '2026-11-10T21:01:00Z', createdAt: '2026-11-10T20:59:59Z', usageJson: { costUsd: 0.05 }, contextIssueId: 'other' };
  it('names the agent and says when the run was about another ticket', () => {
    expect(normalizeRun(raw, names, 'this', { other: 'ACME-3070' })).toMatchObject({
      id: 'r1', agent: { kind: 'agent', name: 'Watcher' }, costUsd: 0.05, via: { id: 'other', identifier: 'ACME-3070' },
    });
    expect(normalizeRun({ ...raw, contextIssueId: 'this' }, names, 'this')?.via).toBeNull();
    expect(normalizeRun({}, names, 'this')).toBeNull();
  });
});

describe('briefs', () => {
  it('keys by lowercased identifier and ignores empty documents', () => {
    expect(briefKey('ACME-2594')).toBe('brief-acme-2594');
    expect(normalizeBrief({ body: '  ', updatedAt: 'x' })).toBeNull();
    expect(normalizeBrief({ body: '**Bottom line:** done.\n', updatedAt: '2026-11-10T00:00:00Z' })).toEqual({
      text: '**Bottom line:** done.', updatedAt: '2026-11-10T00:00:00Z', sections: { bottomLine: 'done.' },
    });
  });
  it('splits the layout of a brief', () => {
    const s = parseBrief([
      '**Bottom line:** Jamie needs a yes or no for Thursday.', '',
      '**Waiting on you:** Send the drafted reply (rev 4) by Thu 6pm.', '',
      '**Waiting on others:** Nothing.', '',
      '**What happened:**', '- Nov 3 Responder: drafted rev 1.', '- Nov 10 Watcher: lineup omits you.',
    ].join('\n'));
    expect(s).toEqual({
      bottomLine: 'Jamie needs a yes or no for Thursday.',
      waitingOnYou: 'Send the drafted reply (rev 4) by Thu 6pm.',
      waitingOnOthers: 'Nothing.',
      whatHappened: '- Nov 3 Responder: drafted rev 1.\n- Nov 10 Watcher: lineup omits you.',
    });
    expect(parseBrief('Just prose.').rest).toBe('Just prose.');
  });
});

describe('normalizeDraft', () => {
  it("flags the drafting agent's no-reply note", () => {
    expect(normalizeDraft({ body: '[No reply to send. Announcement only.]', latestRevisionNumber: 2 })?.noReply).toBe(true);
    expect(normalizeDraft({ body: 'Thanks Jamie, see you Thursday.', latestRevisionNumber: 1 })?.noReply).toBe(false);
  });
});

describe('document links', () => {
  it('recognizes an issue-document link and nothing else', async () => {
    const { DOCUMENT_LINK_RE } = await import('../shared/types');
    expect(DOCUMENT_LINK_RE.exec('https://paperclip.example/ACME/issues/ACME-2872#document-plan')?.slice(1)).toEqual(['ACME-2872', 'plan']);
    expect(DOCUMENT_LINK_RE.exec('/ACME/issues/ACME-9#document-calendar-event-plan')?.[2]).toBe('calendar-event-plan');
    expect(DOCUMENT_LINK_RE.test('https://paperclip.example/ACME/issues/ACME-2872')).toBe(false);
    expect(DOCUMENT_LINK_RE.test('https://paperclip.example/ACME/issues/ACME-2872#comment-1')).toBe(false);
  });
});
