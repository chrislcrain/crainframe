// A profile like a real one: the message contract on, a briefs ticket, some
// housekeeping titles, and Reply / Calendar / Do kinds. The suites that
// describe those features run under it (`beforeEach(useProfile)`);
// test/profile.test.ts covers an instance with no profile at all.
import { configureHousekeeping } from '../server/paperclip.js';
import { buildProfile } from '../server/profile.js';
import { configureShape } from '../server/shape.js';

export const profile = buildProfile({
  messages: true,
  briefsTitle: 'Ticket briefs',
  ignoreTitles: ['^\\w+(?: \\w+)? cycle$', '^payments ledger$', '^style guide$'],
  ignoreDocumentKeys: ['reply-draft'],
  ignoreDocumentPrefixes: ['brief-'],
  kinds: [
    { key: 'reply', label: 'Reply', flow: 'reply', match: { message: true } },
    { key: 'calendar', label: 'Calendar', flow: 'calendar', match: { assignee: '\\b(event|calendar)' } },
    { key: 'do', label: 'Do', flow: 'task' },
  ],
}, null);

export function useProfile(): void {
  configureShape({ messages: profile.messages, briefsTitle: profile.briefsTitle, ignoreTitles: profile.ignoreTitles, kinds: profile.kinds });
  configureHousekeeping(profile.ignoreDocumentKeys, profile.ignoreDocumentPrefixes);
}
