import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { PgTelegramSignupExports } from "../../adapters/postgres/pg-telegram-signup-exports.ts";

const updateSchema = z.object({
  update_id: z.number().int().nonnegative(),
  message: z.object({
    text: z.string(),
    chat: z.object({ id: z.number().int().negative(), type: z.enum(["group", "supergroup"]) }),
    from: z.object({ id: z.number().int().positive(), is_bot: z.literal(false) }),
    sender_chat: z.unknown().optional(),
  }),
});

export function registerTelegramWebhook(
  app: FastifyInstance,
  store: Pick<PgTelegramSignupExports, "enqueue" | "release">,
  config: { secret: string; groupId: string; operatorIds: ReadonlySet<string>; botUsername: string },
  acknowledge: (groupId: string, text: string) => Promise<unknown>,
) {
  const secret = Buffer.from(config.secret);
  const addressed = `/signups@${config.botUsername.toLowerCase()}`;
  app.post("/v1/telegram/webhook", {
    bodyLimit: 256 * 1024,
    onRequest: async (request, reply) => {
      const header = request.headers["x-telegram-bot-api-secret-token"];
      if (typeof header !== "string") return reply.code(401).send();
      const supplied = Buffer.from(header);
      if (supplied.length !== secret.length || !timingSafeEqual(secret, supplied)) return reply.code(401).send();
    },
  }, async (request, reply) => {
    const update = updateSchema.safeParse(request.body);
    if (!update.success) return reply.code(200).send();
    const { update_id, message } = update.data;
    const groupId = String(message.chat.id);
    const operatorId = String(message.from.id);
    const text = message.text.trimEnd().toLowerCase();
    if (message.sender_chat !== undefined || groupId !== config.groupId || !config.operatorIds.has(operatorId)
      || (text !== "/signups" && text !== addressed)) return reply.code(200).send();
    let accepted: boolean;
    try {
      accepted = await store.enqueue({ updateId: update_id, groupId, operatorId });
    } catch {
      request.log.error({ code: "TELEGRAM_SIGNUP_ENQUEUE_FAILED", updateId: update_id }, "could not queue signup export");
      return reply.code(503).send();
    }
    if (accepted) {
      try {
        await acknowledge(groupId, "Signup export requested. The result will arrive in a private message.");
      } catch {
        request.log.error({ code: "TELEGRAM_SIGNUP_ACK_FAILED", updateId: update_id }, "could not acknowledge signup export");
      }
      await store.release(update_id).catch(() => {
        request.log.error({ code: "TELEGRAM_SIGNUP_RELEASE_FAILED", updateId: update_id }, "signup export will wait for its initial hold to expire");
      });
    }
    return reply.code(200).send();
  });
}
