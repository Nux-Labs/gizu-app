import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { registerTelegramWebhook } from "../../src/http/routes/telegram-webhook.routes.ts";

test("only authenticated commands from the configured group and operator are queued", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const accepted: unknown[] = [];
  const config = { secret: "test-secret", groupId: "-100123", operatorIds: new Set(["501"]), botUsername: "TestBot" };
  registerTelegramWebhook(app, { async enqueue(job) { accepted.push(job); } }, config);
  const message = { text: "/signups", chat: { id: -100123, type: "supergroup" }, from: { id: 501, is_bot: false } };
  const send = (payload: unknown, secret = config.secret) => app.inject({
    method: "POST", url: "/v1/telegram/webhook", payload: JSON.stringify(payload),
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
  });
  assert.equal((await send({ update_id: 1, message }, "fake-secret")).statusCode, 401);
  assert.equal((await send({ update_id: 1, edited_message: message })).statusCode, 200);
  for (const invalid of [
    { ...message, from: { id: 502, is_bot: false } },
    { ...message, chat: { id: -100124, type: "supergroup" } },
    { ...message, from: { id: 501, is_bot: true } },
    { ...message, sender_chat: { id: -100123 } },
    { ...message, text: "/signups@OtherBot" },
    { ...message, text: "/signups extra" },
  ]) assert.equal((await send({ update_id: 1, message: invalid })).statusCode, 200);
  assert.deepEqual(accepted, []);
  assert.equal((await send({ update_id: 1, message })).statusCode, 200);
  assert.equal((await send({ update_id: 2, message: { ...message, text: "/signups@TestBot" } })).statusCode, 200);
  assert.deepEqual(accepted, [1, 2].map((updateId) => ({ updateId, groupId: "-100123", operatorId: "501" })));
});
