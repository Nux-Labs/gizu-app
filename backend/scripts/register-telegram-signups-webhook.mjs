import { Api } from "grammy";

const { TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET } = process.env;
try {
  const origin = new URL(process.argv[2]);
  if (process.argv.length !== 3 || origin.protocol !== "https:" || origin.username || origin.password ||
    origin.pathname !== "/" || origin.search || origin.hash || !TELEGRAM_BOT_TOKEN ||
    !/^[A-Za-z0-9_-]{32,256}$/.test(TELEGRAM_WEBHOOK_SECRET ?? "")) {
    throw new Error("invalid webhook configuration");
  }
  const api = new Api(TELEGRAM_BOT_TOKEN, { timeoutSeconds: 10 });
  const registered = await api.setWebhook(new URL("/v1/telegram/webhook", origin).href, {
    secret_token: TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ["message"],
  });
  if (!registered) throw new Error("webhook registration was rejected");
  console.log("Registered the Telegram signup webhook.");
} catch {
  console.error("Webhook registration failed. Provide an HTTPS API origin and valid TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET settings.");
  process.exitCode = 1;
}
