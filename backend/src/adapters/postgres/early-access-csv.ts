import type { PoolClient } from "pg";
import { csvCell } from "../../http/csv.ts";

const columns = ["email", "created_at", "platform", "source", "consent", "consent_version", "consent_recorded_at"] as const;

export async function exportSignups(
  client: Pick<PoolClient, "query">,
  output: { writeFile(chunk: string): Promise<void> },
  fields: readonly (typeof columns)[number][] = columns,
): Promise<number> {
  await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query(`DECLARE signups NO SCROLL CURSOR FOR
      SELECT email, created_at, preferences->>'platform' AS platform,
        preferences->>'source' AS source, preferences->>'consent' AS consent,
        preferences->>'consentVersion' AS consent_version,
        preferences->>'consentRecordedAt' AS consent_recorded_at
      FROM early_access_signups ORDER BY created_at, email`);
    await output.writeFile(fields.join(",") + "\r\n");
    let count = 0;
    for (;;) {
      const { rows } = await client.query<Record<(typeof columns)[number], unknown>>("FETCH FORWARD 1000 FROM signups");
      if (!rows.length) break;
      await output.writeFile(rows.map((row) => fields.map((key) => {
        const value = row[key];
        return csvCell(value instanceof Date ? value.toISOString() : value);
      }).join(",")).join("\r\n") + "\r\n");
      count += rows.length;
    }
    await client.query("COMMIT");
    return count;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
