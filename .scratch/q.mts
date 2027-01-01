import pg from 'pg';
const pool = new pg.Pool({ connectionString: process.env.PAPERCLIP_PG_URL, ssl: { rejectUnauthorized: false } });
const r = await pool.query("select table_name, string_agg(column_name, ',' order by ordinal_position) cols from information_schema.columns where table_name in ('issue_attachments','assets','issue_work_products') group by 1");
for (const x of r.rows) console.log(x.table_name, x.cols);
process.exit(0);
