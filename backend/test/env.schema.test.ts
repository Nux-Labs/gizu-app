import assert from "node:assert/strict";
import { test } from "node:test";
import { parseApiEnv } from "../src/env.schema.ts";

const databaseUrl =
  "postgres://private_investment:private_investment@localhost:54329/private_investment";

const apiEnv = {
  NODE_ENV: "local",
  PORT: "3000",
  DATABASE_URL: databaseUrl,
  ONEINCH_API_KEY: "oneinch-api-key",
  AURORA_API_KEY: "aurora-api-key",
  PIMLICO_API_KEY: "pimlico-api-key",
};

test("parses a complete api env", () => {
  assert.deepEqual(parseApiEnv(apiEnv), {
    NODE_ENV: "local",
    PORT: 3000,
    DATABASE_URL: databaseUrl,
    ONEINCH_API_KEY: "oneinch-api-key",
    AURORA_API_KEY: "aurora-api-key",
    PIMLICO_API_KEY: "pimlico-api-key",
    FUNDING_CHAIN_IDS: [143],
  });
});

test("signup notification channels are optional and require their delivery configuration", () => {
  assert.throws(() => parseApiEnv({ ...apiEnv, POSTMARK_SERVER_TOKEN: "token" }), /POSTMARK_REPLY_TO/);
  assert.throws(() => parseApiEnv({ ...apiEnv, TELEGRAM_BOT_TOKEN: "token" }), /TELEGRAM_CHAT_ID/);
  assert.throws(() => parseApiEnv({ ...apiEnv, TELEGRAM_CHAT_ID: "12345" }), /TELEGRAM_CHAT_ID/);
  const env = parseApiEnv({
    ...apiEnv,
    POSTMARK_SERVER_TOKEN: "email-token", POSTMARK_REPLY_TO: "support@example.com",
    TELEGRAM_BOT_TOKEN: "telegram-token", TELEGRAM_CHAT_ID: "-1001234567890",
  });
  assert.equal(env.POSTMARK_REPLY_TO, "support@example.com");
  assert.equal(env.TELEGRAM_CHAT_ID, "-1001234567890");
});

test("Telegram signup exports require webhook and bot settings without a user allowlist", () => {
  const command = {
    TELEGRAM_WEBHOOK_SECRET: "secret_".repeat(5),
    TELEGRAM_BOT_TOKEN: "token", TELEGRAM_CHAT_ID: "-1001234567890", TELEGRAM_BOT_USERNAME: "GizuAdminBot",
  };
  assert.equal(parseApiEnv({ ...apiEnv, ...command }).TELEGRAM_WEBHOOK_SECRET, command.TELEGRAM_WEBHOOK_SECRET);
  for (const key of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "TELEGRAM_BOT_USERNAME"]) {
    const partial = { ...apiEnv, ...command, [key]: undefined };
    assert.throws(() => parseApiEnv(partial), new RegExp(key));
  }
  assert.equal(parseApiEnv({ ...apiEnv, ...command, TELEGRAM_WEBHOOK_SECRET: undefined }).TELEGRAM_WEBHOOK_SECRET, undefined);
});

test("public funding starts default to Monad and explicit feature opt-in is allowlisted", () => {
  assert.deepEqual(parseApiEnv(apiEnv).FUNDING_CHAIN_IDS, [143]);
  assert.deepEqual(
    parseApiEnv({ ...apiEnv, FUNDING_CHAIN_IDS: "143,8453,42161" })
      .FUNDING_CHAIN_IDS,
    [143, 8453, 42161],
  );
  for (const FUNDING_CHAIN_IDS of [
    "",
    "143,",
    "143,143",
    "1",
    "143,4663",
    "8453.0",
    "0x8f",
  ])
    assert.throws(
      () => parseApiEnv({ ...apiEnv, FUNDING_CHAIN_IDS }),
      /FUNDING_CHAIN_IDS/,
    );
});

test("rejects missing swap provider keys", () => {
  const { AURORA_API_KEY: _aurora, ...withoutAurora } = apiEnv;
  assert.throws(() => parseApiEnv(withoutAurora), /AURORA_API_KEY/);
  const { PIMLICO_API_KEY: _pimlico, ...withoutPimlico } = apiEnv;
  assert.throws(() => parseApiEnv(withoutPimlico), /PIMLICO_API_KEY/);
});

test("Arbitrum funding RPC configuration is preserved and must use HTTPS", () => {
  const configured = parseApiEnv({
    ...apiEnv,
    ARBITRUM_RPC_URL: "https://arb1.arbitrum.io/rpc",
  });
  assert.equal(
    (configured as Record<string, unknown>).ARBITRUM_RPC_URL,
    "https://arb1.arbitrum.io/rpc",
  );
  assert.throws(() =>
    parseApiEnv({ ...apiEnv, ARBITRUM_RPC_URL: "http://untrusted.example" }),
  );
});

test("rejects a missing 1inch key", () => {
  const { ONEINCH_API_KEY: _key, ...withoutKey } = apiEnv;
  assert.throws(() => parseApiEnv(withoutKey), /ONEINCH_API_KEY/);
});

test("rejects a missing database url", () => {
  const withoutDatabase = {
    NODE_ENV: apiEnv.NODE_ENV,
    PORT: apiEnv.PORT,
  };
  assert.throws(
    () => parseApiEnv(withoutDatabase),
    (err: unknown) =>
      err instanceof Error &&
      err.message.includes("DATABASE_URL") &&
      err.message.includes("invalid env"),
  );
});

test("rejects an empty database url", () => {
  assert.throws(
    () => parseApiEnv({ ...apiEnv, DATABASE_URL: "" }),
    (err: unknown) =>
      err instanceof Error && err.message.includes("DATABASE_URL"),
  );
});

test("rejects development as node env", () => {
  assert.throws(
    () => parseApiEnv({ ...apiEnv, NODE_ENV: "development" }),
    (err: unknown) => err instanceof Error && err.message.includes("NODE_ENV"),
  );
});

test("payout recovery key is optional but when supplied must be a durable 32-byte hex value", () => {
  assert.equal(
    parseApiEnv({ ...apiEnv, EARN_GATEWAY_RECOVERY_KEY: "11".repeat(32) })
      .EARN_GATEWAY_RECOVERY_KEY,
    "11".repeat(32),
  );
  assert.throws(
    () => parseApiEnv({ ...apiEnv, EARN_GATEWAY_RECOVERY_KEY: "too-short" }),
    /EARN_GATEWAY_RECOVERY_KEY/,
  );
});

test("catalog accepts environment-defined chains and an empty contract allowlist", () => {
  const chains = [
    { id: 4663, name: "Robinhood" },
    { id: 1, name: "Ethereum" },
    { id: 143, name: "Monad" },
  ];
  const env = parseApiEnv({
    ...apiEnv,
    CATALOG_CHAINS_JSON: JSON.stringify(chains),
    CATALOG_VAULTS_JSON: "[]",
  });
  assert.deepEqual(env.CATALOG_CHAINS_JSON, chains);
  assert.deepEqual(env.CATALOG_VAULTS_JSON, []);
});

test("configured vaults accept Ethereum, Robinhood and additional enabled chains together", () => {
  const chainIds = [1, 4663, 143, 8453];
  const env = parseApiEnv({
    ...apiEnv,
    CATALOG_CHAINS_JSON: JSON.stringify(
      chainIds.map((id) => ({ id, name: `Chain ${id}` })),
    ),
    CATALOG_VAULTS_JSON: JSON.stringify(
      chainIds.map((chainId) => ({
        chainId,
        address: "0x1111111111111111111111111111111111111111",
      })),
    ),
  });
  assert.deepEqual(
    env.CATALOG_VAULTS_JSON?.map((vault) => vault.chainId),
    chainIds,
  );
});

test("catalog rejects malformed JSON, duplicate chains, invalid addresses and disabled-chain vaults", () => {
  for (const value of [
    "not json",
    "{}",
    '[{"id":143,"name":"Monad"},{"id":143,"name":"Duplicate"}]',
  ]) {
    assert.throws(
      () => parseApiEnv({ ...apiEnv, CATALOG_CHAINS_JSON: value }),
      /CATALOG_CHAINS_JSON/,
    );
  }
  assert.throws(
    () =>
      parseApiEnv({
        ...apiEnv,
        CATALOG_VAULTS_JSON: '[{"chainId":143,"address":"invalid"}]',
      }),
    /CATALOG_VAULTS_JSON/,
  );
  assert.throws(
    () =>
      parseApiEnv({
        ...apiEnv,
        CATALOG_CHAINS_JSON: '[{"id":143,"name":"Monad"}]',
        CATALOG_VAULTS_JSON:
          '[{"chainId":1,"address":"0x1111111111111111111111111111111111111111"}]',
      }),
    /CATALOG_VAULTS_JSON/,
  );
});

test("VAULT_CHAINS parses an ordered Ethereum/Robinhood allowlist independently of legacy chain settings", () => {
  const env = parseApiEnv({
    ...apiEnv,
    VAULT_CHAINS: " 1, 4663 ",
    CATALOG_CHAINS_JSON: '[{"id":143,"name":"Monad"}]',
  });
  assert.deepEqual(env.VAULT_CHAINS, [1, 4663]);
});

test("VAULT_CHAINS rejects empty, duplicate, invalid and unknown chain IDs", () => {
  for (const VAULT_CHAINS of [
    "",
    "1,",
    "1,1",
    "0",
    "-1",
    "1.5",
    "ethereum",
    "1e3",
    "999999",
    "9007199254740992",
  ]) {
    assert.throws(
      () => parseApiEnv({ ...apiEnv, VAULT_CHAINS }),
      /VAULT_CHAINS/,
    );
  }
});

test("VAULT_CHAINS accepts custom chain metadata and retains inactive known-chain configurations", () => {
  const env = parseApiEnv({
    ...apiEnv,
    VAULT_CHAINS: "1,4663,8453",
    CATALOG_CHAINS_JSON: '[{"id":8453,"name":"Base"}]',
    CATALOG_VAULTS_JSON:
      '[{"chainId":143,"address":"0x1111111111111111111111111111111111111111"}]',
  });
  assert.deepEqual(env.VAULT_CHAINS, [1, 4663, 8453]);
});

test("recovery upload admission and global storage limits accept bounded configuration and reject invalid budgets", () => {
  assert.equal(
    parseApiEnv({ ...apiEnv, RECOVERY_UPLOAD_CALLS_PER_MINUTE: "1024" })
      .RECOVERY_UPLOAD_CALLS_PER_MINUTE,
    1024,
  );
  for (const name of [
    "RECOVERY_UPLOAD_CALLS_PER_MINUTE",
    "RECOVERY_UPLOAD_BYTES_PER_MINUTE",
    "RECOVERY_UPLOAD_BYTES_PER_DAY",
    "RECOVERY_UPLOAD_MAX_CLIENTS",
    "RECOVERY_STORAGE_MAX_BYTES",
    "RECOVERY_STORAGE_MAX_OBJECTS",
  ])
    assert.throws(() => parseApiEnv({ ...apiEnv, [name]: "-1" }));
});

test("Avalanche requires explicit opt-in and preserves server-only optional provider/RPC configuration", () => {
  const configured = parseApiEnv({
    ...apiEnv,
    FUNDING_CHAIN_IDS: "143,43114",
    BICONOMY_API_KEY: "own-production-key",
    AVALANCHE_RPC_URL: "https://api.avax.network/ext/bc/C/rpc",
  });
  assert.deepEqual(configured.FUNDING_CHAIN_IDS, [143, 43114]);
  assert.equal(configured.BICONOMY_API_KEY, "own-production-key");
  assert.equal(
    configured.AVALANCHE_RPC_URL,
    "https://api.avax.network/ext/bc/C/rpc",
  );
  assert.equal(parseApiEnv(apiEnv).BICONOMY_API_KEY, undefined);
  assert.throws(() =>
    parseApiEnv({ ...apiEnv, AVALANCHE_RPC_URL: "http://untrusted.example" }),
  );
});
