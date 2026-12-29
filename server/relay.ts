import type { MessageChannel } from '../shared/types.js';
import { instrumentUpstream } from './observability.js';

/** The relay's /recent rows: shared RecentMessage, with `media` in place of `attachments`. */
export interface RelayMessage {
  fromMe: boolean;
  sender: string;
  text: string;
  ts: string;
  event?: boolean;
  media?: RelayMedia[];
}

/**
 * Client for the send relay (a small service on the sender's own machine,
 * not part of this repo), the only path from crainframe to a messaging
 * channel. The
 * cluster reaches it through a tailnet egress Service; every call carries
 * the shared bearer token. Paperclip has neither the route nor the token.
 */
export interface Relay {
  recent(channel: MessageChannel, threadKey: string, limit?: number): Promise<RelayMessage[]>;
  send(channel: MessageChannel, threadKey: string, text: string): Promise<{ id: string }>;
  /** One file from the thread tail, by the media id `recent` gave it. */
  media(channel: MessageChannel, id: string): Promise<{ contentType: string; filename: string; data: ArrayBuffer }>;
}

/** A message's file as the relay lists it, before the page gets a url. */
export interface RelayMedia {
  id: string;
  contentType: string;
  name: string;
  byteSize: number;
}

export class RelayError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function createRelay(url: string, token: string, fetchImpl: typeof fetch = fetch): Relay {
  const base = url.replace(/\/+$/, '');
  async function call<T>(method: string, path: string, body: unknown, timeoutMs: number): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(base + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new RelayError(502, `relay unreachable: ${(e as Error).message}`);
    }
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { /* non-JSON error page */ }
    if (!res.ok) throw new RelayError(res.status, `relay ${res.status}: ${(json.error as string | undefined) ?? text.slice(0, 200)}`);
    return json as T;
  }
  return instrumentUpstream<Relay>('relay', {
    async recent(channel, threadKey, limit = 8) {
      const q = new URLSearchParams({ channel, thread_key: threadKey, limit: String(limit) });
      const out = await call<{ messages?: RelayMessage[] }>('GET', `/recent?${q}`, undefined, 10_000);
      return out.messages ?? [];
    },
    async send(channel, threadKey, text) {
      // Generous: a channel client may wait on a store lock up to 60 s, and its
      // AppleScript send waits for Messages to confirm.
      const out = await call<{ id?: string }>('POST', '/send', { channel, thread_key: threadKey, text }, 120_000);
      return { id: String(out.id ?? '') };
    },
    async media(channel, id) {
      const q = new URLSearchParams({ channel, id });
      let res: Response;
      try {
        res = await fetchImpl(`${base}/media?${q}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
      } catch (e) {
        throw new RelayError(502, `relay unreachable: ${(e as Error).message}`);
      }
      if (!res.ok) {
        const text = await res.text();
        let msg = text.slice(0, 200);
        try { msg = (JSON.parse(text) as { error?: string }).error ?? msg; } catch { /* non-JSON */ }
        throw new RelayError(res.status, `relay ${res.status}: ${msg}`);
      }
      let filename = 'attachment';
      try { filename = decodeURIComponent(res.headers.get('x-filename') ?? '') || filename; } catch { /* keep default */ }
      return { contentType: res.headers.get('content-type') ?? 'application/octet-stream', filename, data: await res.arrayBuffer() };
    },
  });
}
