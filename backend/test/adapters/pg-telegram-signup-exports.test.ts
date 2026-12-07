import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Api, GrammyError, InputFile } from "grammy";
import { Pool } from "pg";
import { PgEarlyAccess } from "../../src/adapters/postgres/pg-early-access.ts";
import { PgTelegramSignupExports } from "../../src/adapters/postgres/pg-telegram-signup-exports.ts";
import { dispatchTelegramSignupExport } from "../../src/usecase/early-access/dispatch-telegram-exports.ts";

test("Telegram signup jobs deduplicate updates and rate-limit operators across workers", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const schema = `telegram_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
  try {
    await admin.query(`create schema ${schema}`);
    const signups = new PgEarlyAccess(pool);
    await signups.add({ email: "legacy@example.com", investmentRange: "private survey field" });
    await signups.add({ email: "=new@example.com", platform: "ios", source: "landing-ios" });
    await pool.query("update early_access_signups set created_at = '2025-01-01' where email = 'legacy@example.com'");
    const exports = new PgTelegramSignupExports(pool);
    const other = new PgTelegramSignupExports(pool);
    const request = { updateId: 10, operatorId: "501", groupId: "-100123" };
    assert.equal(await exports.enqueue(request), true);
    assert.deepEqual(await Promise.all([
      other.enqueue(request), exports.enqueue({ ...request, updateId: 11 }), other.enqueue({ ...request, updateId: 12 }),
    ]), [false, false, false]);
    assert.equal(await other.claim(), undefined);
    await exports.release(request.updateId);
    const claims = (await Promise.all([exports.claim(), other.claim()])).filter((value) => value !== undefined);
    assert.equal(claims.length, 1);
    const job = claims[0]!;
    assert.equal(job.updateId, 10);
    assert.equal(await other.close(job), true);
    assert.equal(await exports.close(job), false);
    await pool.query("update telegram_signup_exports set requested_at = now() - interval '2 minutes'");
    await other.enqueue({ ...request, updateId: 11 });
    assert.equal(await exports.claim(), undefined);
    assert.equal(await other.enqueue({ ...request, updateId: 13 }), true);
    // Simulate a webhook interrupted before release. The initial hold still ends.
    await pool.query("update telegram_signup_exports set available_at = '-infinity' where update_id = 13");
    const lease = await exports.claim();
    assert.ok(lease);
    assert.equal(lease.updateId, 13);
    await pool.query("update telegram_signup_exports set available_at = '-infinity' where update_id = 13");
    const recovered = await other.claim();
    assert.ok(recovered);
    assert.equal(recovered.attempts, lease.attempts + 1);
    assert.equal(await exports.close(lease), false);
    assert.equal(await other.close(recovered), true);
    const result = await exports.read();
    assert.notEqual(result, "oversized");
    if (result === "oversized") throw new Error("unexpected size");
    assert.equal(result.count, 2);
    const [header, legacy, ios] = result.csv.toString().split("\r\n");
    assert.equal(header, "email,created_at,source,platform");
    assert.match(legacy ?? "", /^"legacy@example\.com","2025-01-01T00:00:00\.000Z","",""$/);
    assert.match(ios ?? "", /^"'=new@example\.com",.*,"landing-ios","ios"$/);
    await pool.query(`insert into early_access_signups (email)
      select repeat('x', 220) || n || '@example.com' from generate_series(1, 20000) as n`);
    assert.equal(await exports.read(), "oversized");
  } finally {
    await pool.end();
    await admin.query(`drop schema if exists ${schema} cascade`);
    await admin.end();
  }
});

test("PostgreSQL expires old exports and purges only terminal records older than seven days", {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = `telegram_retention_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
  try {
    await admin.query(`create schema ${schema}`);
    // Start with the schema from the previous release to exercise the in-place upgrade.
    await pool.query(`create table telegram_signup_exports (
      update_id bigint primary key, operator_id text not null, group_id text not null,
      requested_at timestamptz not null default clock_timestamp(), accepted boolean not null,
      available_at timestamptz, attempts integer not null default 0
    )`);
    const exports = new PgTelegramSignupExports(pool);
    const request = { updateId: 20, operatorId: "501", groupId: "-100123" };
    assert.equal(await exports.enqueue(request), true);
    await exports.release(20);
    await pool.query("update telegram_signup_exports set requested_at = clock_timestamp() - interval '10 minutes' where update_id = 20");
    const expired = await exports.claim();
    assert.ok(expired?.expired);
    assert.equal(await exports.close(expired), false);
    assert.equal(await exports.claim(), undefined);

    assert.equal(await exports.enqueue({ ...request, updateId: 21 }), true);
    await exports.release(21);
    const fresh = await exports.claim();
    assert.ok(fresh && !fresh.expired);
    await pool.query("update telegram_signup_exports set requested_at = clock_timestamp() - interval '10 minutes' where update_id = 21");
    assert.equal(await exports.close(fresh), false);
    assert.equal(await exports.claim(), undefined);

    await pool.query(`insert into telegram_signup_exports
      (update_id, operator_id, group_id, requested_at, accepted, available_at, finished_at) values
      (30, '501', '-100123', now() - interval '8 days', true, null, now() - interval '8 days'),
      (31, '501', '-100123', now() - interval '8 days', true, null, null),
      (32, '501', '-100123', now() - interval '8 days', true, null, now() - interval '6 days'),
      (33, '501', '-100123', now() - interval '8 days', true, now() + interval '1 minute', null)`);
    await exports.purgeFinished();
    const { rows } = await pool.query("select update_id::int as id from telegram_signup_exports order by id");
    assert.deepEqual(rows.map(({ id }) => id), [20, 21, 32, 33]);
  } finally {
    await pool.end();
    await admin.query(`drop schema if exists ${schema} cascade`);
    await admin.end();
  }
});

test("signup exports go only to the operator and send only a setup prompt to the group if DMs are closed", async (t) => {
  const api = new Api("test-token");
  let blockDm = false;
  let membership = { status: "member", is_member: true };
  let lookupFails = false;
  const getChatMember = t.mock.method(api, "getChatMember", async (chat: string, userId: number) => {
    assert.equal(chat, "-100123");
    assert.equal(userId, 501);
    if (lookupFails) throw new Error("membership unavailable");
    return membership;
  });
  const sendDocument = t.mock.method(api, "sendDocument", async (chat: string, file: InputFile, options: { caption: string; protect_content: boolean }) => {
    assert.equal(chat, "501");
    assert.ok(file instanceof InputFile);
    assert.deepEqual(options, { caption: "2 signups", protect_content: true });
    if (blockDm) throw new GrammyError("DM blocked", { ok: false, error_code: 403, description: "forbidden" }, "sendDocument", {});
  });
  const sendMessage = t.mock.method(api, "sendMessage", async (chat: string, message: string) => {
    assert.equal(chat, "-100123");
    assert.match(message, /tap Start/);
  });
  const store = {
    claim: async () => ({ updateId: 10, operatorId: "501", groupId: "-100123", attempts: 1, expired: false }),
    read: async () => ({ count: 2, csv: Buffer.from("email\r\n") }),
    close: async () => true,
  };
  const access = { groupId: "-100123", botUsername: "TestBot" };
  const log = { info() {}, error() {} };
  await dispatchTelegramSignupExport({ ...store, read: async () => assert.fail("wrong group's job must not read signups") },
    api, { ...access, groupId: "-100124" }, log);
  await dispatchTelegramSignupExport({ ...store, claim: async () => ({ ...await store.claim(), expired: true }),
    read: async () => assert.fail("expired job must not read signups") }, api, access, log);
  assert.equal(getChatMember.mock.callCount(), 0);
  await dispatchTelegramSignupExport({ ...store, close: async () => false }, api, access, log);
  membership = { status: "left", is_member: false };
  await dispatchTelegramSignupExport(store, api, access, log);
  membership = { status: "restricted", is_member: false };
  await dispatchTelegramSignupExport(store, api, access, log);
  lookupFails = true;
  await dispatchTelegramSignupExport({ ...store, close: async () => assert.fail("a failed lookup must permit a retry") }, api, access, log);
  assert.equal(sendDocument.mock.callCount(), 0);
  assert.equal(sendMessage.mock.callCount(), 0);
  lookupFails = false;
  membership = { status: "restricted", is_member: true };
  await dispatchTelegramSignupExport(store, api, access, log);
  assert.equal(sendDocument.mock.callCount(), 1);
  assert.equal(sendMessage.mock.callCount(), 0);
  membership = { status: "member", is_member: true };
  blockDm = true;
  await dispatchTelegramSignupExport(store, api, access, log);
  assert.equal(sendMessage.mock.callCount(), 1);
});
