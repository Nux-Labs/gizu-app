import type { FastifyBaseLogger } from "fastify";
import { GrammyError, InputFile, type Api } from "grammy";
import type { PgTelegramSignupExports } from "../../adapters/postgres/pg-telegram-signup-exports.ts";

type Store = Pick<PgTelegramSignupExports, "claim" | "close" | "read">;
type Telegram = Pick<Api, "getChatMember" | "sendDocument" | "sendMessage">;
type Access = { groupId: string; botUsername: string };
type Log = Pick<FastifyBaseLogger, "error" | "info">;

export function startTelegramSignupExports(store: Store, api: Telegram, access: Access, log: Log) {
  let active: Promise<void> | undefined;
  function poll() {
    if (active) return;
    active = dispatchTelegramSignupExport(store, api, access, log).catch(() => {
      log.error({ code: "TELEGRAM_SIGNUP_EXPORT_QUEUE_FAILED" }, "could not process signup export queue");
    }).finally(() => { active = undefined; });
  }
  const timer = setInterval(poll, 5_000).unref();
  poll();
  return async () => {
    clearInterval(timer);
    await active;
  };
}

export async function dispatchTelegramSignupExport(store: Store, api: Telegram, access: Access, log: Log) {
  const job = await store.claim();
  if (!job) return;
  if (job.expired || job.groupId !== access.groupId || job.attempts > 3) {
    await store.close(job);
    log.error({ updateId: job.updateId, code: "TELEGRAM_SIGNUP_EXPORT_STOPPED" }, "signup export stopped");
    return;
  }

  const result = await store.read();
  let member: Awaited<ReturnType<Telegram["getChatMember"]>>;
  try {
    member = await api.getChatMember(access.groupId, Number(job.operatorId));
  } catch {
    log.error({ updateId: job.updateId, code: "TELEGRAM_SIGNUP_MEMBERSHIP_UNAVAILABLE" }, "could not verify signup requester membership");
    return;
  }
  if (member.status !== "creator" && member.status !== "administrator" && member.status !== "member" &&
    !(member.status === "restricted" && member.is_member)) {
    await store.close(job);
    return;
  }
  // Close the job before sending subscriber data so a restarted worker never resends an uncertain upload.
  if (!await store.close(job)) return;
  try {
    if (result === "oversized") {
      await api.sendMessage(job.operatorId, "The signup export exceeds the 4 MiB limit. Use the operator CSV export.");
    } else if (!result.count) {
      await api.sendMessage(job.operatorId, "No signups yet.");
    } else {
      await api.sendDocument(job.operatorId, new InputFile(result.csv, "gizu-signups.csv"), {
        caption: `${result.count} signup${result.count === 1 ? "" : "s"}`,
        protect_content: true,
      });
    }
    log.info({ updateId: job.updateId, count: result === "oversized" ? undefined : result.count,
      code: result === "oversized" ? "TELEGRAM_SIGNUP_EXPORT_OVERSIZED" : "TELEGRAM_SIGNUP_EXPORT_SENT" }, "signup export processed");
  } catch (error) {
    log.error({ updateId: job.updateId, code: "TELEGRAM_SIGNUP_EXPORT_SEND_FAILED" }, "could not send private signup export");
    if (error instanceof GrammyError && (error.error_code === 403 ||
      (error.error_code === 400 && error.description.includes("chat not found")))) {
      await api.sendMessage(job.groupId, `Open @${access.botUsername} privately and tap Start, then run /signups again.`);
    }
  }
}
