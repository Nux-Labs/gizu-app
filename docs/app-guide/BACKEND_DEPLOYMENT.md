# Backend deployment

The production API URL is `https://api.gizu.io`. Use the
[AWS backend guide](AWS_BACKEND_DEPLOYMENT.md) for the repository's container,
CodeBuild/ECR and ECS/RDS release procedure. This guide covers shared runtime
configuration, local checks and retained legacy Render settings. The API is
deployed on AWS with networking configured.
All commands below run from `backend/` unless stated otherwise.

## Legacy Render settings

Use this section only when maintaining an existing Render service; it is not the
current production hosting recommendation.

| Setting        | Value                                                |
| -------------- | ---------------------------------------------------- |
| Root directory | `backend`                                            |
| Node version   | `NODE_VERSION=24.19.0` (previously verified version) |
| Build command  | `npm ci --include=dev && npm run build:render`       |
| Start command  | `npm start`                                          |
| Health check   | `/v1/health`                                         |
| Environment    | `NODE_ENV=production`; use Render's `PORT`           |
| Anvil path     | `EARN_ANVIL_PATH=.runtime/anvil-v1.8.3/anvil-fork`   |

`build:render` installs the pinned Anvil executable, then builds TypeScript. Earn
uses Anvil for isolated transaction simulations. Install it during the build,
not in a pre-deploy command. The installer supports Linux x86-64 only.
The app still sends real operations to Monad and Robinhood mainnet. Anvil creates
a temporary, pinned copy of mainnet state for prospective deposit gas estimates
and future withdrawal reserves; simulation transactions do not reach mainnet and
do not withdraw the user's investment.
For local macOS development, use `npm run build` and configure a native Anvil
executable separately if testing Earn simulations.

## Environment variables

Use [backend/.env.example](../../backend/.env.example) as the configuration reference.
Supply production values at runtime (ECS environment/secrets, or the existing
legacy host); keep provider keys out of mobile/frontend bundles.

| Variables                               | Purpose                                                             |
| --------------------------------------- | ------------------------------------------------------------------- |
| `DATABASE_URL`                          | Database connection.                                                |
| `ONEINCH_API_KEY`                       | Token quotes and Fusion gateway.                                    |
| `AURORA_API_KEY`                        | Confidential quotes, balances and history.                          |
| `PIMLICO_API_KEY`                       | Gas sponsorship and bundler gateway.                                |
| `ETHEREUM_RPC_URL`, `ROBINHOOD_RPC_URL` | HTTPS RPC providers with pinned-block state access for simulations. |
| `EARN_ANVIL_PATH`                       | Installed simulation wrapper.                                       |
| `EARN_GATEWAY_RECOVERY_KEY`             | Durable recovery key: exactly 64 hexadecimal characters.            |
| `EARN_AURORA_FEE_QUALIFICATION_JSON`    | Optional override of the checked-in Robinhood fee policy.           |
| `EARN_AURORA_HISTORY_QUALIFIED`         | Legacy client admission only; omit or keep false for new APKs.      |

**Keep the recovery key unchanged across deployments** and maintain a protected
backup. It verifies existing payout recovery envelopes and credit attestations,
and keys shared operation guards and recovery-upload admission. Every replica
must use the same key. Losing or rotating it without a coordinated migration/drain
breaks those guarantees. Private wallet ciphertext is encrypted by the client,
not by this server key. See [recovery persistence](../../backend/docs/wallet-recovery.md)
for quotas, admission settings and retention.

New native Robinhood deposits use saved authenticated balance snapshots and signed-route/finalized-receipt verification; they do not require the invitation-only history API. The checked-in fee policy covers the observed Robinhood lifecycle with zero configured Gizu fee. Retain the recovery key: it now also authenticates portable credit attestations. An explicit fee-policy JSON overrides the default; a stale override can still reject current quotes. See [runtime policy](../internal/BACKEND_RUNTIME.md#recovery-and-provider-qualification).

### Robinhood preview RPC requirements

Set `ROBINHOOD_RPC_URL` to an owned mainnet endpoint supporting reliable pinned-block
contract storage reads. The public default can serve ordinary `eth_call` while
intermittently rejecting the storage requests an Anvil fork needs: an October 12
probe reproduced HTTP 403 with a Cloudflare HTML challenge on `eth_getStorageAt`,
although the same vault's direct `previewDeposit` succeeded in 373 ms. A later
replay succeeded with hash, number and EIP-1898 selectors; this does not establish
a selector-format bug or qualify the public endpoint for production forks.

[Robinhood's connection guide](https://docs.robinhood.com/chain/connecting/) recommends
provider endpoints for production and archive endpoints for historical reads.
For example, an owned Alchemy mainnet endpoint uses
`https://robinhood-mainnet.g.alchemy.com/v2/<YOUR_API_KEY>`. Keep that credential on
the backend, and verify the complete prospective deposit/redemption simulation
before a funded test. Do not use the public `docs-demo` key as a production fallback.

Anvil remains an isolated mainnet-state simulator. Changing the RPC provider does
not switch the user's investments to a local network. Increasing HTTP timeouts
does not resolve an upstream access rejection.

## Vault catalog configuration

Optional catalog settings:

- `VAULT_CHAINS`: comma-separated numeric chain IDs, for example `1,4663,143` for Ethereum, Robinhood and Monad. This takes precedence over legacy JSON chain selection. The phone combines these chains without showing a chain filter. Promotions must also belong to an enabled chain.
- `CATALOG_CHAINS_JSON`: chain metadata and optional display names. With `VAULT_CHAINS`, this extends/overrides built-in metadata; custom IDs require metadata here. Without `VAULT_CHAINS`, this selects enabled chains, defaulting to Robinhood (4663), Ethereum (1), and Monad (143) when omitted.
- `CATALOG_VAULTS_JSON`: additional featured/promoted vault contracts on enabled chains, such as Gizu Prime AUSD on Monad. This is additive; it never replaces regular discovery or the built-in Pendle USDC / Steakhouse USDG entries. Omitted or `[]` means no promotions. Matching chain/contract pairs merge into one card.
- `MORPHO_API_URL`: defaults/example endpoint is `https://api.morpho.org/graphql`.

Copy the JSON shape from [the environment example](../../backend/.env.example).
In hosting consoles, enter JSON **without surrounding shell quotes** and restart
or replace tasks after changes.
Invalid addresses, duplicate entries or unknown chains prevent startup. With
`VAULT_CHAINS`, configured contracts on known inactive chains are retained in the
configuration but excluded from provider requests and results. Without it,
configured contracts must belong to an enabled JSON chain.
The regular investment catalog includes only the two vetted native deposit
profiles: Pendle USDC on Ethereum and Steakhouse USDG on Robinhood. Other ordinary
discovered contracts remain hidden, including legitimate USDC/USDG vaults without
native support. Explicit promotions are labeled **Featured** and can show other
assets, including AUSD. Featured vaults without native support have informational
details without deposit/withdraw buttons or a deposit amount calculator. Monad
currently has no native vault deposit route. Neither promotion configuration nor
provider metadata can add native execution support.

To configure and verify the example catalog:

1. Release the intended backend commit using the active host's procedure.
2. Set `VAULT_CHAINS` to `1,4663,143` (no quotes) to include all three chains.
3. Keep `CATALOG_VAULTS_JSON` for Gizu Prime AUSD; copy its promotion example
   from the environment example if needed. It will coexist with the two regular
   profiles. Do not put the regular profiles here unless you want to feature them.
4. Verify `/v1/chains` lists Ethereum, Robinhood and Monad. Query
   `/v1/opportunities?chainId=1&page=0&items=20` and
   `/v1/opportunities?chainId=4663&page=0&items=20`; the supported profiles are
   Pendle USDC and Steakhouse USDG respectively. With the example promotion,
   `/v1/opportunities?chainId=143&page=0&items=20` returns Gizu Prime AUSD with
   `featured: true`. Provider outages can leave rates unavailable while configured
   entries remain visible using their fallback names.
5. Reopen or refresh Vaults on the phone after deployment.

Check `GET /v1/chains` after deployment. Native execution support must be implemented
and verified before adding another catalog profile. See [catalog internals](../internal/BACKEND_RUNTIME.md#catalog-validation-and-caching)
for validation, caching and unavailable provider metrics.

## Validate and deploy

1. Run `npm run typecheck`, `npm test` and `npm run build` locally.
2. Build and smoke-check the runtime container as described in the
   [AWS guide](AWS_BACKEND_DEPLOYMENT.md); use the legacy settings only for an
   existing Render service.
3. Supply runtime configuration, preserve the recovery key and authoritative
   database, and release the intended commit through the active host's procedure.
4. Check `https://api.gizu.io/v1/health`, `/v1/chains` and the relevant catalog
   endpoints after release.
5. Verify provider access, recovery continuity and simulation capacity before
   testing funded operations.

A healthy server does not prove that quotes, signing or settlement work.

### Waitlist and invitation requests

`POST /v1/early-access` records a validated email and optional questionnaire answers
in PostgreSQL. The `early_access_signups` table is created on the first signup using
the existing `DATABASE_URL` connection, following the cache's schema setup pattern.
The database role therefore needs permission to create tables in its default schema.
Emails are trimmed and lowercased; repeat submissions keep one row and the original
`created_at`, merging any new questionnaire answers into `preferences`.

The landing page's waitlist and iOS and Android invitation forms use this endpoint,
as do the older frontend invitation dialogs. Configure the frontend production build with
`VITE_API_URL=https://api.gizu.io` and release the backend before publishing forms
that depend on it. Browser access is allowed for `https://gizu.io`,
`https://www.gizu.io` and `https://app.gizu.io`; local mode also allows port 5173
on localhost and 127.0.0.1. Production trusts one reverse proxy hop for client IP
rate limiting. Restrict direct application access and verify the ingress removes
untrusted forwarded-IP headers. Signup requests are limited to ten attempts
per minute per client IP in each server process.

The success response confirms database registration. When either notification channel
is configured, PostgreSQL queues that channel's job for each first-time, consented
landing submission. The outbox table and its index are created when the dispatcher
starts. Repeat and older source-less submissions do not enqueue jobs. The separate
invitation-request email acknowledges the request. Actual invitations are sent
separately.

- To deploy with email disabled, omit `POSTMARK_SERVER_TOKEN` from both ECS
  environment variables and secret mappings. New signups still register and
  queue Telegram alerts when Telegram is configured. Enabling email later does
  not send confirmations for signups collected before it was enabled.
- Once Postmark has confirmed the sender and approved external sending, inject
  `POSTMARK_SERVER_TOKEN` as an ECS secret and set `POSTMARK_REPLY_TO` to the
  monitored inbox. `POSTMARK_FROM` defaults to `Gizu <hello@gizu.io>` and
  `POSTMARK_MESSAGE_STREAM` to `outbound`. Verify that a reply reaches the
  monitored inbox.
- For Telegram, inject `TELEGRAM_BOT_TOKEN` as an ECS secret and set
  `TELEGRAM_CHAT_ID` to the private group's numeric ID. Add the bot to the group.
  Alerts include the full subscriber email, source, and signup time.
- Verify ECS can reach the configured providers. After rollout, submit a new
  signup with an address you control and verify each enabled channel. When automatic retries
  end, the dispatcher retains the failed job and logs its ID, channel, and sanitized
  error code. Check `early_access_notifications` and the backend logs when investigating
  a report.

Use the [operator CSV export](../../landing/docs/EARLY_ACCESS.md#private-csv-export)
or query PostgreSQL directly:

```sql
select email, created_at, preferences
from early_access_signups
order by created_at;
```

#### Telegram `/signups`

The command requires `TELEGRAM_BOT_USERNAME` (without `@`) and
`TELEGRAM_WEBHOOK_SECRET` (a separate secret, such as `openssl rand -hex 32`),
in addition to the existing bot token and group ID. Inject the webhook secret
through AWS Secrets Manager. Deploy the API before registering the webhook.

From `backend/`, with the bot token and matching webhook secret in the process
environment, register the production URL:

```sh
node scripts/register-telegram-signups-webhook.mjs https://api.gizu.io
```

Make the bot an administrator in the private group so Telegram reliably returns
other members' status. Keep privacy mode enabled. Telegram can still send an
administrator bot regular group messages, which the webhook ignores. Anyone in
the configured group can request the list. Each requester opens a private chat
with the bot and taps **Start** once, then runs `/signups@BotUsername` from the
group. The worker checks current membership before sending the CSV privately.
The bot attempts one group acknowledgement after accepting a request. It logs a
failed acknowledgement and still processes the export. Issue at most one export
per requester per minute. [Telegram getChatMember](https://core.telegram.org/bots/api#getchatmember) · [Telegram bot FAQ](https://core.telegram.org/bots/faq#what-messages-will-my-bot-get)
The CSV includes email, signup time, source, and platform in oldest-first order
and is limited to 4 MiB. The operator CSV export handles larger lists.

The worker runs one export per ECS API task. An export expires ten minutes after
the request, including when it expires during CSV preparation. After expiry the
operator can issue a new command. The existing backend cleanup removes finished
job metadata after seven days and preserves active jobs. Old terminal rows from
before this change use their request timestamp for cleanup.

Test with a member in the configured group and a command sent elsewhere. Verify
that the group receives only the acknowledgement and the requester receives the
file in DM. If membership cannot be verified, the worker withholds the file and
can retry the check within the existing export deadline. To revoke access,
remove the person from the Telegram group. The next membership check blocks their
pending export. If the upload fails, check the backend logs and issue a new
command after the cooldown.

For a real database integration check, set `TEST_DATABASE_URL` to a disposable local
PostgreSQL database and run `node --experimental-transform-types --test
test/adapters/pg-early-access.test.ts` from `backend/`. The tests use isolated schemas
and remove them on cleanup.

For guided Robinhood deposits, deploy the matching backend and install the new native APK. Keep the recovery key and simulation executable configured, and provide a reliable Robinhood RPC. No additional history entitlement or fee-policy JSON is needed for the checked-in policy. Changed collectors, unknown referrals or fees above the saved limits still stop new spending. Older clients without snapshot capability are rejected before funding unless legacy history admission was explicitly enabled.

The API allows up to two simulation forks per process; each has a 1 GiB memory
ceiling. Provision additional memory for Node and service overhead, and measure
actual resource use. Production Earn operation bindings/replay claims use shared
PostgreSQL coordination; recovery objects, upload budgets and minimum-return
receipts are also durable. Some quote caches and rate/concurrency limits remain
process-local. Unknown/expired cache bindings can fail closed, so verify in-flight
recovery across task replacement before scaling or enabling overlapping releases.

For checksums, resource limits, recovery rules, deadlines and historical test
results, see [Backend runtime and provider requirements](../internal/BACKEND_RUNTIME.md).
For device and provider failures, see [Swap debugging](../internal/SWAP_DEBUGGING.md).
