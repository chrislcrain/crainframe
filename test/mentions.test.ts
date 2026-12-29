import { describe, expect, it } from 'vitest';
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
