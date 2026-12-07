import type { Pool } from "pg";
import { exportSignups } from "./early-access-csv.ts";

type ExportRequest = { updateId: number; operatorId: string; groupId: string };
type ExportJob = ExportRequest & { attempts: number };

const maxCsvBytes = 4 * 1024 * 1024;

export class PgTelegramSignupExports {
  private schemaReady?: Promise<void>;

  constructor(private readonly pool: Pool) {}

  async enqueue({ updateId, operatorId, groupId }: ExportRequest): Promise<void> {
    await this.ensureSchema();
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock(hashtext('gizu.telegram.export.operator'), hashtext($1))", [operatorId]);
      await client.query(`
        with decision as (
          select not exists (
            select 1 from telegram_signup_exports
            where operator_id = $2 and accepted and requested_at > clock_timestamp() - interval '1 minute'
          ) as accepted
        )
        insert into telegram_signup_exports (update_id, operator_id, group_id, accepted, available_at)
        select $1, $2, $3, accepted, case when accepted then clock_timestamp() end from decision
        on conflict (update_id) do nothing`, [updateId, operatorId, groupId]);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  async claim(): Promise<ExportJob | undefined> {
    await this.ensureSchema();
    const { rows } = await this.pool.query<ExportJob>(`
      update telegram_signup_exports set available_at = now() + interval '60 seconds', attempts = attempts + 1
      where update_id = (
        select update_id from telegram_signup_exports where available_at <= now()
        order by available_at, update_id limit 1 for update skip locked
      )
      returning update_id::double precision as "updateId", operator_id as "operatorId",
        group_id as "groupId", attempts`);
    return rows[0];
  }

  async close(job: ExportJob): Promise<boolean> {
    const { rowCount } = await this.pool.query(`
      update telegram_signup_exports set available_at = null
      where update_id = $1 and attempts = $2 and available_at is not null`, [job.updateId, job.attempts]);
    return rowCount === 1;
  }

  async read(): Promise<{ count: number; csv: Buffer } | "oversized"> {
    const client = await this.pool.connect();
    const chunks: Buffer[] = [];
    let bytes = 0;
    const deadline = Date.now() + 8_000;
    try {
      const count = await exportSignups(client, {
        async writeFile(chunk) {
          if (Date.now() > deadline) throw new Error("Telegram signup export exceeded time limit");
          bytes += Buffer.byteLength(chunk);
          if (bytes > maxCsvBytes) throw new ExportTooLarge();
          chunks.push(Buffer.from(chunk));
        },
      }, ["email", "created_at", "source", "platform"]);
      return { count, csv: Buffer.concat(chunks, bytes) };
    } catch (error) {
      if (error instanceof ExportTooLarge) return "oversized";
      throw error;
    } finally {
      client.release();
    }
  }

  private ensureSchema(): Promise<void> {
    this.schemaReady ??= this.pool.query(`
      do $$ begin
        perform pg_advisory_xact_lock(hashtext('gizu.telegram.exports.schema'));
        create table if not exists telegram_signup_exports (
          update_id bigint primary key,
          operator_id text not null,
          group_id text not null,
          requested_at timestamptz not null default clock_timestamp(),
          accepted boolean not null,
          available_at timestamptz,
          attempts integer not null default 0
        );
        create index if not exists telegram_signup_exports_ready_idx
          on telegram_signup_exports (available_at, update_id) where available_at is not null;
        create index if not exists telegram_signup_exports_operator_idx
          on telegram_signup_exports (operator_id, requested_at) where accepted;
      end; $$`).then(() => {}).catch((error: unknown) => {
      this.schemaReady = undefined;
      throw error;
    });
    return this.schemaReady;
  }
}

class ExportTooLarge extends Error {}
