export interface Config {
  apiUrl: string;
  publicUrl: string;
  companyId: string;
  /** URL slug of the company in Paperclip's UI (/<slug>/issues/<identifier>). */
  companySlug: string;
  /** The company's display name, when discovered. */
  companyName: string | null;
  /** The instance's profile directory (icons, card kinds, names); unset = generic. */
  profileDir: string | null;
  apiKey: string | null;
  /** Read tickets straight from Paperclip's Postgres when set; writes still go over the API. */
  pgUrl: string | null;
  hostHeader: string | null;
  cliVersion: string;
  port: number;
  cacheTtlMs: number;
  /** Background refresh of the list and every open thread; 0 disables. */
  warmIntervalMs: number;
  /**
   * Who may use /api, by the email an authenticating proxy in front of the
   * app forwards (`authEmailHeader`). Only meaningful when that proxy is the
   * sole path to the app, since the header is trusted as is. Empty = no
   * check, which is the local run with nothing in front.
   */
  allowedEmails: string[];
  /** The request header carrying the signed-in email (oauth2-proxy: X-Forwarded-Email; Authentik: X-authentik-email). */
  authEmailHeader: string;
  /** The send relay (an instance with the message contract). Both unset = messages are read-only. */
  relayUrl: string | null;
  relayToken: string | null;
  /** RELAY_READONLY=1: read threads through the relay, never send (the local run). */
  relayReadOnly: boolean;
  /** CRAINFRAME_READONLY=1: refuse every write (a comment, a card answer, a send, a pin). */
  readOnly: boolean;
  /** How often the live feed reads Paperclip's activity log while someone is watching. */
  liveIntervalMs: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const apiUrl = (env.PAPERCLIP_API_URL ?? '').replace(/\/+$/, '');
  // The company may be left out: with one company on the instance it is
  // found at startup (`resolveCompany`).
  const companyId = env.PAPERCLIP_COMPANY_ID?.trim() ?? '';
  if (!apiUrl) throw new Error('PAPERCLIP_API_URL is required (see .env.example)');
  return {
    apiUrl,
    publicUrl: (env.PAPERCLIP_PUBLIC_URL ?? apiUrl).replace(/\/+$/, ''),
    companyId,
    companySlug: env.PAPERCLIP_COMPANY_SLUG?.trim() ?? '',
    companyName: null,
    profileDir: env.CRAINFRAME_PROFILE_DIR?.trim() || null,
    apiKey: env.PAPERCLIP_API_KEY?.trim() || null,
    pgUrl: env.PAPERCLIP_PG_URL?.trim() || null,
    hostHeader: env.PAPERCLIP_HOST_HEADER?.trim() || null,
    cliVersion: env.PAPERCLIP_CLI_VERSION?.trim() || '2026.1221.0',
    port: Number(env.PORT ?? 8794),
    cacheTtlMs: Number(env.CACHE_TTL_MS ?? 15_000),
    warmIntervalMs: Number(env.WARM_INTERVAL_MS ?? 60_000),
    allowedEmails: (env.ALLOWED_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    authEmailHeader: env.AUTH_EMAIL_HEADER?.trim().toLowerCase() || 'x-forwarded-email',
    relayUrl: env.RELAY_URL?.trim() || null,
    relayToken: env.RELAY_TOKEN?.trim() || null,
    relayReadOnly: env.RELAY_READONLY?.trim() === '1',
    readOnly: env.CRAINFRAME_READONLY?.trim() === '1',
    liveIntervalMs: Math.max(2000, Number(env.LIVE_INTERVAL_MS ?? 4000)),
  };
}

interface CompanySource {
  listCompanies(): Promise<Record<string, unknown>[]>;
}

/**
 * Fill in the company from Paperclip: its id when PAPERCLIP_COMPANY_ID is
 * unset (the only company, or the one whose prefix is PAPERCLIP_COMPANY_SLUG),
 * and its issue prefix and name either way. With an id set, a failed lookup
 * is not fatal: the prefix then comes from PAPERCLIP_COMPANY_SLUG.
 */
export async function resolveCompany(cfg: Config, src: CompanySource): Promise<Config> {
  let companies: Record<string, unknown>[];
  try {
    companies = await src.listCompanies();
  } catch (e) {
    if (cfg.companyId) return cfg;
    throw new Error(`could not list companies to pick one (${(e as Error).message}); set PAPERCLIP_COMPANY_ID`);
  }
  const prefix = (c: Record<string, unknown>) => String(c.issuePrefix ?? '');
  const hit = cfg.companyId
    ? companies.find((c) => c.id === cfg.companyId)
    : cfg.companySlug
      ? companies.find((c) => prefix(c).toLowerCase() === cfg.companySlug.toLowerCase())
      : companies.length === 1 ? companies[0] : undefined;
  if (!hit) {
    if (cfg.companyId) return cfg;
    const names = companies.map((c) => `${String(c.name)} (${prefix(c)}, ${String(c.id)})`).join('; ') || 'none visible to this key';
    throw new Error(`set PAPERCLIP_COMPANY_ID or PAPERCLIP_COMPANY_SLUG to choose a company: ${names}`);
  }
  return { ...cfg, companyId: String(hit.id), companySlug: cfg.companySlug || prefix(hit), companyName: typeof hit.name === 'string' ? hit.name : null };
}
