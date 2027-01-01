import pg from 'pg';
import { errorText, getLogger, watchPgPool } from './observability.js';
import { housekeeping, type RawRecord, type Transport } from './paperclip.js';
import { BRIEF_PREFIX, DRAFT_KEY } from './shape.js';

/**
 * Read side straight from Paperclip's Postgres. Each query returns rows
 * shaped like the REST API's records (camelCase keys, ISO timestamps, jsonb
 * already parsed), so server/shape.ts is unaware of which transport ran.
 *
 * This is a read of upstream's private schema, not its API. The tables and
 * columns touched are listed in the README; reconcile them against
 * each Paperclip release bump out of cycle.
 */

export interface PgReads {
  listIssues: Transport['listIssues'];
  listComments: Transport['listComments'];
  listInteractions: Transport['listInteractions'];
  listDocuments: Transport['listDocuments'];
  listAgents: Transport['listAgents'];
  getIssue: Transport['getIssue'];
  getDocument: Transport['getDocument'];
  listRecentDocuments: Transport['listRecentDocuments'];
  listRecentFiles: Transport['listRecentFiles'];
  close(): Promise<void>;
}

const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** snake_case row -> camelCase record; Date -> ISO string; everything else as-is. */
export function rowToRecord(row: Record<string, unknown>): RawRecord {
  const out: RawRecord = {};
  for (const [k, v] of Object.entries(row)) out[camel(k)] = v instanceof Date ? v.toISOString() : v;
  return out;
}

export function createPgReads(url: string, companyId: string): PgReads {
  // A transaction-mode pool sits in front of this; keep our own pool small
  // and avoid prepared statements (pg's extended protocol without a name is
  // fine with pgbouncer).
  const { connectionString, ssl } = splitSsl(url);
  const pool = new pg.Pool({ connectionString, ssl, max: 3, idleTimeoutMillis: 30_000 });
  // An idle connection the pooler drops emits here; with no listener that
  // would take the process down. The next query opens a new connection.
  pool.on('error', (e) => getLogger('postgres').warn({ error: errorText(e) }, 'idle postgres connection lost'));
  watchPgPool(pool);
  const rows = async (sql: string, params: unknown[]): Promise<RawRecord[]> => {
    const res = await pool.query(sql, params);
    return res.rows.map(rowToRecord);
  };
  return {
    // The history only grows (routine cycles close thousands of tickets a
    // month), so every narrowing a caller asks for happens here, not in JS.
    listIssues: (statuses, filter = {}) =>
      rows(
        `SELECT * FROM issues
          WHERE company_id = $1 AND hidden_at IS NULL
            AND ($2::text[] IS NULL OR status = ANY($2))
            AND ($3::timestamptz IS NULL OR COALESCE(completed_at, cancelled_at, updated_at) >= $3)
            AND ($4::text IS NULL OR title = $4)
            AND ($5::text[] IS NULL OR id::text = ANY($5))
          ORDER BY updated_at DESC`,
        [companyId, statuses.length ? statuses : null, filter.closedSince ?? null, filter.title ?? null, filter.ids ?? null]
      ),
    listComments: (issueId) =>
      rows(`SELECT * FROM issue_comments WHERE issue_id = $1 AND deleted_at IS NULL ORDER BY created_at`, [issueId]),
    listInteractions: (issueId) =>
      rows(`SELECT * FROM issue_thread_interactions WHERE issue_id = $1 ORDER BY created_at`, [issueId]),
    listDocuments: (issueId) =>
      rows(
        `SELECT l.key, d.title, d.updated_at, d.id
           FROM issue_documents l JOIN documents d ON d.id = l.document_id
          WHERE l.issue_id = $1 ORDER BY l.key`,
        [issueId]
      ),
    listAgents: () => rows(`SELECT id, name, status, role, title, reports_to, capabilities FROM agents WHERE company_id = $1`, [companyId]),
    getIssue: async (issueId) =>
      (await rows(`SELECT * FROM issues WHERE company_id = $1 AND (id::text = $2 OR identifier = $2)`, [companyId, issueId]))[0] ?? null,
    // Bodies are read for two kinds of document only: a message ticket's
    // reply draft and the per-ticket briefs. Aliased to the API's names (body,
    // latestRevisionNumber) so the normalizers are transport-blind.
    getDocument: async (issueId, key) => {
      if (key !== DRAFT_KEY && !key.startsWith(BRIEF_PREFIX)) {
        throw new Error(`postgres read path serves only the ${DRAFT_KEY} and ${BRIEF_PREFIX}* document bodies`);
      }
      const found = await rows(
        `SELECT l.key, d.title, d.updated_at, d.id, d.latest_body AS body, d.latest_revision_number
           FROM issue_documents l JOIN documents d ON d.id = l.document_id
          WHERE l.issue_id = $1 AND l.key = $2`,
        [issueId, key]
      );
      return found[0] ?? null;
    },
    listRecentDocuments: (limit) =>
      rows(
        `SELECT l.key, d.title, d.updated_at, d.id, d.created_by_agent_id, d.updated_by_agent_id,
                i.id AS issue_id, i.identifier, i.title AS issue_title, i.status AS issue_status, i.assignee_agent_id
           FROM issue_documents l JOIN documents d ON d.id = l.document_id JOIN issues i ON i.id = l.issue_id
          WHERE i.company_id = $1 AND i.hidden_at IS NULL
            AND l.key <> ALL($2) AND NOT (l.key LIKE ANY($3))
          ORDER BY d.updated_at DESC LIMIT $4`,
        [companyId, housekeeping.keys, housekeeping.prefixes.map((p) => `${p}%`), limit]
      ),
    // Files agents attached, on any ticket, newest first.
    listRecentFiles: (limit) =>
      rows(
        `SELECT a.id, a.issue_comment_id, a.created_at, s.content_type, s.byte_size::int AS byte_size, s.original_filename, s.created_by_agent_id,
                i.id AS issue_id, i.identifier, i.title AS issue_title, i.status AS issue_status, i.origin_kind
           FROM issue_attachments a JOIN assets s ON s.id = a.asset_id JOIN issues i ON i.id = a.issue_id
          WHERE a.company_id = $1 AND i.hidden_at IS NULL AND s.created_by_agent_id IS NOT NULL
          ORDER BY a.created_at DESC LIMIT $2`,
        [companyId, limit]
      ),
    close: () => pool.end(),
  };
}

// DO managed Postgres presents a CA we do not pin; `sslmode=require` means
// encrypt-but-don't-verify. node-postgres reads sslmode out of the URL and
// lets it override an explicit `ssl` option (as full verification), so the
// parameter is stripped here and the intent passed explicitly.
export function splitSsl(url: string): { connectionString: string; ssl: pg.ConnectionConfig['ssl'] } {
  const u = new URL(url);
  const mode = u.searchParams.get('sslmode');
  u.searchParams.delete('sslmode');
  const ssl = mode === 'disable' ? undefined : mode === 'verify-full' || mode === 'verify-ca' ? true : { rejectUnauthorized: false };
  return { connectionString: u.toString(), ssl };
}
