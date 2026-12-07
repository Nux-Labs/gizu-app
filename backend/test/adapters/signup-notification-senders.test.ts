import assert from "node:assert/strict";
import { test } from "node:test";
import { Api, GrammyError } from "grammy";
import { createSignupNotificationSenders } from "../../src/adapters/notifications/signup-notification-senders.ts";
import { parseApiEnv } from "../../src/env.schema.ts";
import type { SignupNotificationJob } from "../../src/ports/early-access.port.ts";

const env = parseApiEnv({
  NODE_ENV: "test", PORT: 3000, DATABASE_URL: "test-db",
  ONEINCH_API_KEY: "unused", AURORA_API_KEY: "unused", PIMLICO_API_KEY: "unused",
  POSTMARK_SERVER_TOKEN: "mock-postmark-token", POSTMARK_REPLY_TO: "team@example.com",
  TELEGRAM_BOT_TOKEN: "mock-telegram-token", TELEGRAM_CHAT_ID: "-1001234567890",
});

const job: SignupNotificationJob = {
  id: "1", attempts: 1, channel: "email", email: "subscriber@example.com",
  source: "landing-footer", createdAt: new Date("2026-12-07T10:00:00Z"),
};

test("Postmark receives branded confirmation variants and returns safe errors and retry delays", async (t) => {
  let status = 200;
  const payloads: Record<string, string>[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL | string, request: RequestInit) => {
    assert.equal(String(url), "https://api.postmarkapp.com/email");
    assert.equal(new Headers(request.headers).get("x-postmark-server-token"), "mock-postmark-token");
    payloads.push(JSON.parse(String(request.body)));
    if (status === 200) return Response.json({ MessageID: "email-id" });
    return Response.json({ ErrorCode: 406, Message: "Contains subscriber@example.com" }, {
      status, headers: { "Retry-After": "45" },
    });
  });
  const send = createSignupNotificationSenders(env).email;
  assert.ok(send);
  assert.deepEqual(await send(job), { messageId: "email-id" });
  for (const [source, platform] of [["landing-ios", "iOS"], ["landing-android", "Android"]] as const) {
    assert.deepEqual(await send({ ...job, source }), { messageId: "email-id" });
    const request = payloads.at(-1)!;
    assert.match(request.Subject ?? "", new RegExp(`${platform} invitation request`));
    assert.match(request.TextBody ?? "", new RegExp(`when your ${platform} invitation is available`));
    assert.match(request.HtmlBody ?? "", /gizu-wordmark\.png/);
    assert.match(request.HtmlBody ?? "", /Request received/);
    assert.doesNotMatch(request.HtmlBody ?? "", /joined the waitlist/);
  }
  const waitlist = payloads[0]!;
  assert.equal(waitlist.From, "Gizu <hello@gizu.io>");
  assert.equal(waitlist.To, job.email);
  assert.equal(waitlist.ReplyTo, "team@example.com");
  assert.equal(waitlist.MessageStream, "outbound");
  assert.equal(waitlist.Subject, "You're on the Gizu waitlist");
  assert.match(waitlist.TextBody ?? "", /Thanks for joining/);
  status = 429;
  assert.deepEqual(await send(job), { errorCode: "POSTMARK_429_406", retryInSeconds: 45 });
  status = 422;
  assert.deepEqual(await send(job), { errorCode: "POSTMARK_422_406" });
});

test("Telegram sends the full signup details to the configured group and honors rate limits", async (t) => {
  let rateLimited = false;
  t.mock.method(Api.prototype, "sendMessage", async (chat: string, message: string) => {
    assert.equal(chat, "-1001234567890");
    assert.match(message, /New Gizu invitation request\niOS invitation form\nsubscriber@example\.com/);
    assert.match(message, /2026-12-07T10:00:00\.000Z\nhttps:\/\/api\.gizu\.io\/admin\/early-access/);
    if (rateLimited) {
      throw new GrammyError("Contains subscriber@example.com", {
        ok: false, error_code: 429, description: "Too many requests", parameters: { retry_after: 70 },
      }, "sendMessage", {});
    }
    return { message_id: 123 };
  });
  const send = createSignupNotificationSenders(env).telegram;
  assert.ok(send);
  const telegramJob = { ...job, channel: "telegram", source: "landing-ios" } as const;
  assert.deepEqual(await send(telegramJob), { messageId: "123" });
  rateLimited = true;
  assert.deepEqual(await send(telegramJob), { errorCode: "TELEGRAM_429", retryInSeconds: 70 });
});
