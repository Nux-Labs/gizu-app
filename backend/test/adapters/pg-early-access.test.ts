import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import Fastify from "fastify";
import { PgEarlyAccess } from "../../src/adapters/postgres/pg-early-access.ts";
import { registerEarlyAccessRoutes } from "../../src/http/routes/early-access.routes.ts";
import { startSignupNotificationDispatcher } from "../../src/usecase/early-access/dispatch-notifications.ts";

test("PostgreSQL retains one signup with its original timestamp and merged preferences", {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const client = await pool.connect();
  const schema = `signup_test_${randomUUID().replaceAll("-", "")}`;
  const app = Fastify();
  try {
    await client.query("begin");
    await client.query(`create schema ${schema}`);
    await client.query(`set local search_path to ${schema}`);
    registerEarlyAccessRoutes(app, new PgEarlyAccess(client));
    const response = await app.inject({ method: "POST", url: "/v1/early-access", payload: {
      email: "  Tester@Example.com  ", investmentRange: "Under $500", platforms: ["Aave"],
    } });
    assert.equal(response.statusCode, 200);
    const before = await client.query("select * from early_access_signups");
    assert.equal(before.rows.length, 1);
    assert.equal(before.rows[0].email, "tester@example.com");
    assert.ok(before.rows[0].created_at instanceof Date);
    // A new adapter exercises the same row after the schema has already been created.
    await new PgEarlyAccess(client).add({ email: "TESTER@example.com" });
    await new PgEarlyAccess(client).add({ email: "tester@example.com", otherPlatform: "Another app" });
    const after = await client.query("select * from early_access_signups");
    assert.equal(after.rows.length, 1);
    assert.equal(after.rows[0].created_at.toISOString(), before.rows[0].created_at.toISOString());
    assert.deepEqual(after.rows[0].preferences, { investmentRange: "Under $500", platforms: ["Aave"], otherPlatform: "Another app" });
    const landing = { email: "TESTER@example.com", platform: "both", source: "landing-footer", consent: true, consentVersion: "2026-11-17" };
    for (let i = 0; i < 2; i++) {
      assert.equal((await app.inject({ method: "POST", url: "/v1/early-access", payload: landing })).statusCode, 200);
    }
    const final = await client.query("select * from early_access_signups");
    assert.equal(final.rows.length, 1);
    assert.equal(final.rows[0].preferences.platform, "both");
    assert.equal(final.rows[0].preferences.consent, true);
    assert.ok(Number.isFinite(Date.parse(final.rows[0].preferences.consentRecordedAt)));
    assert.equal(final.rows[0].preferences.investmentRange, "Under $500");
    assert.equal(final.rows[0].created_at.toISOString(), before.rows[0].created_at.toISOString());
  } finally {
    await app.close();
    await client.query("rollback");
    client.release();
    await pool.end();
  }
});

test("first-time landing signups enqueue atomically and channels recover independently", {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  const schema = `notification_test_${randomUUID().replaceAll("-", "")}`;
  const adminPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
  const app = Fastify();
  try {
    await adminPool.query(`create schema ${schema}`);
    const legacy = new PgEarlyAccess(pool);
    await legacy.add({ email: "existing@example.com", source: "landing-ios", platform: "ios", consent: true, consentVersion: "2026-11-17" });
    const store = new PgEarlyAccess(pool, ["email", "telegram"]);
    const otherWorker = new PgEarlyAccess(pool, ["email", "telegram"]);
    registerEarlyAccessRoutes(app, store);

    const signup = (email: string, source: "landing-hero" | "landing-footer" | "landing-ios" | "landing-android") => app.inject({
      method: "POST", url: "/v1/early-access", payload: {
        email, source, consent: true, consentVersion: "2026-11-17",
        ...(source === "landing-ios" && { platform: "ios" }),
        ...(source === "landing-android" && { platform: "android" }),
      },
    });
    const signups = await Promise.all([
      signup("  IOS@example.com  ", "landing-ios"),
      signup("ios@example.com", "landing-ios"),
      signup("android@example.com", "landing-android"),
      signup("hero@example.com", "landing-hero"),
      signup("footer@example.com", "landing-footer"),
      signup("existing@example.com", "landing-footer"),
      app.inject({ method: "POST", url: "/v1/early-access", payload: { email: "legacy@example.com" } }),
    ]);
    assert.ok(signups.every((response) => response.statusCode === 200));
    assert.equal((await signup("ios@example.com", "landing-footer")).statusCode, 200);
    const queued = await pool.query(`select email, source, array_agg(channel order by channel) as channels
      from early_access_notifications group by email, source order by email`);
    assert.deepEqual(queued.rows, [
      { email: "android@example.com", source: "landing-android", channels: ["email", "telegram"] },
      { email: "footer@example.com", source: "landing-footer", channels: ["email", "telegram"] },
      { email: "hero@example.com", source: "landing-hero", channels: ["email", "telegram"] },
      { email: "ios@example.com", source: "landing-ios", channels: ["email", "telegram"] },
    ]);

    const [first, second] = await Promise.all([store.claimNotification(60), otherWorker.claimNotification(60)]);
    assert.ok(first && second);
    assert.notEqual(first.id, second.id);
    assert.ok(await store.finishNotification(first, { messageId: "provider-1" }));
    await pool.query("update early_access_notifications set available_at = '-infinity' where id = $1", [second.id]);
    const reclaimed = await store.claimNotification(60);
    assert.equal(reclaimed?.id, second.id);
    assert.ok(reclaimed);
    assert.equal(reclaimed.attempts, 2);
    assert.equal(await otherWorker.finishNotification(second, { messageId: "expired-claim" }), false);
    assert.ok(await store.finishNotification(reclaimed, { errorCode: "TEMPORARY", retryInSeconds: 60 }));

    const errors: object[] = [];
    let complete: () => void;
    const drained = new Promise<void>((resolve) => { complete = resolve; });
    const stop = startSignupNotificationDispatcher({
      async claimNotification(lease) {
        const claimed = await store.claimNotification(lease);
        if (!claimed) complete();
        return claimed;
      },
      finishNotification: store.finishNotification.bind(store),
    }, {
      email: async () => ({ messageId: "email-ok" }),
      telegram: async () => ({ errorCode: "TELEGRAM_403" }),
    }, { error: (fields: object) => { errors.push(fields); } });
    try {
      await Promise.race([drained, new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("dispatcher did not drain the queue")), 3000).unref();
      })]);
    } finally {
      await stop();
    }
    const deliveries = await pool.query(`select provider_message_id, last_error, available_at
      from early_access_notifications`);
    assert.equal(deliveries.rows.filter((row) => row.provider_message_id).length > 1, true);
    assert.equal(deliveries.rows.filter((row) => row.last_error === "TEMPORARY" && row.available_at).length, 1);
    assert.equal(deliveries.rows.filter((row) => row.last_error === "TELEGRAM_403" && !row.available_at).length, errors.length);
    assert.ok(errors.length > 0);
    assert.ok(errors.every((error) => !JSON.stringify(error).includes("@example.com")));

    const telegramOnlyApp = Fastify();
    try {
      registerEarlyAccessRoutes(telegramOnlyApp, new PgEarlyAccess(pool, ["telegram"]));
      const payload = { email: "telegram-only@example.com", source: "landing-hero", consent: true, consentVersion: "2026-11-17" };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await telegramOnlyApp.inject({ method: "POST", url: "/v1/early-access", payload });
        assert.equal(response.statusCode, 200);
      }
      const jobs = await pool.query("select channel from early_access_notifications where email = $1", [payload.email]);
      assert.deepEqual(jobs.rows, [{ channel: "telegram" }]);
    } finally {
      await telegramOnlyApp.close();
    }

    await pool.query(`alter table early_access_notifications add constraint reject_hero
      check (source <> 'landing-hero') not valid`);
    assert.equal((await signup("rollback@example.com", "landing-hero")).statusCode, 503);
    const rolledBack = await pool.query("select email from early_access_signups where email = 'rollback@example.com'");
    assert.equal(rolledBack.rowCount, 0);
  } finally {
    await app.close();
    await pool.end();
    await adminPool.query(`drop schema if exists ${schema} cascade`);
    await adminPool.end();
  }
});
