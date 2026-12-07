import { readFileSync } from "node:fs";
import { Api, GrammyError } from "grammy";
import { Errors, ServerClient } from "postmark";
import type { ApiEnv } from "../../env.schema.ts";
import type {
  SignupNotificationJob,
  SignupNotificationResult,
  SignupNotificationSenders,
} from "../../ports/early-access.port.ts";

const requestTimeoutSeconds = 10;
const adminUrl = "https://api.gizu.io/admin/early-access";
const sourceLabels = {
  "landing-hero": "Landing page hero",
  "landing-footer": "Landing page footer",
  "landing-ios": "iOS invitation form",
  "landing-android": "Android invitation form",
};

export function createSignupNotificationSenders(env: ApiEnv): SignupNotificationSenders {
  const senders: SignupNotificationSenders = {};
  if (env.POSTMARK_SERVER_TOKEN && env.POSTMARK_REPLY_TO) {
    const token = env.POSTMARK_SERVER_TOKEN;
    const from = env.POSTMARK_FROM ?? "Gizu <hello@gizu.io>";
    const replyTo = env.POSTMARK_REPLY_TO;
    const stream = env.POSTMARK_MESSAGE_STREAM ?? "outbound";
    const waitlistHtml = readFileSync(new URL("../../../../brand/email/waitlist.html", import.meta.url), "utf8");
    senders.email = async (job) => {
      let retryAfter = 0;
      const client = new ServerClient(token, {
        timeout: requestTimeoutSeconds,
        fetch: async (url, options) => {
          const response = await fetch(url, options);
          retryAfter = retryAfterSeconds(response.headers.get("retry-after"));
          return response;
        },
      });
      try {
        const { MessageID } = await client.sendEmail({
          From: from,
          To: job.email,
          ReplyTo: replyTo,
          MessageStream: stream,
          ...confirmationEmail(job.source, waitlistHtml),
        });
        if (typeof MessageID !== "string" || !MessageID) return { errorCode: "POSTMARK_INVALID_RESPONSE", retryInSeconds: 0 };
        return { messageId: MessageID };
      } catch (error) {
        if (error instanceof Errors.PostmarkError) {
          return providerFailure("POSTMARK", error.statusCode, retryAfter, error.code);
        }
        throw error;
      }
    };
  }

  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    const api = new Api(env.TELEGRAM_BOT_TOKEN, { timeoutSeconds: requestTimeoutSeconds });
    const chatId = env.TELEGRAM_CHAT_ID;
    senders.telegram = async (job) => {
      const heading = invitationPlatform(job.source) ? "New Gizu invitation request" : "New Gizu waitlist signup";
      const message = [heading, sourceLabels[job.source], job.email, job.createdAt.toISOString(), adminUrl].join("\n");
      try {
        const { message_id } = await api.sendMessage(chatId, message, { link_preview_options: { is_disabled: true } });
        if (!Number.isSafeInteger(message_id)) return { errorCode: "TELEGRAM_INVALID_RESPONSE", retryInSeconds: 0 };
        return { messageId: String(message_id) };
      } catch (error) {
        if (error instanceof GrammyError) {
          return providerFailure("TELEGRAM", error.error_code, error.parameters.retry_after ?? 0);
        }
        throw error;
      }
    };
  }
  return senders;
}

function invitationPlatform(source: SignupNotificationJob["source"]): "iOS" | "Android" | undefined {
  if (source === "landing-ios") return "iOS";
  if (source === "landing-android") return "Android";
}

function confirmationEmail(source: SignupNotificationJob["source"], waitlistHtml: string) {
  const platform = invitationPlatform(source);
  if (!platform) {
    return {
      Subject: "You're on the Gizu waitlist",
      HtmlBody: waitlistHtml,
      TextBody: "Thanks for joining the Gizu waitlist. We'll email you when there's a spot for you.\n\nhttps://docs.gizu.io",
    };
  }
  const subject = `We received your Gizu ${platform} invitation request`;
  const acknowledgement = `Thanks for requesting a Gizu invitation for ${platform}.`;
  const nextStep = `We'll email you when your ${platform} invitation is available.`;
  const copy: Record<string, string> = {
    preheader: `${acknowledgement} ${nextStep}`,
    label: "Invitation request &middot; received",
    heading: "Request received.",
    acknowledgement,
    details: nextStep,
    footer: "You're getting this because you requested an invitation",
  };
  const html = waitlistHtml
    .replace(/<title>[^<]*<\/title>/, `<title>${subject}</title>`)
    .replace(/<!-- email-copy:(\w+) -->[\s\S]*?<!-- end-email-copy -->/g,
      (original: string, field: string) => copy[field] ?? original);
  return { Subject: subject, HtmlBody: html, TextBody: `${acknowledgement}\n\n${nextStep}\n\nhttps://docs.gizu.io` };
}

function retryAfterSeconds(header: string | null): number {
  if (!header) return 0;
  const seconds = /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - Date.now()) / 1000;
  return Number.isFinite(seconds) ? Math.max(0, Math.ceil(seconds)) : 0;
}

function providerFailure(provider: string, status: number, retryAfter: number, providerCode = 0): SignupNotificationResult {
  const code = Number.isSafeInteger(providerCode) && providerCode !== 0 ? `_${providerCode}` : "";
  const errorCode = `${provider}_${status || "NETWORK"}${code}`;
  if (status === 0 || status === 408 || status === 429 || status >= 500) {
    return { errorCode, retryInSeconds: retryAfter };
  }
  return { errorCode };
}
