import { describe, expect, it } from 'vitest';
import { buildApp } from '../server/index.js';
import { loadConfig } from '../server/config.js';

const cfg = loadConfig({
  PAPERCLIP_API_URL: 'http://paperclip.invalid',
  PAPERCLIP_COMPANY_ID: 'c',
  ALLOWED_EMAILS: 'Sam@Example.com',
  WARM_INTERVAL_MS: '0',
});

describe('trusted-header allowlist', () => {
  const app = buildApp(cfg);
  it('refuses /api without the proxy header', async () => {
    const res = await app.request('/api/tasks');
    expect(res.status).toBe(403);
  });
  it('refuses an email not on the list', async () => {
    const res = await app.request('/api/tasks', { headers: { 'x-forwarded-email': 'someone@else.com' } });
    expect(res.status).toBe(403);
  });
  it('leaves /api/health open for the smoke test', async () => {
    const res = await app.request('/api/health');
    expect(res.status).toBe(200);
  });
  it('is case-insensitive on the email', async () => {
    const res = await app.request('/api/health', { headers: { 'x-forwarded-email': 'sam@example.com' } });
    expect(res.status).toBe(200);
  });
});
