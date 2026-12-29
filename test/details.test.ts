import { describe, expect, it } from 'vitest';
import { clockLabel, dayLabel, detailRows, detailValue, eventSheet } from '../web/src/logic';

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
