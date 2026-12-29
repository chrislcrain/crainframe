import type { TtlCache } from './cache.js';
import { degraded } from './observability.js';
import type { Transport } from './paperclip.js';
import { CF_SETTINGS_DESCRIPTION, CF_SETTINGS_TITLE, parsePins, PINS_KEY, renderPins } from './shape.js';

const MAX_PINS = 200;

/**
 * crainframe's own settings, kept in Paperclip like everything else: one
 * ticket titled `crainframe settings` (cancelled and unassigned, so it wakes
 * nobody), with the pinned conversation ids as JSON in its `crainframe-pins`
 * document. Read over the API; a write goes straight through.
 */
export function createSettings(d: { pc: Transport; cache: TtlCache }) {
  const findTicket = () =>
    d.cache.get('settings:ticket', async () => {
      const hit = (await d.pc.listIssues(['cancelled'], { title: CF_SETTINGS_TITLE })).find((r) => r.title === CF_SETTINGS_TITLE);
      return hit ? String(hit.id) : null;
    });

  async function ensureTicket(): Promise<string> {
    const found = await findTicket();
    if (found) return found;
    const out = await d.pc.createIssue({ title: CF_SETTINGS_TITLE, description: CF_SETTINGS_DESCRIPTION, status: 'cancelled' });
    d.cache.invalidate('settings:');
    d.cache.invalidate('issues:');
    return String(out.id);
  }

  const load = async (): Promise<string[]> => {
    const id = await findTicket();
    if (!id) return [];
    const doc = await d.pc.readDocument(id, PINS_KEY);
    return parsePins(typeof doc?.body === 'string' ? doc.body : null);
  };

  /** Pinned conversation ids. A failed read costs the pins, not the board. */
  const pins = (): Promise<string[]> =>
    d.cache.get('settings:pins', load).catch((e: Error) => { degraded('pins', e); return []; });

  /** Pin or unpin one conversation; returns the new list. */
  async function setPin(issueId: string, pinned: boolean): Promise<string[]> {
    const ticket = await ensureTicket();
    const current = await load();
    const next = pinned ? [issueId, ...current.filter((x) => x !== issueId)].slice(0, MAX_PINS) : current.filter((x) => x !== issueId);
    await d.pc.putDocument(ticket, PINS_KEY, renderPins(next), 'Pinned conversations');
    d.cache.invalidate('settings:pins');
    return next;
  }

  return { pins, setPin };
}
