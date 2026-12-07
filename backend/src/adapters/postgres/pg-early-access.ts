import type { Pool } from "pg";
import type {
  EarlyAccess,
  EarlyAccessReader,
  EarlyAccessRecord,
  EarlyAccessSignup,
  SignupNotificationChannel,
  SignupNotificationJob,
  SignupNotificationResult,
  SignupNotificationStore,
} from "../../ports/early-access.port.ts";

export class PgEarlyAccess implements EarlyAccess, EarlyAccessReader, SignupNotificationStore {
  private schemaReady: Promise<void> | undefined;

  constructor(
    private readonly pool: Pick<Pool, "query">,
    private readonly channels: readonly SignupNotificationChannel[] = [],
  ) {}

  async add({ email, ...preferences }: EarlyAccessSignup): Promise<void> {
    await this.ensureSchema();
    const normalizedEmail = email.trim().toLowerCase();
    const serialized = JSON.stringify(preferences);
    if (this.channels.length && preferences.source && preferences.consent && preferences.consentVersion) {
      const inserted = await this.pool.query(
        `with signup as (
           insert into early_access_signups (email, preferences)
           values ($1, $2::jsonb) on conflict (email) do nothing
           returning email, created_at
         )
         insert into early_access_notifications (email, channel, source, created_at)
         select signup.email, channel, $3, signup.created_at
         from signup cross join unnest($4::text[]) as channel`,
        [normalizedEmail, serialized, preferences.source, this.channels],
      );
      if (inserted.rowCount) return;
    }
    // A separate statement sees a committed signup that won a concurrent insert.
    await this.pool.query(
      `insert into early_access_signups (email, preferences)
       values ($1, $2::jsonb)
       on conflict (email) do update
       set preferences = early_access_signups.preferences || excluded.preferences`,
      [normalizedEmail, serialized],
    );
  }

  async claimNotification(leaseSeconds: number): Promise<SignupNotificationJob | undefined> {
    if (this.channels.length === 0) return;
    await this.ensureSchema();
    const { rows } = await this.pool.query<SignupNotificationJob>(
      `update early_access_notifications
       set available_at = now() + $2 * interval '1 second', attempts = attempts + 1
       where id = (
         select id from early_access_notifications
         where available_at <= now() and channel = any($1::text[])
         order by available_at, id
         limit 1 for update skip locked
       )
       returning id::text, channel, email, source, created_at as "createdAt", attempts`,
      [this.channels, leaseSeconds],
    );
    return rows[0];
  }

  async finishNotification(job: SignupNotificationJob, result: SignupNotificationResult): Promise<boolean> {
    const failure = "errorCode" in result ? result : undefined;
    const { rowCount } = await this.pool.query(
      `update early_access_notifications
       set available_at = now() + $3 * interval '1 second',
           provider_message_id = $4, last_error = $5
       where id = $1 and attempts = $2 and available_at is not null`,
      [job.id, job.attempts, failure?.retryInSeconds ?? null,
        "messageId" in result ? result.messageId : null, failure?.errorCode ?? null],
    );
    return rowCount === 1;
  }

  async list(): Promise<EarlyAccessRecord[]> {
    await this.ensureSchema();
    const { rows } = await this.pool.query<{
      email: string;
      created_at: Date;
      platform: string | null;
      source: string | null;
      consent: boolean;
      consent_recorded_at: string | null;
    }>(
      `select email, created_at,
         preferences->>'platform' as platform,
         preferences->>'source' as source,
         coalesce((preferences->>'consent')::boolean, false) as consent,
         preferences->>'consentRecordedAt' as consent_recorded_at
       from early_access_signups
       order by created_at desc, email`,
    );
    return rows.map((row) => ({
      email: row.email,
      createdAt: row.created_at,
      platform: row.platform,
      source: row.source,
      consent: row.consent,
      consentRecordedAt: row.consent_recorded_at,
    }));
  }

  private ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = this.pool.query(`
        do $$ begin
          perform pg_advisory_xact_lock(hashtext('gizu.early-access.schema'));
          create table if not exists early_access_signups (
            email text primary key,
            preferences jsonb not null default '{}'::jsonb,
            created_at timestamptz not null default now()
          );
          ${this.channels.length ? `
            create table if not exists early_access_notifications (
              id bigint generated always as identity primary key,
              email text not null references early_access_signups(email) on delete cascade,
              channel text not null check (channel in ('email', 'telegram')),
              source text not null,
              created_at timestamptz not null,
              available_at timestamptz default now(),
              attempts integer not null default 0,
              provider_message_id text,
              last_error text,
              unique (email, channel)
            );
            create index if not exists early_access_notifications_available_idx
              on early_access_notifications (available_at, id) where available_at is not null;
          ` : ""}
        end; $$
      `).then(() => {}).catch((error: unknown) => {
        this.schemaReady = undefined;
        throw error;
      });
    }
    return this.schemaReady;
  }
}
