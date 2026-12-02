import type { Pool } from "pg";
import type { EarnRegistryRevisionStore } from "../../domain/earn-vaults.ts";

/** A release revision is permanent and maps to exactly one canonical body.
 * One upsert serializes concurrent replicas without a read/write race. */
export class PgEarnRegistryRevisions implements EarnRegistryRevisionStore {
  private ready?: Promise<void>;
  constructor(private readonly pool: Pick<Pool, "query">) {}
  async observe(
    signer: string,
    revision: string,
    bodyHash: string,
  ): Promise<boolean> {
    this.ready ??= this.pool
      .query(
        `create table if not exists earn_registry_revisions (
      signer text primary key check(signer ~ '^0x[0-9a-f]{40}$'),
      revision numeric(20,0) not null check(revision >= 0),
      body_hash text not null check(body_hash ~ '^0x[0-9a-f]{64}$')
    )`,
      )
      .then(() => {})
      .catch((error) => {
        this.ready = undefined;
        throw error;
      });
    await this.ready;
    const result = await this.pool.query(
      `insert into earn_registry_revisions(signer,revision,body_hash)
      values ($1,$2::numeric,$3) on conflict(signer) do update
      set revision=excluded.revision,body_hash=excluded.body_hash
      where earn_registry_revisions.revision < excluded.revision
        or (earn_registry_revisions.revision=excluded.revision and earn_registry_revisions.body_hash=excluded.body_hash)
      returning signer`,
      [signer, revision, bodyHash],
    );
    return result.rowCount === 1;
  }
}
