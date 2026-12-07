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

The backend accepts one export per operator per minute and caps the CSV at 4 MiB. The worker can recover abandoned export reads. It closes the job before attempting delivery to prevent a repeated webhook or interrupted worker from sending a second copy. If delivery fails, the operator can issue a new command after the cooldown.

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
