import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { PgVaultReturnArchive } from "../../src/adapters/postgres/pg-vault-return-archive.ts";

test(
  "Postgres admits one successor per return candidate and one idempotent winner per exit",
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const archive = new PgVaultReturnArchive(pool),
      key = randomUUID();
    try {
      const first = {
        revision: 3,
        previous: 0,
        terms: "first",
        scope: "scope",
        envelope: "encrypted-first",
      };
      await archive.append(key, first);
      const next = [4, 5].map((revision) => ({
        ...first,
        previous: 3,
        revision,
        terms: "terms-" + revision,
      }));
      const race = await Promise.allSettled(
        next.map((candidate) => archive.append(key, candidate)),
      );
      assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
      assert.deepEqual(await archive.candidate(key, 3), first);
      const head = await archive.candidate(key);
      assert.ok(head && head.revision > 3);
      await archive.claimWinner(key, 3, "winner");
      await archive.claimWinner(key, 3, "winner");
      await assert.rejects(archive.claimWinner(key, head.revision, "other"));
    } finally {
      try {
        await pool.query(
          "delete from earn_v3_return_winners where exit_key=$1",
          [key],
        );
        await pool.query(
          "delete from earn_v3_return_candidates where exit_key=$1",
          [key],
        );
      } finally {
        await pool.end();
      }
    }
  },
);
