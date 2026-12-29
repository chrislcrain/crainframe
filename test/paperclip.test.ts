import { describe, expect, it } from 'vitest';
import { applyIssueFilter, dispositionFilename, multipart, safeName } from '../server/paperclip';

describe('uploads', () => {
  it('strips paths and control characters from file names', () => {
    expect(safeName('../../etc/passwd')).toBe('passwd');
    expect(safeName('C:\\Users\\me\\scan.pdf')).toBe('scan.pdf');
    expect(safeName('evil\r\n/x.png')).toBe('x.png');
    expect(safeName('bad\r\nname.png')).toBe('badname.png');
    expect(safeName('..')).toBe('file');
  });
  it('builds one multipart `file` field around the bytes', () => {
    const { payload, contentType } = multipart({ name: 'notes "v2".txt', contentType: 'text/plain', data: Buffer.from('hello') });
    const boundary = /boundary=(.+)$/.exec(contentType)![1];
    const text = payload.toString('utf8');
    expect(text.startsWith(`--${boundary}\r\n`)).toBe(true);
    expect(text).toContain(`Content-Disposition: form-data; name="file"; filename="notes 'v2'.txt"\r\n`);
    expect(text).toContain('Content-Type: text/plain\r\n\r\nhello\r\n');
    expect(text.endsWith(`--${boundary}--\r\n`)).toBe(true);
  });
});

describe('download names', () => {
  it('reads the file name out of Content-Disposition', () => {
    expect(dispositionFilename('attachment; filename="week-ahead.html"')).toBe('week-ahead.html');
    expect(dispositionFilename(`inline; filename="a.html"; filename*=UTF-8''Foug%C3%A8re%20plan.html`)).toBe('Fougère plan.html');
    expect(dispositionFilename('inline')).toBeNull();
    expect(dispositionFilename(null)).toBeNull();
  });
});

describe('issue filter (transports that cannot push it down)', () => {
  const rows = [
    { id: 'a', title: 'Old', status: 'done', completedAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-26T00:00:00Z' },
    { id: 'b', title: 'Recent', status: 'done', completedAt: '2026-12-25T00:00:00Z', updatedAt: '2026-12-25T00:00:00Z' },
    { id: 'c', title: 'Dropped', status: 'cancelled', cancelledAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:00:00Z' },
    { id: 'd', title: 'Settings', status: 'cancelled', updatedAt: '2026-10-01T00:00:00Z' },
  ];
  const ids = (r: { id: string }[]) => r.map((x) => x.id);
  it('keeps everything with no filter', () => {
    expect(ids(applyIssueFilter(rows))).toEqual(['a', 'b', 'c', 'd']);
  });
  it('windows on when the ticket closed, not when it was last touched', () => {
    expect(ids(applyIssueFilter(rows, { closedSince: new Date('2026-12-20T00:00:00Z') }))).toEqual(['b', 'c']);
  });
  it('finds a standing ticket by title whatever its age, and tickets by id', () => {
    expect(ids(applyIssueFilter(rows, { title: 'Settings' }))).toEqual(['d']);
    expect(ids(applyIssueFilter(rows, { ids: ['a', 'c', 'zzz'] }))).toEqual(['a', 'c']);
  });
});
