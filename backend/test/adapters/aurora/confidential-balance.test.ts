import assert from "node:assert/strict";
import { test } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { hexToBytes } from "viem";
import { base58 } from "@scure/base";
import { ConfidentialBalance } from "../../../src/adapters/aurora/confidential-balance.ts";
// Publicly known test key; this adapter never receives an execution key.
const account = privateKeyToAccount(("0x" + "1".repeat(64)) as `0x${string}`);
const now = Date.parse("2026-09-30T10:00:00.000Z");
async function authentication(
  change: Record<string, unknown> = {},
  started = now,
) {
  const nonce = Buffer.alloc(32);
  Buffer.from("5628f6c600", "hex").copy(nonce);
  nonce.writeBigUInt64LE(BigInt(started + 300000) * 1000000n, 9);
  nonce.writeBigUInt64LE(BigInt(started) * 1000000n, 17);
  const message = {
    signer_id: account.address.toLowerCase(),
    verifying_contract: "intents.near",
    deadline: new Date(started + 300000).toISOString(),
    nonce: nonce.toString("base64"),
    intents: [],
    ...change,
  };
  const payload = JSON.stringify(
    Object.fromEntries(
      Object.entries(message).sort(([a], [b]) => a.localeCompare(b)),
    ),
  );
  const bytes = hexToBytes(await account.signMessage({ message: payload }));
  bytes[64]! -= 27;
  return {
    standard: "erc191" as const,
    payload,
    signature: "secp256k1:" + base58.encode(bytes),
  };
}
const assetId =
  "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near";
function setup(
  change: (path: string, result: Record<string, unknown>) => void = () => {},
) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const path = new URL(String(url)).pathname;
    const result: Record<string, unknown> = path.includes("authenticate")
      ? { accessToken: "private-token" }
      : path.includes("tokens")
        ? {
            tokens: [
              {
                assetId,
                blockchain: "base",
                symbol: "USDC",
                decimals: 6,
                contractAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
              },
            ],
          }
        : {
            balances: [
              { source: "private", tokenId: assetId, available: "1234567" },
            ],
          };
    change(path, result);
    return new Response(JSON.stringify(result), { status: 200 });
  };
  return {
    adapter: new ConfidentialBalance("test-provider-key", fetcher, () => now),
    calls,
  };
}
test("read authenticates the signature, keeps tokens server-side and marks balance non-settlement", async () => {
  const { adapter, calls } = setup();
  const result = await adapter.read(await authentication());
  assert.deepEqual(result, {
    confidentialAddress: account.address.toLowerCase(),
    assetId,
    available: "1234567",
    timestampMs: now,
    authenticated: true,
    operationScoped: false,
  });
  assert.equal(calls.length, 3);
  const balanceCall = calls.find((c) => c.url.includes("balances"));
  assert.ok(!balanceCall?.url.includes("tokenIds="));
  assert.equal(
    (balanceCall?.init?.headers as Record<string, string>).Authorization,
    "Bearer private-token",
  );
  assert.ok(!JSON.stringify(result).includes("private-token"));
});
test("spending/changed authentication, stale nonce and invalid signature reject before providers", async () => {
  const { adapter, calls } = setup();
  for (const change of [
    { verifying_contract: "intents.far" },
    { intents: [{ intent: "transfer" }] },
    { signer_id: "0x" + "2".repeat(40) },
    { deadline: new Date(now + 1000000).toISOString() },
    { nonce: "AAAA" },
    { extra: true },
  ])
    await assert.rejects(adapter.read(await authentication(change)));
  await assert.rejects(
    adapter.read({ ...(await authentication()), signature: "secp256k1:111" }),
  );
  assert.equal(calls.length, 0);
});
test("a phone clock a few seconds ahead is accepted; a larger lead or an old authentication is not", async () => {
  const { adapter, calls } = setup();
  // A phone ~0.4-0.6 s ahead rejected every fast read with INVALID_EARN_AUTH.
  const ahead = await adapter.read(await authentication({}, now + 4000));
  assert.equal(ahead.available, "1234567");
  const before = calls.length;
  for (const started of [now + 6000, now - 61000])
    await assert.rejects(adapter.read(await authentication({}, started)), {
      code: "INVALID_EARN_AUTH",
    });
  assert.equal(calls.length, before);
});
test("missing credentials, duplicate assets, wrong balance source and invalid amounts fail closed", async () => {
  const auth = await authentication();
  await assert.rejects(new ConfidentialBalance().read(auth));
  for (const change of [
    (p: string, r: Record<string, unknown>) => {
      if (p.includes("tokens"))
        r.tokens = [...(r.tokens as unknown[]), ...(r.tokens as unknown[])];
    },
    (p: string, r: Record<string, unknown>) => {
      if (p.includes("balances"))
        r.balances = [
          { source: "private", tokenId: assetId, available: "1e6" },
        ];
    },
  ])
    await assert.rejects(setup(change).adapter.read(auth));
  // A public or wrapped entry is never private credit for this asset.
  const publicOnly = setup((p, r) => {
    if (p.includes("balances"))
      r.balances = [
        { source: "public", tokenId: assetId, available: "1" },
        {
          source: "private",
          tokenId: "imt:" + "ab".repeat(32) + ":" + assetId,
          available: "1",
        },
      ];
  });
  assert.equal((await publicOnly.adapter.read(auth)).available, "0");
});
test("failed reads report only stage, status, allowlisted reason and entry shapes", async () => {
  const auth = await authentication();
  const cases: [
    (p: string, r: Record<string, unknown>) => void,
    Record<string, unknown>,
  ][] = [
    [
      (p, r) => {
        if (p.includes("balances"))
          r.balances = [
            { source: "public", tokenId: assetId, available: "2987344" },
            { source: "private", tokenId: assetId, available: "2.987344" },
          ];
      },
      {
        event: "earn.private-balance",
        stage: "parse",
        httpStatus: 200,
        reason: "Invalid balance",
        entries: ["public:asset:integer", "private:asset:decimal"],
      },
    ],
    [
      (p, r) => {
        if (p.includes("balances"))
          r.balances = [
            { source: "private", tokenId: assetId, available: "2987344" },
            { source: "private", tokenId: assetId, available: 2987344 },
          ];
      },
      {
        event: "earn.private-balance",
        stage: "parse",
        httpStatus: 200,
        reason: "Ambiguous balance",
        entries: ["private:asset:integer", "private:asset:number"],
      },
    ],
  ];
  for (const [change, expected] of cases) {
    const events: unknown[] = [];
    const { calls } = setup(change);
    const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      const result: Record<string, unknown> = path.includes("authenticate")
        ? { accessToken: "private-token" }
        : path.includes("tokens")
          ? {
              tokens: [
                {
                  assetId,
                  blockchain: "base",
                  symbol: "USDC",
                  decimals: 6,
                  contractAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
                },
              ],
            }
          : { balances: [] };
      change(path, result);
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(result), { status: 200 });
    };
    await assert.rejects(
      new ConfidentialBalance(
        "test-provider-key",
        fetcher,
        () => now,
        (e) => events.push(e),
      ).read(auth),
    );
    assert.deepEqual(events, [expected]);
    for (const secret of [
      "2987344",
      "2.987344",
      "private-token",
      "test-provider-key",
      account.address.toLowerCase(),
    ])
      assert.ok(!JSON.stringify(events).includes(secret));
  }
  const events: unknown[] = [];
  const failing = async (url: string | URL | Request) =>
    new Response(
      JSON.stringify(
        String(url).includes("authenticate")
          ? { accessToken: "t" }
          : { message: "denied" },
      ),
      { status: String(url).includes("balances") ? 401 : 200 },
    );
  const tokensOk = async (url: string | URL | Request, init?: RequestInit) =>
    String(url).includes("tokens")
      ? new Response(
          JSON.stringify({
            tokens: [
              {
                assetId,
                blockchain: "base",
                symbol: "USDC",
                decimals: 6,
                contractAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
              },
            ],
          }),
        )
      : failing(url);
  await assert.rejects(
    new ConfidentialBalance(
      "test-provider-key",
      tokensOk,
      () => now,
      (e) => events.push(e),
    ).read(auth),
  );
  assert.deepEqual(events, [
    {
      event: "earn.private-balance",
      stage: "balances",
      httpStatus: 401,
      reason: "provider",
      entries: [],
    },
  ]);
});
test("private credit is selected from the full balance list because Aurora's tokenIds filter omits it", async () => {
  const auth = await authentication();
  const full = [
    { source: "public", tokenId: assetId, available: "5" },
    {
      source: "private",
      tokenId: "imt:" + "ab".repeat(32) + ":" + assetId,
      available: "7",
    },
    { source: "private", tokenId: "nep141:other.near", available: "9" },
    { source: "private", tokenId: assetId, available: "2987344" },
  ];
  // Live behavior on October 13: the filtered query was empty while the full list held the credit.
  const { adapter, calls } = setup((p, r) => {
    if (p.includes("balances")) r.balances = full;
  });
  const live = async (url: string | URL | Request, init?: RequestInit) =>
    String(url).includes("tokenIds=")
      ? new Response(JSON.stringify({ balances: [] }))
      : (adapter as unknown as { fetcher: typeof fetch }).fetcher(url, init);
  const result = await new ConfidentialBalance(
    "test-provider-key",
    live,
    () => now,
  ).read(auth);
  assert.equal(result.available, "2987344");
  assert.ok(!calls.some((c) => c.url.includes("tokenIds=")));
  const twice = setup((p, r) => {
    if (p.includes("balances"))
      r.balances = [
        ...full,
        { source: "private", tokenId: assetId, available: "1" },
      ];
  });
  await assert.rejects(twice.adapter.read(auth));
});
