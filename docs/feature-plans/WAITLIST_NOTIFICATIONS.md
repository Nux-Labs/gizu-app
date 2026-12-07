# Waitlist signup notifications

**Status** Implemented locally · **Product decisions** Agreed · **Last reviewed** December 7, 2026

Send a Gizu waitlist or invitation-request confirmation through Postmark and post a message in the private admin Telegram group after a qualifying signup is saved. The user sees the existing signup confirmation as soon as PostgreSQL commits. Delivery runs in the background.

The [signup route](../../backend/src/http/routes/early-access.routes.ts) handles the landing waitlist, iOS and Android invitation requests, and older clients. The [PostgreSQL adapter](../../backend/src/adapters/postgres/pg-early-access.ts) stores one row per normalized email and merges preferences on repeat submissions. Operators can use the [private CSV export](../../landing/docs/EARLY_ACCESS.md#private-csv-export).

## Phase 1 — Define eligibility and messages

- Send both notifications when a consented `landing-hero`, `landing-footer`, `landing-ios`, or `landing-android` submission creates a row for a normalized email. Existing rows are never backfilled. Repeat submissions merge preferences without sending, including when someone with an existing invitation request later submits the waitlist form. Older submissions without landing source and consent remain ineligible.
- Use the existing [Gizu welcome email](../../brand/email/waitlist.html) for hero and footer signups. Suggested subject is **You're on the Gizu waitlist**. Reuse its branding for a separate iOS and Android confirmation that names the requested platform, confirms receipt, and says Gizu will email the applicant when the invitation is available. Include a plain-text version of each email. Send both from `Gizu <hello@gizu.io>` through Postmark’s transactional stream and route replies to the team’s monitored inbox. Keep the HTML in the repository and include it in the backend build artifact. Verify the logo and GIF in a live test email before enabling delivery. [Postmark Email API](https://postmarkapp.com/developer/api/email-api)
- Use grammY's standalone `Api.sendMessage` with the private admin group chat ID. Include the full subscriber email, signup source, and time. Example alert is “New Gizu invitation request · iOS · subscriber@example.com · 14:32 UTC.” The bot only needs permission to post in the group. [grammY Bot API guide](https://grammy.dev/guide/api) · [Telegram sendMessage](https://core.telegram.org/bots/api#sendmessage)

## Phase 2 — Save and deliver notifications

Add a small PostgreSQL outbox table. Detect the first insert through the normalized email's unique key and create one pending row per enabled channel in the same transaction. A unique key on signup and channel prevents duplicate jobs. Save the original signup source so a later preference update cannot change the email type or Telegram message.

Run an outbox dispatcher in the existing backend service. Claim jobs with a database lease so overlapping ECS tasks can safely share the queue and a job becomes available again if a task stops. Commit each claim before calling the provider. Record provider message IDs and track delivery attempts independently. Apply request timeouts and bounded backoff for temporary errors and honor rate-limit delays. Once retries are exhausted or the provider returns a permanent error, keep the job marked as failed and log its ID, channel, and sanitized error code. Operators can inspect failed jobs and logs when investigating a report.

This deduplicates jobs when users resubmit. A provider timeout or a process exit after provider acceptance can leave delivery uncertain. A retry in that window can produce a duplicate notification.

## Phase 3 — Configure and verify the rollout

1. Verify `hello@gizu.io` in Postmark, confirm the monitored reply inbox, create the Telegram bot, and add it to the private admin group. Configure `POSTMARK_SERVER_TOKEN` and `TELEGRAM_BOT_TOKEN` through AWS Secrets Manager and map them into the ECS task definition. Set `POSTMARK_FROM`, `POSTMARK_REPLY_TO`, `POSTMARK_MESSAGE_STREAM`, and `TELEGRAM_CHAT_ID` as backend configuration. Verify outbound HTTPS from ECS to both providers. [Backend AWS deployment guide](../app-guide/AWS_BACKEND_DEPLOYMENT.md) · [ECS secret injection](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-secrets-manager.html)
2. Test first-time submissions from all four forms, the correct confirmation type and platform, and the full email in the Telegram alert. Test concurrent and repeated submissions with case or whitespace differences, existing rows including an earlier invite followed by a waitlist submission, older submissions without landing source and consent, a one-channel failure, and a task restart during delivery. Verify that a successful channel stays complete while the failed channel retries, and that a terminal failure leaves a failed job and a sanitized log entry. Confirm that a failure to commit the signup and outbox returns the existing signup error.
3. Deploy with channel configuration omitted by default in local development and CI. Test Postmark in its sandbox and Telegram in a test group before enabling production. After the ECS release, run a controlled signup for each email type with separate test addresses. Confirm that the emails arrive and the production group receives the corresponding alerts. Resubmit one address and verify that neither channel sends again. Check the sender, both emails, and hosted assets. Send a reply from a test inbox and confirm it reaches the monitored inbox. Confirm the retired signup page and CSV routes return 404 after rollout. [Postmark sandbox mode](https://postmarkapp.com/developer/user-guide/sandbox-mode)

The [dispatcher](../../backend/src/usecase/early-access/dispatch-notifications.ts) and [provider adapters](../../backend/src/adapters/notifications/signup-notification-senders.ts) are implemented. The backend suite passed against disposable PostgreSQL with mocked providers. The runtime image started and shut down cleanly on an isolated Docker network with both channels configured. The hosted logo and GIF both returned HTTP 200 with the expected image types. ECS deployment and live provider delivery are pending.

## Telegram `/signups` command

**Status** Implemented locally. [Deployment and verification](../app-guide/BACKEND_DEPLOYMENT.md#telegram-signups) are pending for the live bot.

1. An authorized operator types `/signups` in the configured private admin group, or `/signups@BotUsername` in a group with multiple bots. The bot sends `gizu-signups.csv` and the row count in a direct message to that operator. Operators start a private chat with the bot once before using the command. If the bot cannot send a direct message, it gives a brief setup prompt in the group. A zero-row export gives the operator a short message in place of a file. [grammY commands](https://grammy.dev/guide/commands) · [Telegram bot FAQ](https://core.telegram.org/bots/faq#what-messages-will-my-bot-get) · [Telegram sendDocument](https://core.telegram.org/bots/api#senddocument)
2. Add an HTTPS webhook to the existing backend and register it through `setWebhook` for message updates. Store its secret in AWS Secrets Manager and validate Telegram's secret header before processing the request. Require both the configured group ID and a numeric operator user ID from an explicit allowlist. Ignore commands outside the group, disallowed users, anonymous senders, and commands with unexpected arguments. Keep Telegram privacy mode enabled. [Telegram setWebhook](https://core.telegram.org/bots/api#setwebhook) · [grammY webhooks](https://grammy.dev/guide/deployment-types)
3. Queue the export after authorization and deduplicate Telegram retries by `update_id` in PostgreSQL so rolling ECS deployments can share the work. Rate-limit exports per operator and recheck active configuration before sending the file. Reuse the existing CLI export's read-only cursor and formula-safe CSV serialization. Include one row per saved signup, oldest first, with email, signup time, source, and platform. Set a file-size limit and return a clear error for an oversized export. Log result codes and counts without listing any email addresses. [Operator export](../../backend/scripts/export-early-access.mjs)
4. In a test group, verify the command, private delivery, 404s for the retired web routes, and the output for existing and new signups. Test that a forged webhook, non-allowlisted group member, wrong group, anonymous sender, repeated update, or oversized export produces no file. Verify that losing webhook delivery leaves the bot's outbound signup alerts working.

The backend accepts one export per operator per minute and caps the CSV at 4 MiB. It attempts one group acknowledgement after accepting an export and processes the export even if the acknowledgement fails. The worker can recover abandoned export reads and expires jobs ten minutes after their original request. It closes each job before attempting delivery to prevent a repeated webhook or interrupted worker from sending a second copy. If delivery fails, the operator can issue a new command after the cooldown. The existing backend cleanup removes terminal job records after seven days.

## Product Q&A

### 1. Which forms should trigger notifications?

**Decision 1B** Agreed for the plan. All four landing forms trigger both channels. Invitation requests get a separate confirmation email.

- **A (recommended).** Only the hero and footer waitlist forms send both Postmark email and Telegram alerts.
- **B.** Waitlist and iOS/Android invitation forms send both. Invitation requests get their own confirmation email.
- **C.** Only waitlist forms send an email. All four forms send Telegram alerts.

### 2. If someone requested an invitation before launch and later joins the waitlist, should they get the waitlist messages?

**Decision 2A** Agreed for the plan. A normalized email with an existing signup row only gets its preferences updated, including when an earlier invitation requester later joins the waitlist.

- **A (recommended).** Keep notifications for emails that are new to the database. A later waitlist submission updates the existing signup only.
- **B.** Treat their first waitlist submission after launch as eligible. Send the waitlist email and alert once even if their invitation record already exists.

### 3. What should the private Telegram alert show?

**Decision 3C** The private admin group receives the full email address, signup source, and time. The subsequent decision to remove the web admin page supersedes the link in the original options below.

- **A (recommended).** Signup source, time, and a link to the protected admin page. Keep the email address in the admin page.
- **B.** Include a masked email such as `j***@example.com` alongside the source, time, and link.
- **C.** Include the full email alongside the source, time, and link so admins can identify the subscriber directly in Telegram.

### 4. What sender should subscribers see, and where should replies go?

**Decision 4A** Agreed for the plan. Both emails use `Gizu <hello@gizu.io>` and direct replies to the team’s monitored inbox.

- **A (recommended).** Send from `Gizu <hello@gizu.io>` and route replies to the team’s monitored inbox.
- **B.** Send from a dedicated address such as `Gizu <waitlist@gizu.io>`, with replies routed to the team’s monitored inbox.
- **C.** Use `Gizu <no-reply@gizu.io>` and include a separate support contact in the email.

### 5. How should the iOS and Android confirmation email look?

**Decision 5A** Agreed for the plan. The branded invitation confirmation names iOS or Android and sets the expectation that Gizu will email the applicant when their invitation is available.

- **A (recommended).** Reuse the waitlist email’s Gizu branding, with a short, platform-specific message confirming the request and saying we’ll email them when the invitation is available.
- **B.** Send a plain-text invitation confirmation with the same platform-specific message. Keep the branded email for waitlist signups.

### 6. What should happen when a notification still fails after automatic retries?

**Decision 6B** Agreed for the plan. Keep terminally failed jobs and log errors for investigation. Automated failure alerts and an admin retry action are outside the initial release.

- **A (recommended).** Keep the failed job and alert the team through monitoring that works even if Postmark or Telegram is unavailable. Operators investigate using the job ID.
- **B.** Keep the failed job and log the error. The team checks for failures when investigating a report.
- **C.** Alert the team and add a retry action to the protected admin page for the failed channel.

Before rollout, verify the chosen sender in Postmark and confirm the monitored reply inbox and private Telegram group.

## Post-Implementation Behavior Q&A

**Review baseline** Telegram `/signups` at `e117c9e6` · **Status** Questions 1–9 reviewed · Changes implemented and tested locally

### 1. What should an authorized operator see while their export is being prepared?

- **A.** Wait for the CSV or final status in DM.
- **B.** Acknowledge the request immediately in the admin group, then send the result in DM.
- **C.** Acknowledge the request immediately in DM, then send the result in the same conversation.

**Answer 1B · Implemented locally.** The review baseline queued the export without messaging the group. The webhook now attempts an acknowledgement for each newly accepted request. The CSV still goes to the requesting operator in DM. [Webhook handler](../../backend/src/http/routes/telegram-webhook.routes.ts)

### 2. What should happen if the same operator runs `/signups` again during the one-minute cooldown?

- **A.** Ignore the second command silently.
- **B.** Tell the operator in DM how long to wait before trying again.
- **C.** Reply to the command in the admin group with the remaining wait time.

**Answer 2A · Matches the code.** The plan caps exports at one per operator per minute. A second command during cooldown queues no export and sends no chat message. [Export queue](../../backend/src/adapters/postgres/pg-telegram-signup-exports.ts) · [Webhook handler](../../backend/src/http/routes/telegram-webhook.routes.ts)

### 3. What should happen if Telegram times out during upload and the bot cannot tell whether the CSV arrived?

- **A.** Let the operator check their DM and run the command again after the cooldown.
- **B.** Post a brief status in the admin group asking the operator to check their DM before retrying.
- **C.** Retry the upload once automatically, accepting that the operator might receive two copies.

**Answer 3A · Matches the plan and code.** The worker closes the job before uploading the CSV. On a timeout it logs the failure and leaves the operator to check their DM and issue a new command after the cooldown. Live Telegram delivery remains unverified. [Export dispatcher](../../backend/src/usecase/early-access/dispatch-telegram-exports.ts)

### 4. If the group acknowledgement fails after the export is queued, should the system retry the acknowledgement?

- **A.** Try the acknowledgement once and log any failure. The export continues independently.
- **B.** Queue the acknowledgement separately and retry it once on a temporary failure. The export continues independently, and an ambiguous timeout can produce a duplicate acknowledgement.

**Answer 4A · Implemented locally.** The webhook makes one acknowledgement attempt after committing a newly accepted export. A failed group message is logged and the export remains eligible. A short queue hold lets the webhook attempt the acknowledgement first and releases the export automatically if the request is interrupted. Repeated updates send no additional acknowledgement. [Webhook handler](../../backend/src/http/routes/telegram-webhook.routes.ts) · [Export queue](../../backend/src/adapters/postgres/pg-telegram-signup-exports.ts)

### 5. When should permission revocation block an export whose upload has yet to start during a rolling deployment?

- **A.** After ECS replaces every task with the old allowlist. Continue managing the allowlist through task configuration.
- **B.** As soon as the operator is removed from a shared allowlist. Every worker checks that shared source immediately before upload.

**Answer 5A · Matches the code and rollout guide.** Each ECS task loads the allowlist from its environment. Workers check that configured allowlist before uploading. Complete revocation takes effect once every task with the previous settings has stopped. [Backend wiring](../../backend/src/app.ts) · [Export dispatcher](../../backend/src/usecase/early-access/dispatch-telegram-exports.ts) · [Deployment guide](../app-guide/BACKEND_DEPLOYMENT.md#telegram-signups)

### 6. How long should a queued export remain eligible if the worker is down?

- **A.** Expire it 10 minutes after the request. The operator can run the command again.
- **B.** Expire it one hour after the request. The operator can run the command again.
- **C.** Keep it eligible until the worker can process it, even after a long outage.

**Answer 6A · Implemented locally.** The worker uses the original request time to close expired jobs. It checks the deadline when claiming a job and again before starting an upload. A job reaching ten minutes while queued or while its CSV is being prepared sends no file. [Export queue](../../backend/src/adapters/postgres/pg-telegram-signup-exports.ts) · [Export dispatcher](../../backend/src/usecase/early-access/dispatch-telegram-exports.ts)

### 7. Where should the Telegram export worker run in production?

- **A.** Run it inside the existing ECS API service. The API and export worker deploy and scale together.
- **B.** Run it as a separate ECS worker service. The API still receives commands, and the worker can deploy and scale independently.

**Answer 7A · Matches the code.** The existing ECS API starts the export worker in the same process. Keep the deployment simple and scale them together. [Backend wiring](../../backend/src/app.ts)

### 8. When several operators request an export at once, how many CSV jobs should run concurrently?

- **A.** Allow one job per worker instance. Adding instances increases throughput and can raise database load.
- **B.** Allow one job across all instances. For overlapping requests, the other jobs wait in the queue.
- **C.** Allow up to two jobs across all instances. This permits parallel exports while capping database load from them.

**Answer 8A · Matches the code.** Each API task runs at most one export at a time. PostgreSQL claims keep replicas from processing the same job. Total concurrency follows the number of running tasks. [Export dispatcher](../../backend/src/usecase/early-access/dispatch-telegram-exports.ts) · [Export queue](../../backend/src/adapters/postgres/pg-telegram-signup-exports.ts)

### 9. How long should PostgreSQL retain completed or expired export job records?

Keep only job metadata, such as the Telegram update ID, requester ID, and timestamps. The CSV itself stays out of PostgreSQL.

- **A.** Keep records for 7 days to cover recent duplicate updates and troubleshooting.
- **B.** Keep records for 30 days to allow longer investigations.
- **C.** Keep records for 90 days for a longer audit trail.

**Answer 9A · Implemented locally.** The existing backend cleanup deletes terminal job metadata after seven days and preserves pending and leased jobs. Recent update IDs remain available for deduplication and troubleshooting. [Export queue](../../backend/src/adapters/postgres/pg-telegram-signup-exports.ts)
