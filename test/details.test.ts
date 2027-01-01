import { describe, expect, it } from 'vitest';
import { emailsIn, guestOf, guestsOf, acceptWithChanges, clockLabel, consultLine, dayLabel, eventChanges, eventEditOf, linksIn, friendlyDates, friendlySummary, detailRows, detailValue, eventSheet, helperLine, replyState, writtenSince } from '../web/src/logic';
import { configureShape, helpersOf, humanText, pendingAsk, shapeRules } from '../server/shape';

const MD = [
  '- **Calendar:** Main',
  '- **Title:** Dinner at Sample Bistro',
  '- **Start:** Thursday 2030-01-03 19:30 `[confirm]` (they said "around 7:30")',
  '- **End:** 2030-01-03 21:30',
  '- **Time zone:** America/New_York',
  '- **Location:** Sample Bistro, 1 Example St (from the venue page)',
  '- **Notes:** Table for four.',
  '- **Overlaps:** none',
].join('\n');

describe('a proposal\'s details', () => {
  it('reads labelled lines as rows and keeps the rest', () => {
    const { rows, rest } = detailRows(`Please check.\n${MD}`);
    expect(rows.map((r) => r.label)).toEqual(['Calendar', 'Title', 'Start', 'End', 'Time zone', 'Location', 'Notes', 'Overlaps']);
    expect(rest).toBe('Please check.');
    expect(detailRows('Just a sentence.').rows).toEqual([]);
  });
  it('splits a value into its text, aside, marker, date and time', () => {
    expect(detailValue('Thursday 2030-01-03 19:30 `[confirm]` (they said "around 7:30")')).toEqual({
      text: 'Thursday 2030-01-03 19:30', aside: 'they said "around 7:30"', unconfirmed: true, date: '2030-01-03', time: '19:30',
    });
    expect(detailValue('Sample Bistro')).toMatchObject({ text: 'Sample Bistro', aside: null, unconfirmed: false, date: null });
  });
  it('reads rows as an event when they name a start', () => {
    const e = eventSheet(detailRows(MD).rows)!;
    expect(e.title).toBe('Dinner at Sample Bistro');
    expect(e.start).toMatchObject({ date: '2030-01-03', time: '19:30', unconfirmed: true });
    expect(e.end).toMatchObject({ time: '21:30', unconfirmed: false });
    expect(e.zone).toBe('America/New_York');
    expect(e.location).toMatchObject({ text: 'Sample Bistro, 1 Example St', aside: 'from the venue page' });
    expect(e.notes).toBe('Table for four.');
    expect(e.more.map((r) => r.label)).toEqual(['Calendar', 'Overlaps']);
    expect(eventSheet([{ label: 'Budget', value: '100' }])).toBeNull();
  });
  it('writes the day and the clock in words', () => {
    expect(dayLabel('2030-01-03', 'en-US')).toBe('Thursday, January 3, 2030');
    expect(clockLabel('19:30', 'en-US')).toMatch(/^7:30\sPM$/);
  });
});

import { fileKind, searchArtifacts, sizeLabel } from '../web/src/logic';
import { normalizeArtifact } from '../server/shape';

describe('artifacts that are files', () => {
  it('names a file by what it is', () => {
    expect(fileKind('image/png', 'poster.png')).toBe('Image');
    expect(fileKind('application/pdf', 'plan.pdf')).toBe('PDF');
    expect(fileKind('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'budget.xlsx')).toBe('Sheet');
    expect(fileKind('application/octet-stream', 'deck.pptx')).toBe('Slides');
    expect(fileKind('text/markdown', 'notes.md')).toBe('Markdown');
    expect(sizeLabel(1536)).toBe('1.5 KB');
  });
  it('reads an attached file as an artifact, by the agent that made it', () => {
    const a = normalizeArtifact({ id: 'a1', issueId: 'i1', identifier: 'ACME-12', issueTitle: 'Poster for the fair', originalFilename: 'poster.png', contentType: 'image/png', byteSize: 2048, createdByAgentId: 'ag1', createdAt: '2030-01-01T00:00:00Z' }, { ag1: 'Maker' })!;
    expect(a).toMatchObject({ key: 'file:a1', title: 'poster.png', identifier: 'ACME-12', updatedAt: '2030-01-01T00:00:00Z' });
    expect(a.file).toMatchObject({ id: 'a1', contentType: 'image/png', url: '/api/attachments/a1' });
    expect(a.by?.name).toBe('Maker');
  });
  it('leaves out the review copy Paperclip keeps of a registered file', () => {
    expect(normalizeArtifact({ issueId: 'i1', issueTitle: 'Poster', key: 'artifact-review-123', title: 'Poster' }, {})).toBeNull();
  });
  it('searches by title, ticket, maker and kind', () => {
    const list = [
      { title: 'poster.png', identifier: 'ACME-12', issueTitle: 'Fair', by: { name: 'Maker' }, file: { contentType: 'image/png', name: 'poster.png' } },
      { title: 'Plan', identifier: 'ACME-13', issueTitle: 'Trip', by: { name: 'Writer' }, file: null },
    ];
    expect(searchArtifacts(list, 'image maker').map((a) => a.title)).toEqual(['poster.png']);
    expect(searchArtifacts(list, 'trip').map((a) => a.title)).toEqual(['Plan']);
    expect(searchArtifacts(list, '  ')).toHaveLength(2);
  });
});

describe('replyState', () => {
  const at = (s: number) => new Date(Date.UTC(2030, 0, 1, 12, 0, s)).toISOString();
  const now = Date.parse(at(30));
  const say = (kind: 'user' | 'agent', s: number, body = 'hello') => ({ id: `c${s}`, createdAt: at(s), author: { kind, id: 'x', name: kind === 'user' ? 'You' : 'Scout' }, body, attachments: [] });
  const t = (over: Record<string, unknown>) => ({ comments: [], interactions: [], working: false, status: 'todo', createdAt: at(0), ...over }) as unknown as Parameters<typeof replyState>[0];
  it('says a message just sent is on its way', () => {
    expect(replyState(t({ comments: [say('agent', 1), say('user', 20)] }), now)).toEqual({ stage: 'routing', to: null, helpers: [] });
  });
  it('names whoever the message was addressed to', () => {
    expect(replyState(t({ comments: [say('user', 20, '@Quill, @Pike: look at this')] }), now)?.to).toBe('Quill, Pike');
  });
  it('says the agent is working once a run holds the ticket', () => {
    expect(replyState(t({ comments: [say('user', 20)], working: true }), now)?.stage).toBe('working');
  });
  it('goes away when the agent answers, with a comment or a card', () => {
    expect(replyState(t({ comments: [say('user', 20), say('agent', 25)] }), now)).toBeNull();
    expect(replyState(t({ comments: [say('user', 20)], interactions: [{ createdAt: at(25) }] }), now)).toBeNull();
  });
  it('says nothing picked it up after a while, then lets it go', () => {
    expect(replyState(t({ comments: [say('user', 20)] }), now + 5 * 60_000)?.stage).toBe('quiet');
    expect(replyState(t({ comments: [say('user', 20)] }), now + 60 * 60_000)).toBeNull();
  });
  it('treats a ticket with no comments as waiting only when you started it', () => {
    expect(replyState(t({}), now)).toBeNull();
    expect(replyState(t({}), now, true)?.stage).toBe('routing');
    expect(replyState(t({ status: 'done' }), now, true)).toBeNull();
  });
});

describe('agents brought in on a ticket', () => {
  const NOW = new Date('2030-01-01T12:30:00Z');
  const names = { a1: 'Scout', a2: 'Quill', a3: 'Pike' };
  const raw = (id: string, over: Record<string, unknown> = {}) => ({ id, identifier: `ACME-${id}`, title: `Ticket ${id}`, status: 'todo', assigneeAgentId: 'a2', parentId: 'p', createdAt: '2030-01-01T12:00:00Z', updatedAt: '2030-01-01T12:10:00Z', ...over });
  const parent = raw('p', { parentId: null, assigneeAgentId: 'a1' });
  it('finds the tickets filed under it for other agents, and keeps a finished one within the time asked for', () => {
    const all = [
      parent,
      raw('1'),
      raw('2', { assigneeAgentId: 'a3', executionRunId: 'r1', createdAt: '2030-01-01T12:05:00Z' }),
      raw('3', { assigneeAgentId: 'a1' }),
      raw('4', { parentId: 'elsewhere' }),
      raw('5', { status: 'done', completedAt: '2030-01-01T12:20:00Z' }),
      raw('6', { status: 'done', completedAt: '2030-01-01T09:00:00Z' }),
      raw('7', { status: 'cancelled' }),
    ];
    expect(helpersOf(parent, all, names, NOW).map((h) => h.identifier)).toContain('ACME-6');
    const got = helpersOf(parent, all, names, NOW, 20 * 60_000);
    expect(got.map((h) => [h.identifier, h.agent.name, h.status, h.working])).toEqual([
      ['ACME-1', 'Quill', 'todo', false], ['ACME-5', 'Quill', 'done', false], ['ACME-2', 'Pike', 'todo', true],
    ]);
    expect(got.map(helperLine)).toEqual(['asked, not started yet', 'answered', 'working on it now']);
  });
  it('says the agent is checking with them while any is still at it', () => {
    const helpers = helpersOf(parent, [raw('1'), raw('2', { assigneeAgentId: 'a3' }), raw('5', { status: 'done', completedAt: '2030-01-01T12:20:00Z' })], names, NOW);
    const t = { comments: [], interactions: [], working: false, status: 'in_progress', createdAt: '2030-01-01T11:00:00Z', helpers } as unknown as Parameters<typeof replyState>[0];
    expect(replyState(t, NOW.getTime())?.stage).toBe('consulting');
    expect(consultLine(helpers)).toBe('checking with Quill and Pike');
    const over = { ...t, helpers: helpers.filter((h) => h.status === 'done') };
    expect(replyState(over, NOW.getTime())).toBeNull();
  });
});

describe('a ticket description as a person reads it', () => {
  const RAW = ['Key: filer|plan|12', '', 'Possible calendar entry: Dinner with Robin', 'From: robin', 'Raised: 2030-03-08 21:50 GMT by message `chat:abc123`', 'When: 2030-03-09 17:00:00+00:00 at the harbour', '', 'Filed by the filer (code). Read the thread with:', '- `chat|abc`', '', 'Close it with a last line `Outcome: added <id>`.', '', '## For agents', 'Do not change the lines above.'].join('\n');
  it('drops the key, what the profile hides, and what sits under "For agents"', () => {
    const was = shapeRules();
    configureShape({ ...was, hideText: [/^Filed by the filer[^\n]*(?:\n- .*)*/gim, /^Close it with[^\n]*/gim, / by message `[^`]*`/gim] });
    expect(humanText(RAW)).toBe('Possible calendar entry: Dinner with Robin\nFrom: robin\nRaised: 2030-03-08 21:50 GMT\nWhen: 2030-03-09 17:00:00+00:00 at the harbour');
    configureShape(was);
    expect(humanText('Just a note.\n\n---\n\nMore of it.')).toBe('Just a note.\n\n---\n\nMore of it.');
  });
  it('says dates the way a person does, in the reader\'s zone', () => {
    const now = new Date('2030-03-01T12:00:00Z');
    const said = friendlyDates('When: 2030-03-09 17:00:00+00:00 at the harbour', now, 'en-US');
    expect(said).toMatch(/^When: \w{3}, Mar \d{1,2}, \d{1,2}:00 [AP]M at the harbour$/);
    expect(friendlyDates('Due 2030-03-09.', now, 'en-US')).toBe('Due Sat, Mar 9.');
    expect(friendlyDates('Booked 2030-03-09 19:30', now, 'en-US')).toBe('Booked Sat, Mar 9, 7:30 PM');
    expect(friendlyDates('ref 12345-2030-03-09x and v2030-03', now, 'en-US')).toBe('ref 12345-2030-03-09x and v2030-03');
    expect(friendlySummary('From: robin\nnot a label: here', now, 'en-US')).toBe('**From:** robin\nnot a label: here');
  });
  it('takes a card\'s line from the newest question still waiting', () => {
    expect(pendingAsk([
      { status: 'expired', createdAt: '2030-01-01T10:00:00Z', payload: { prompt: 'Old one?' } },
      { status: 'pending', createdAt: '2030-01-01T11:00:00Z', payload: { prompt: 'Add **dinner** on Saturday at 7?' } },
    ])).toBe('Add dinner on Saturday at 7?');
    expect(pendingAsk([{ status: 'accepted', payload: { prompt: 'Done?' } }])).toBeNull();
  });
});

describe('changing an event before accepting it', () => {
  const sheet = eventSheet(detailRows(['- **Title:** Dinner with Robin', '- **Start:** Saturday 2030-03-09 19:30 [confirm] (Robin said 7:30ish)', '- **End:** Saturday 2030-03-09 21:30 (my estimate)', '- **Time zone:** Europe/Lisbon', '- **Location:** The Harbour Room, 1 Quay St', '- **Notes:** Booked under Robin.'].join('\n')).rows)!;
  it('reads the sheet into what can be edited, and says nothing when nothing changed', () => {
    const edit = eventEditOf(sheet);
    expect(edit).toEqual({ title: 'Dinner with Robin', date: '2030-03-09', endDate: '', start: '19:30', end: '21:30', location: 'The Harbour Room, 1 Quay St', notes: 'Booked under Robin.', guests: [], calendar: '' });
    expect(eventChanges(sheet, edit)).toBeNull();
  });
  it('writes only what changed, as rows of the sheet', () => {
    const edit = { ...eventEditOf(sheet), date: '2030-03-10', start: '20:00', end: '22:00' };
    expect(eventChanges(sheet, edit)).toBe('- **Start:** 2030-03-10 20:00\n- **End:** 2030-03-10 22:00');
    expect(eventChanges(sheet, { ...eventEditOf(sheet), location: 'Pier 4' })).toBe('- **Location:** Pier 4');
  });
  it('carries notes of several lines after the rows', () => {
    const got = eventChanges(sheet, { ...eventEditOf(sheet), title: 'Dinner', notes: 'Menu: https://example.com/menu\nBring the tickets.' })!;
    expect(got).toBe('- **Title:** Dinner\n\n**Notes** (in place of the ones proposed):\n\nMenu: https://example.com/menu\nBring the tickets.');
    expect(acceptWithChanges(got)).toMatch(/^Accepted with these changes\./);
  });
});

describe('the guests of an event', () => {
  it('reads a Guests row into people, without the aside after it', () => {
    const e = eventSheet(detailRows('- **Start:** 2030-03-09 19:30\n- **Guests:** Robin Lee <robin@example.com>, sam@example.org (each gets an email invitation from you)\n- **Overlaps:** none').rows)!;
    expect(e.guests).toEqual([{ name: 'Robin Lee', email: 'robin@example.com' }, { name: '', email: 'sam@example.org' }]);
    expect(e.more.map((r) => r.label)).toEqual(['Overlaps']);
  });
  it('takes an address or a named address, and nothing else', () => {
    expect(guestOf(' sam@example.org ')).toEqual({ name: '', email: 'sam@example.org' });
    expect(guestOf('"Sam" <sam@example.org>')).toEqual({ name: 'Sam', email: 'sam@example.org' });
    expect(guestOf('sam')).toBeNull();
    expect(guestOf('sam@example')).toBeNull();
    expect(guestsOf('a@example.com; A@example.com, nobody, b@example.com')).toEqual([{ name: '', email: 'a@example.com' }, { name: '', email: 'b@example.com' }]);
    expect(emailsIn(['Write to robin@example.com.', null, 'or robin@example.com, sam@example.org'])).toEqual([{ name: '', email: 'robin@example.com' }, { name: '', email: 'sam@example.org' }]);
  });
  it('writes a changed guest list whole, and none when it is emptied', () => {
    const e = eventSheet(detailRows('- **Start:** 2030-03-09 19:30\n- **Guests:** Robin Lee <robin@example.com>').rows)!;
    const edit = eventEditOf(e);
    expect(eventChanges(e, { ...edit, guests: [...edit.guests, { name: '', email: 'sam@example.org' }] })).toBe('- **Guests:** Robin Lee <robin@example.com>, sam@example.org');
    expect(eventChanges(e, { ...edit, guests: [] })).toBe('- **Guests:** none');
    expect(eventChanges(e, { ...edit, guests: [{ name: '', email: 'ROBIN@example.com' }] })).toBeNull();
  });
});

describe('the calendar an event goes on', () => {
  it('offers a choice only when the sheet lists the calendars', () => {
    const plain = eventSheet(detailRows('- **Start:** 2030-03-09 19:30\n- **Calendar:** Main').rows)!;
    expect(plain.calendars).toEqual([]);
    expect(plain.more.map((r) => r.label)).toEqual(['Calendar']);
    const e = eventSheet(detailRows('- **Start:** 2030-03-09 19:30\n- **Calendar:** Main\n- **Calendars:** Main, Household, Work trips').rows)!;
    expect(e.calendar).toBe('Main');
    expect(e.calendars).toEqual(['Main', 'Household', 'Work trips']);
    expect(e.more).toEqual([]);
    const edit = eventEditOf(e);
    expect(eventChanges(e, edit)).toBeNull();
    expect(eventChanges(e, { ...edit, calendar: 'Household' })).toBe('- **Calendar:** Household');
  });
  it('keeps the proposed calendar among the choices', () => {
    expect(eventSheet(detailRows('- **Start:** 2030-03-09\n- **Calendar:** Household\n- **Calendars:** Main').rows)!.calendars).toEqual(['Household', 'Main']);
  });
});

describe('links typed into a field', () => {
  it('finds each link once, without the punctuation after it', () => {
    expect(linksIn('Join: https://example.com/j/123?pwd=abc. Slides at [deck](https://www.example.org/d), again https://example.com/j/123?pwd=abc')).toEqual([
      { url: 'https://example.com/j/123?pwd=abc', host: 'example.com' }, { url: 'https://www.example.org/d', host: 'example.org' },
    ]);
    expect(linksIn('no links here')).toEqual([]);
  });
});

describe('whether you wrote since a suggestion', () => {
  const recent = [
    { fromMe: false, ts: '2030-01-01T14:00:00Z', text: 'Coming?' },
    { fromMe: true, ts: '2030-01-01T15:00:00Z', text: 'What time' },
    { fromMe: true, ts: '2030-01-01T18:00:00Z', text: 'joined', event: true },
  ];
  it('counts a message of yours after the moment', () => {
    expect(writtenSince(recent, '2030-01-01T14:30:00Z')).toBe(true);
  });
  it('does not count one older than a newer suggestion, nor an event', () => {
    expect(writtenSince(recent, '2030-01-01T17:00:00Z')).toBe(false);
  });
  it('is false with no thread or no moment', () => {
    expect(writtenSince(null, '2030-01-01T14:30:00Z')).toBe(false);
    expect(writtenSince(recent, null)).toBe(false);
  });
});
