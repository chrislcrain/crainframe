import { describe, expect, it } from 'vitest';
import { askedNote, askTicket } from '../server/shape';
import { mentionChoices, mentionedAgents, mentionQuery } from '../shared/mentions';

const agents = [
  { id: 'a', name: 'Lead' },
  { id: 'b', name: 'Lead Scout' },
  { id: 'c', name: 'Planner' },
  { id: 'd', name: 'Archivist' },
];
const ids = (text: string) => mentionedAgents(text, agents).map((a) => a.id);

describe('mentionedAgents', () => {
  it('finds a tagged agent whatever the case', () => {
    expect(ids('ask @planner to book it')).toEqual(['c']);
  });
  it('takes the longest name where one starts another', () => {
    expect(ids('@Lead Scout, look into this')).toEqual(['b']);
    expect(ids('@Lead, look into this')).toEqual(['a']);
  });
  it('lists each agent once, in the order first tagged', () => {
    expect(ids('@Planner and @Archivist, then @Planner again')).toEqual(['c', 'd']);
  });
  it('ignores an @ inside a word, and a name that runs on', () => {
    expect(ids('mail dana@planner.example.com')).toEqual([]);
    expect(ids('@Planners are great')).toEqual([]);
  });
  it('accepts punctuation right after the name', () => {
    expect(ids('thanks @Archivist.')).toEqual(['d']);
    expect(ids("@Planner's turn")).toEqual(['c']);
  });
  it('tags no one in text with no known name', () => {
    expect(ids('meet @ 5pm with @nobody')).toEqual([]);
  });
});

describe('mentionQuery', () => {
  it('reads what is typed after an @ before the caret', () => {
    expect(mentionQuery('hi @Pl', 6)).toEqual({ at: 3, query: 'Pl' });
    expect(mentionQuery('@', 1)).toEqual({ at: 0, query: '' });
    expect(mentionQuery('hi @Lead Sc', 11)).toEqual({ at: 3, query: 'Lead Sc' });
  });
  it('is nothing with no @, across a line break, or inside a word', () => {
    expect(mentionQuery('hello', 5)).toBeNull();
    expect(mentionQuery('@Pl\nmore', 8)).toBeNull();
    expect(mentionQuery('dana@ex', 7)).toBeNull();
  });
  it('only looks before the caret', () => {
    expect(mentionQuery('hi @Planner now', 2)).toBeNull();
  });
});

describe('mentionChoices', () => {
  const names = (q: string) => mentionChoices(q, agents).map((a) => a.name);
  it('offers every agent on a bare @', () => {
    expect(names('')).toEqual(['Archivist', 'Lead', 'Lead Scout', 'Planner']);
  });
  it('puts names that start with the letters first, then a later word', () => {
    expect(names('l')).toEqual(['Lead', 'Lead Scout']);
    expect(names('sc')).toEqual(['Lead Scout']);
  });
  it('offers nothing once the letters ran past every name', () => {
    expect(names('Planner and')).toEqual([]);
  });
});

describe('askTicket', () => {
  const from = { identifier: 'ACME-12', title: 'Venue contract' };
  it('carries the words, quoted, and points back at the ticket', () => {
    const t = askTicket(from, '@Planner can you check the dates?\nBoth of them.');
    expect(t.title).toBe('On ACME-12: @Planner can you check the dates?');
    expect(t.description).toContain('You were tagged on ACME-12 (“Venue contract”):');
    expect(t.description).toContain('> @Planner can you check the dates?\n> Both of them.');
    expect(t.description).toContain('answer in a comment on this ticket');
  });
  it('drops a leading address from the title', () => {
    expect(askTicket(from, '@Archivist: file this').title).toBe('On ACME-12: file this');
  });
  it('says on the original where each agent was asked', () => {
    expect(askedNote([{ name: 'Planner', identifier: 'ACME-13' }, { name: 'Scout', identifier: 'ACME-14' }])).toBe('_Planner was asked in ACME-13; Scout was asked in ACME-14._');
  });
});
