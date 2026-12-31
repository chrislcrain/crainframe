import DOMPurify from 'dompurify';
import { marked } from 'marked';

marked.setOptions({ gfm: true, breaks: true });

// A thread is drawn again on every keystroke in the box under it; what it said has not changed.
const seen = new Map<string, string>();

/** Markdown -> sanitized HTML. Ticket bodies and agent comments are untrusted. */
export function md(src: string): string {
  const hit = seen.get(src);
  if (hit !== undefined) return hit;
  const html = DOMPurify.sanitize(marked.parse(src, { async: false }) as string, { ADD_ATTR: ['target', 'rel'] });
  if (seen.size > 400) seen.clear();
  seen.set(src, html);
  return html;
}
