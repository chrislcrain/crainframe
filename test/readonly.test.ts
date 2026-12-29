import { describe, expect, it } from 'vitest';
import { buildApp } from '../server/index.js';
import { loadConfig } from '../server/config.js';

const env = { PAPERCLIP_API_URL: 'http://paperclip.invalid', PAPERCLIP_COMPANY_ID: 'c', WARM_INTERVAL_MS: '0' };

describe('CRAINFRAME_READONLY', () => {
  const app = buildApp(loadConfig({ ...env, CRAINFRAME_READONLY: '1' }));
  const post = (path: string) => app.request(path, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
  it('refuses every write before it can reach Paperclip or the relay', async () => {
    for (const path of ['/api/tasks/x/comments', '/api/tasks/x/dismiss', '/api/tasks/x/done', '/api/messages/x/send', '/api/chats', '/api/pins', '/api/tasks/x/interactions/y/accept']) {
      const res = await post(path);
      expect([path, res.status]).toEqual([path, 403]);
      expect(((await res.json()) as { error: string }).error).toMatch(/read-only/);
    }
  });
  it('refuses deleting an artifact too', async () => {
    const res = await app.request('/api/tasks/x/documents/plan', { method: 'DELETE' });
    expect(res.status).toBe(403);
  });
  it('never deletes a housekeeping document, read-only or not', async () => {
    const open = buildApp(loadConfig(env));
    for (const key of ['crainframe-pins', 'continuation-summary', 'bad key!']) {
      const res = await open.request(`/api/tasks/x/documents/${encodeURIComponent(key)}`, { method: 'DELETE' });
      expect([key, res.status]).toEqual([key, 400]);
    }
  });
  it('is off unless asked for', () => {
    expect(loadConfig(env).readOnly).toBe(false);
  });
  it('validates a pin before writing anything', async () => {
    const open = buildApp(loadConfig(env));
    const res = await open.request('/api/pins', { method: 'POST', body: JSON.stringify({ id: 'not-an-id' }), headers: { 'Content-Type': 'application/json' } });
    expect(res.status).toBe(400);
  });
});
