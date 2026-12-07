import type { FastifyBaseLogger } from "fastify";
import type {
  SignupNotificationJob,
  SignupNotificationResult,
  SignupNotificationSenders,
  SignupNotificationStore,
} from "../../ports/early-access.port.ts";

const pollMilliseconds = 5_000;
const leaseSeconds = 60;
const maxAttempts = 5;
const batchSize = 10;

export function startSignupNotificationDispatcher(
  store: SignupNotificationStore,
  senders: SignupNotificationSenders,
  log: Pick<FastifyBaseLogger, "error">,
) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let active: Promise<void> | undefined;

  async function drain() {
    for (let count = 0; count < batchSize && !stopped; count++) {
      const job = await store.claimNotification(leaseSeconds);
      if (!job) break;
      const result = await deliver(job, senders);
      const finished = await store.finishNotification(job, result);
      if (finished && "errorCode" in result && result.retryInSeconds === undefined) {
        log.error({ jobId: job.id, channel: job.channel, code: result.errorCode }, "signup notification failed");
      }
    }
  }

  function poll() {
    active = drain().catch(() => {
      log.error({ code: "SIGNUP_NOTIFICATION_QUEUE_UNAVAILABLE" }, "could not process signup notification queue");
    }).finally(() => {
      if (!stopped) timer = setTimeout(poll, pollMilliseconds).unref();
    });
  }

  poll();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await active;
  };
}

async function deliver(job: SignupNotificationJob, senders: SignupNotificationSenders): Promise<SignupNotificationResult> {
  if (job.attempts > maxAttempts) return { errorCode: "SIGNUP_NOTIFICATION_ATTEMPTS_EXHAUSTED" };
  const sender = senders[job.channel];
  if (!sender) return { errorCode: "SIGNUP_NOTIFICATION_CHANNEL_UNAVAILABLE" };
  let result: SignupNotificationResult;
  try {
    result = await sender(job);
  } catch {
    result = { errorCode: "SIGNUP_NOTIFICATION_SEND_FAILED", retryInSeconds: 0 };
  }
  if ("messageId" in result || result.retryInSeconds === undefined) return result;
  if (job.attempts === maxAttempts) return { errorCode: result.errorCode };
  return { errorCode: result.errorCode, retryInSeconds: Math.max(result.retryInSeconds, 15 * 2 ** (job.attempts - 1)) };
}
