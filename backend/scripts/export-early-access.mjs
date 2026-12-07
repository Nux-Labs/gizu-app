import { open, unlink } from 'node:fs/promises';
import pg from 'pg';
import { csvCell } from '../src/http/csv.ts';
import { exportSignups } from '../src/adapters/postgres/early-access-csv.ts';

export { csvCell, exportSignups };

async function main() {
  const path = process.argv[2];
  if (!path || !process.env.DATABASE_URL) {
    console.error('Usage: DATABASE_URL=<operator connection> npm run signups:export -- /private/path/signups.csv');
    process.exitCode = 1;
    return;
  }
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 5000, statement_timeout: 30000 });
  let file;
  let client;
  try {
    client = await pool.connect();
    file = await open(path, 'wx', 0o600);
    const count = await exportSignups(client, file);
    console.error(`Exported ${count} signups.`);
  } catch {
    if (file) await unlink(path).catch(() => {});
    console.error('Export failed. Check database access, table availability and a new writable output path.');
    process.exitCode = 1;
  } finally {
    await file?.close();
    client?.release();
    await pool.end();
  }
}

if (import.meta.url === new URL(process.argv[1], 'file:').href) await main();
