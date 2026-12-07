import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { registerTelegramWebhook } from "../../src/http/routes/telegram-webhook.routes.ts";

test("only authenticated commands from identifiable people in the configured group are queued", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const accepted: unknown[] = [];
  const config = { secret: "test-secret", groupId: "-100123", botUsername: "TestBot" };
  const acknowledgements: string[] = [];
  registerTelegramWebhook(app, {
    async enqueue(job) { accepted.push(job); return true; },
    async release() {},
  }, config, async (group, text) => {
    assert.equal(group, config.groupId);
    acknowledgements.push(text);
  });
  const message = { text: "/signups", chat: { id: -100123, type: "supergroup" }, from: { id: 501, is_bot: false } };
  const send = (payload: unknown, secret = config.secret) => app.inject({
    method: "POST", url: "/v1/telegram/webhook", payload: JSON.stringify(payload),
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
  });
  assert.equal((await send({ update_id: 1, message }, "fake-secret")).statusCode, 401);
  assert.equal((await send({ update_id: 1, edited_message: message })).statusCode, 200);
  for (const invalid of [
    { ...message, chat: { id: -100124, type: "supergroup" } },
    { ...message, chat: { id: 501, type: "private" } },
    { ...message, from: { id: 501, is_bot: true } },
    { ...message, sender_chat: { id: -100123 } },
    { ...message, text: "/signups@OtherBot" },
    { ...message, text: "/signups extra" },
  ]) assert.equal((await send({ update_id: 1, message: invalid })).statusCode, 200);
  assert.deepEqual(accepted, []);
  assert.deepEqual(acknowledgements, []);
  assert.equal((await send({ update_id: 1, message })).statusCode, 200);
  assert.equal((await send({ update_id: 2, message: { ...message, text: "/signups@TestBot", from: { id: 502, is_bot: false } } })).statusCode, 200);
  assert.deepEqual(accepted, [
    { updateId: 1, groupId: "-100123", operatorId: "501" },
    { updateId: 2, groupId: "-100123", operatorId: "502" },
  ]);
  assert.equal(acknowledgements.length, 2);
});

test("one failed group acknowledgement releases the export, while duplicate and cooldown updates stay silent", async (t) => {
  const logs: string[] = [];
  const app = Fastify({ logger: { stream: { write(line: string) { logs.push(line); } } } });
  t.after(() => app.close());
  const seen = new Set<number>();
  const events: string[] = [];
  registerTelegramWebhook(app, {
    async enqueue({ updateId }) {
      if (seen.has(updateId) || updateId === 2) return false;
      seen.add(updateId);
      events.push("queued");
      return true;
    },
    async release(id) { events.push(`released:${id}`); },
  }, { secret: "test-secret", groupId: "-100123", botUsername: "TestBot" },
  async () => { events.push("ack"); throw new Error("Telegram timeout"); });
  for (const update_id of [1, 1, 2]) {
    const response = await app.inject({
      method: "POST", url: "/v1/telegram/webhook", headers: { "x-telegram-bot-api-secret-token": "test-secret" },
      payload: { update_id, message: { text: "/signups", chat: { id: -100123, type: "group" }, from: { id: 501, is_bot: false } } },
    });
    assert.equal(response.statusCode, 200);
  }
  assert.deepEqual(events, ["queued", "ack", "released:1"]);
  assert.equal(logs.filter((line) => line.includes("TELEGRAM_SIGNUP_ACK_FAILED")).length, 1);
  assert.ok(logs.every((line) => !line.includes("Telegram timeout")));
});
