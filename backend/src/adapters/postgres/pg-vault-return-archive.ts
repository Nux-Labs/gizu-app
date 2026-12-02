import { createHash } from "node:crypto";
import type { Pool } from "pg";
import {
  canonicalJson,
  signedEarnRegistrySchema,
  type VaultRefV1,
} from "../../domain/earn-vaults.ts";

export type ReturnCandidate = {
  revision: number;
  previous: number;
  terms: string;
  scope: string;
  envelope: string;
};
export interface VaultReturnArchive {
  candidate(
    key: string,
    revision?: number,
  ): Promise<ReturnCandidate | undefined>;
  append(key: string, candidate: ReturnCandidate): Promise<ReturnCandidate>;
  claimWinner(key: string, revision: number, txDigest: string): Promise<void>;
  putManifest(manifest: string, ref?: VaultRefV1): Promise<string>;
  manifest(digest: string): Promise<string>;
}
export function manifestDigest(canonical: string) {
  return createHash("sha256").update(canonical).digest("hex");
}
/** Immutable candidates. UNIQUE(exit, previous) allows exactly one successor per
 * observed head. Nothing is published to the native client before this commit. */
export class PgVaultReturnArchive implements VaultReturnArchive {
  private ready?: Promise<void>;
  constructor(private readonly pool: Pick<Pool, "query">) {}
  private schema() {
    this.ready ??= this.pool
      .query(
        `create table if not exists earn_v3_return_candidates (
      exit_key text not null, revision integer not null, previous integer not null check(previous >= 0 and revision > previous),
      terms text not null, scope text not null, envelope text not null, primary key(exit_key,revision), unique(exit_key,previous));
      create table if not exists earn_v3_return_winners (exit_key text primary key,revision integer not null,tx_digest text not null,
        foreign key(exit_key,revision) references earn_v3_return_candidates(exit_key,revision));
      create table if not exists earn_v3_signed_manifests (digest text primary key, manifest text not null)`,
      )
      .then(() => {})
      .catch((e) => {
        this.ready = undefined;
        throw e;
      });
    return this.ready;
  }
  async candidate(key: string, revision?: number) {
    await this.schema();
    const result = await this.pool.query<ReturnCandidate>(
      `select revision,previous,terms,scope,envelope from earn_v3_return_candidates
      where exit_key=$1 and ($2::integer is null or revision=$2) order by revision desc limit 1`,
      [key, revision ?? null],
    );
    return result.rows[0];
  }
  async append(key: string, c: ReturnCandidate) {
    await this.schema();
    await this.pool.query(
      `insert into earn_v3_return_candidates(exit_key,revision,previous,terms,scope,envelope)
      values($1,$2,$3,$4,$5,$6) on conflict do nothing`,
      [key, c.revision, c.previous, c.terms, c.scope, c.envelope],
    );
    const saved = await this.candidate(key, c.revision);
    if (
      !saved ||
      saved.terms !== c.terms ||
      saved.scope !== c.scope ||
      saved.previous !== c.previous
    )
      throw Error("Concurrent return revision");
    return saved;
  }
  async claimWinner(key: string, revision: number, txDigest: string) {
    await this.schema();
    const result = await this.pool.query(
      `insert into earn_v3_return_winners(exit_key,revision,tx_digest) values($1,$2,$3)
      on conflict(exit_key) do update set tx_digest=excluded.tx_digest where
      earn_v3_return_winners.revision=excluded.revision and earn_v3_return_winners.tx_digest=excluded.tx_digest returning exit_key`,
      [key, revision, txDigest],
    );
    if (result.rowCount !== 1)
      throw Error("Another return candidate already settled");
  }
  async putManifest(raw: string, ref?: VaultRefV1) {
    const signed = signedEarnRegistrySchema.parse(JSON.parse(raw));
    if (
      ref &&
      (signed.body.revision !== ref.registryRevision ||
        !signed.body.entries.some(
          (row) =>
            row.descriptor.vaultId === ref.vaultId &&
            row.descriptor.descriptorHash === ref.descriptorHash,
        ))
    )
      throw Error("Original vault manifest required");
    const canonical = canonicalJson(signed),
      digest = manifestDigest(canonical);
    await this.schema();
    await this.pool.query(
      "insert into earn_v3_signed_manifests(digest,manifest) values($1,$2) on conflict do nothing",
      [digest, canonical],
    );
    return digest;
  }
  async manifest(digest: string) {
    await this.schema();
    const value = (
      await this.pool.query<{ manifest: string }>(
        "select manifest from earn_v3_signed_manifests where digest=$1",
        [digest],
      )
    ).rows[0]?.manifest;
    if (!value || manifestDigest(value) !== digest)
      throw Error("Historical registry integrity check failed");
    return value;
  }
}
