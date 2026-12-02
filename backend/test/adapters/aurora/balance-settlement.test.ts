import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import {
  validatorCompiler,
  serializerCompiler,
} from "@fastify/type-provider-zod";
import { registerEarnSettlementRoutes } from "../../../src/http/routes/earn-settlement.routes.ts";
import { privateKeyToAccount } from "viem/accounts";
import { hexToBytes } from "viem";
import { base58 } from "@scure/base";
import { ConfidentialSettlement } from "../../../src/adapters/aurora/settlement.ts";
import { EarnRecoveryEnvelope } from "../../../src/adapters/earn/recovery-envelope.ts";
import {
  monadUsdcAssetId,
  privateUsdcAssetId,
  ethereumUsdcAssetId,
  robinhoodUsdgAssetId,
} from "../../../src/adapters/aurora/assets.ts";
const now = Date.parse("2026-10-12T10:00:00Z"),
  key = "11".repeat(32),
  account = privateKeyToAccount(("0x" + "1".repeat(64)) as `0x${string}`);
const C = account.address.toLowerCase(),
  owner = "0x" + "2".repeat(40),
  deposit = "0x" + "3".repeat(40),
  tx = "0x" + "a".repeat(64);
async function auth() {
  const nonce = Buffer.alloc(32);
  Buffer.from("5628f6c600", "hex").copy(nonce);
  nonce.writeBigUInt64LE(BigInt(now + 300000) * 1000000n, 9);
  nonce.writeBigUInt64LE(BigInt(now) * 1000000n, 17);
  const payload = JSON.stringify({
    deadline: new Date(now + 300000).toISOString(),
    intents: [],
    nonce: nonce.toString("base64"),
    signer_id: C,
    verifying_contract: "intents.near",
  });
  const bytes = hexToBytes(await account.signMessage({ message: payload }));
  bytes[64]! -= 27;
  return {
    standard: "erc191" as const,
    payload,
    signature: "secp256k1:" + base58.encode(bytes),
  };
}
function setup(
  originAsset = monadUsdcAssetId,
  diagnose?: (event: unknown) => void,
  sourceFunding?: ConstructorParameters<typeof ConfidentialSettlement>[5],
) {
  let balance = "100",
    status = "SUCCESS";
  let clock = now,
    historyLatency = 0;
  let historyStatus = 200;
  let historyMessage = "PRIVATE-PROVIDER-TEXT " + C;
  let history: Record<string, unknown>[] | undefined;
  const calls: string[] = [];
  const fetcher: typeof fetch = async (url) => {
    const path = String(url);
    calls.push(path);
    if (path.includes("history")) {
      if (!history) throw Error("History is unavailable");
      clock += historyLatency;
      if (historyStatus !== 200)
        return new Response(JSON.stringify({ message: historyMessage }), {
          status: historyStatus,
        });
      return new Response(JSON.stringify({ items: history }));
    }
    return new Response(
      JSON.stringify(
        path.includes("authenticate")
          ? { accessToken: "jwt" }
          : path.includes("/status/")
            ? { status }
            : path.includes("/account/balances/")
              ? {
                  balances: [
                    {
                      source: "private",
                      tokenId: privateUsdcAssetId,
                      available: balance,
                    },
                  ],
                }
              : {
                  tokens: [
                    {
                      assetId: privateUsdcAssetId,
                      blockchain: "base",
                      symbol: "USDC",
                      decimals: 6,
                      contractAddress:
                        "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                    },
                  ],
                },
      ),
    );
  };
  const service = () =>
    new ConfidentialSettlement(
      "api-key",
      fetcher,
      () => clock,
      key,
      diagnose,
      sourceFunding,
    );
  const quote = {
    operationId: "fund_1",
    revision: 1,
    recipient: deposit,
    confidentialAccount: C,
    refundOwner: owner,
    originAsset,
    destinationAsset: privateUsdcAssetId,
    amountAtoms: "1000000",
    minimumCreditAtoms: "990000",
    maximumCreditAtoms: "995000",
    quoteCreatedAt: now / 1000,
    expiresAt: now / 1000 + 600,
  };
  const quoteEnvelope = new EarnRecoveryEnvelope(key).seal("native-quote", {
    quote,
    settlement: quote,
  });
  const expected = {
    operationId: "fund_1",
    revision: 2,
    depositAddress: deposit,
    sourceOwner: owner,
    confidentialAccount: C,
    originAsset,
    amountAtoms: "1000000",
    minimumCreditAtoms: "990000",
    transactionHash: tx,
    quoteEnvelope,
  };
  return {
    service,
    expected,
    calls,
    setHistoryLatency: (ms: number) => {
      historyLatency = ms;
    },
    setHistoryStatus: (status: number, message?: string) => {
      historyStatus = status;
      if (message !== undefined) historyMessage = message;
    },
    setHistory: (rows: Record<string, unknown>[]) => {
      history = rows;
    },
    setBalance: (v: string) => {
      balance = v;
    },
    setStatus: (v: string) => {
      status = v;
    },
  };
}
test("new settlement uses exact route and authenticated balance delta; portable credit survives consumption and restart", async () => {
  const f = setup(),
    signed = await auth(),
    baseline = await f.service().baseline(signed);
  f.setBalance("995100");
  const expected = {
    ...f.expected,
    baselineEnvelope: baseline.baselineEnvelope,
  };
  const proof = await f.service().read(signed, expected);
  assert.equal(proof.creditedAtoms, "995000");
  assert.equal(proof.status, "credited");
  assert.ok("settlementEnvelope" in proof);
  if (!("settlementEnvelope" in proof))
    throw Error("Missing credit attestation");
  f.setBalance("0");
  const restored = await f.service().read(signed, {
    ...expected,
    settlementEnvelope: proof.settlementEnvelope,
  });
  assert.equal(restored.creditedAtoms, "995000");
  assert.ok(!f.calls.some((p) => p.includes("history")));
  await assert.rejects(
    f.service().read(signed, {
      ...expected,
      sourceOwner: deposit,
      settlementEnvelope: proof.settlementEnvelope,
    }),
  );
  await assert.rejects(
    f.service().read(signed, {
      ...expected,
      baselineEnvelope: baseline.baselineEnvelope + "a",
    }),
  );
});
for (const origin of [
  "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near",
  "nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near",
]) {
  test(`bounded source credit accepts ${origin} into the same canonical private asset`, async () => {
    const f = setup(origin),
      signed = await auth();
    const baseline = await f.service().baseline(signed);
    f.setBalance("995100");
    const expected = {
      ...f.expected,
      baselineEnvelope: baseline.baselineEnvelope,
    };
    const credited = await f.service().read(signed, expected);
    assert.equal(credited.assetId, privateUsdcAssetId);
    assert.equal(credited.creditedAtoms, "995000");
    assert.equal(credited.status, "credited");
    assert.ok(!f.calls.some((path) => path.includes("history")));
    await assert.rejects(
      f.service().read(signed, { ...expected, originAsset: monadUsdcAssetId }),
    );
  });
}

test("history diagnostics distinguish provider access, origin-owner and credit mismatches without retaining private data", async () => {
  for (const variant of ["access", "invite-only", "owner", "credit"] as const) {
    const events: unknown[] = [];
    const f = setup(monadUsdcAssetId, (event) => events.push(event));
    const signed = await auth(),
      baseline = await f.service().baseline(signed);
    f.setBalance("995101");
    f.setHistory([
      {
        ...exactHistory(),
        ...(variant === "owner"
          ? { quoteTransactions: [{ sender: deposit, txHash: tx }] }
          : {}),
        ...(variant === "credit" ? { amountOutFormatted: "0.995" } : {}),
      },
    ]);
    if (variant === "access") f.setHistoryStatus(403);
    if (variant === "invite-only")
      f.setHistoryStatus(400, "History is invite-only for now");
    await assert.rejects(
      f
        .service()
        .read(
          signed,
          { ...f.expected, baselineEnvelope: baseline.baselineEnvelope },
          true,
        ),
    );
    const history = events.filter(
      (event: any) => event.event === "earn.settlement-history",
    );
    assert.deepEqual(history, [
      {
        event: "earn.settlement-history",
        stage:
          variant === "access" || variant === "invite-only"
            ? "history"
            : variant === "owner"
              ? "origin"
              : "credit",
        httpStatus:
          variant === "access" ? 403 : variant === "invite-only" ? 400 : 200,
        reason:
          variant === "access"
            ? "provider"
            : variant === "invite-only"
              ? "history-access-required"
              : variant === "owner"
                ? "origin-owner"
                : "balance-delta",
      },
    ]);
    const logged = JSON.stringify(history);
    for (const secret of [
      C,
      owner,
      deposit,
      tx,
      "PRIVATE-PROVIDER-TEXT",
      "995101",
      "995000",
      "api-key",
      "jwt",
      signed.signature,
    ])
      assert.equal(logged.includes(secret), false);
  }
});

function exactHistory(originAsset = monadUsdcAssetId): Record<string, unknown> {
  return {
    status: "SUCCESS",
    depositType: "ORIGIN_CHAIN",
    recipientType: "CONFIDENTIAL_INTENTS",
    refundType: "ORIGIN_CHAIN",
    createdAt: new Date(now - 10000).toISOString(),
    depositAddress: deposit,
    originAsset,
    destinationAsset: privateUsdcAssetId,
    recipient: C,
    refundTo: owner,
    amountInFormatted:
      originAsset === "nep141:eth.omft.near" ? "0.000000000001" : "1",
    amountOutFormatted: "0.995001",
    quoteTransactions: [{ sender: owner, txHash: tx }],
  };
}

test("better execution requires exact authenticated route history and survives consumed-balance replay", async () => {
  for (const origin of [
    monadUsdcAssetId,
    privateUsdcAssetId,
    ethereumUsdcAssetId,
    robinhoodUsdgAssetId,
    "nep141:eth.omft.near",
  ]) {
    const f = setup(origin),
      signed = await auth(),
      baseline = await f.service().baseline(signed);
    const expected = {
      ...f.expected,
      maximumCreditAtoms: "995000",
      baselineEnvelope: baseline.baselineEnvelope,
    };
    f.setBalance("995101");
    f.setHistory([exactHistory(origin)]);
    const proof = await f.service().read(signed, expected, true);
    assert.equal(proof.status, "credited");
    assert.equal(proof.creditedAtoms, "995001");
    assert.ok("verification" in proof && "settlementEnvelope" in proof);
    assert.equal(proof.verification, "operation-history-v1");
    assert.ok(proof.settlementEnvelope);
    f.setBalance("0");
    f.setHistory([]);
    const restored = await f.service().read(
      signed,
      {
        ...expected,
        revision: 3,
        settlementEnvelope: proof.settlementEnvelope,
      },
      true,
    );
    assert.equal(restored.creditedAtoms, "995001");
    assert.ok("verification" in restored);
    assert.equal(restored.verification, "operation-history-v1");
    assert.equal(restored.revision, 3);
    await assert.rejects(
      f.service().read(signed, {
        ...expected,
        settlementEnvelope: proof.settlementEnvelope,
      }),
    );
  }
});

test("extra private balance cannot bypass missing, mismatched or ambiguous operation history", async () => {
  for (const rows of [
    [],
    [{ ...exactHistory(), amountOutFormatted: "0.995" }],
    [{ ...exactHistory(), recipient: owner }],
    [{ ...exactHistory(), refundTo: deposit }],
    [{ ...exactHistory(), originAsset: "wrong" }],
    [{ ...exactHistory(), destinationAsset: "wrong" }],
    [{ ...exactHistory(), amountInFormatted: "2" }],
    [
      {
        ...exactHistory(),
        quoteTransactions: [{ sender: owner, txHash: "0x" + "b".repeat(64) }],
      },
    ],
    [
      {
        ...exactHistory(),
        quoteTransactions: [{ sender: deposit, txHash: tx }],
      },
    ],
    [exactHistory(), exactHistory()],
  ]) {
    const f = setup(),
      signed = await auth(),
      baseline = await f.service().baseline(signed);
    f.setBalance("995101");
    f.setHistory(rows);
    await assert.rejects(
      f
        .service()
        .read(
          signed,
          { ...f.expected, baselineEnvelope: baseline.baselineEnvelope },
          true,
        ),
    );
  }
  const f = setup(),
    signed = await auth(),
    baseline = await f.service().baseline(signed);
  f.setBalance("995101");
  await assert.rejects(
    f
      .service()
      .read(
        signed,
        { ...f.expected, baselineEnvelope: baseline.baselineEnvelope },
        true,
      ),
  );
});

test("the settlement endpoint negotiates history proofs without changing saved request bodies", async () => {
  const f = setup(),
    signed = await auth(),
    baseline = await f.service().baseline(signed);
  f.setBalance("995101");
  f.setHistory([exactHistory()]);
  const app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerEarnSettlementRoutes(app, f.service());
  const payload = {
    signedData: signed,
    expected: { ...f.expected, baselineEnvelope: baseline.baselineEnvelope },
  };
  try {
    const legacy = await app.inject({
      method: "POST",
      url: "/v1/earn/native/settlement",
      payload,
    });
    assert.equal(legacy.statusCode, 502);
    assert.equal(
      f.calls.some((path) => path.includes("history")),
      false,
    );
    const modern = await app.inject({
      method: "POST",
      url: "/v1/earn/native/settlement",
      payload,
      headers: { "x-gizu-settlement-proof": "operation-history-v1" },
    });
    assert.equal(modern.statusCode, 200);
    assert.equal(modern.json().verification, "operation-history-v1");
    assert.equal(modern.json().creditedAtoms, "995001");
    assert.equal(modern.headers["cache-control"], "no-store");
  } finally {
    await app.close();
  }
});

test("history attestation is issued after verification and cannot refresh stale balance evidence", async () => {
  const signed = await auth();
  const f = setup(),
    baseline = await f.service().baseline(signed);
  f.setBalance("995101");
  f.setHistory([exactHistory()]);
  f.setHistoryLatency(20000);
  const proof = await f
    .service()
    .read(
      signed,
      { ...f.expected, baselineEnvelope: baseline.baselineEnvelope },
      true,
    );
  assert.equal(proof.timestampMs, now + 20000);
  const stale = setup(),
    oldBaseline = await stale.service().baseline(signed);
  stale.setBalance("995101");
  stale.setHistory([exactHistory()]);
  stale.setHistoryLatency(60001);
  await assert.rejects(
    stale
      .service()
      .read(
        signed,
        { ...stale.expected, baselineEnvelope: oldBaseline.baselineEnvelope },
        true,
      ),
  );
});
test("pending, missing, reduced and excess balances never become source credit", async () => {
  const f = setup(),
    signed = await auth(),
    baseline = await f.service().baseline(signed),
    expected = { ...f.expected, baselineEnvelope: baseline.baselineEnvelope };
  f.setStatus("PROCESSING");
  f.setBalance("995100");
  assert.equal((await f.service().read(signed, expected)).creditedAtoms, "0");
  f.setStatus("SUCCESS");
  f.setBalance("100");
  assert.equal(
    (await f.service().read(signed, expected)).status,
    "awaitingSettlement",
  );
  f.setBalance("99");
  await assert.rejects(f.service().read(signed, expected));
  f.setBalance("995101");
  await assert.rejects(f.service().read(signed, expected));
});

test("wrong-owner snapshots, mismatched saved quotes and manufactured late baselines cannot qualify credit", async () => {
  const f = setup(),
    signed = await auth(),
    baseline = await f.service().baseline(signed);
  f.setBalance("995100");
  const expected = {
    ...f.expected,
    baselineEnvelope: baseline.baselineEnvelope,
  };
  for (const patch of [
    { transactionHash: "bad" },
    { depositAddress: owner },
    { amountAtoms: "1000001" },
    { minimumCreditAtoms: "990001" },
    { maximumCreditAtoms: "995001" },
    { confidentialAccount: owner },
  ])
    await assert.rejects(f.service().read(signed, { ...expected, ...patch }));
  const envelope = new EarnRecoveryEnvelope(key);
  const wrong = envelope.seal("private-balance", {
    ...baseline,
    confidentialAddress: owner,
  });
  await assert.rejects(
    f.service().read(signed, { ...expected, baselineEnvelope: wrong }),
  );
  const late = envelope.seal("private-balance", {
    ...baseline,
    timestampMs: now + 601000,
  });
  await assert.rejects(
    f.service().read(signed, { ...expected, baselineEnvelope: late }),
  );
});

test("settlement checks log only route status, balance entry kinds and credit class", async () => {
  const f = setup(),
    signed = await auth(),
    baseline = await f.service().baseline(signed),
    expected = { ...f.expected, baselineEnvelope: baseline.baselineEnvelope };
  const wrapped = "imt:" + "ab".repeat(32) + ":" + privateUsdcAssetId;
  const fetcher: typeof fetch = async (url) => {
    const path = String(url);
    const body = path.includes("authenticate")
      ? { accessToken: "jwt" }
      : path.includes("/status/")
        ? { status: "SUCCESS" }
        : path.includes("/account/balances/")
          ? {
              balances: path.includes("tokenIds=")
                ? [
                    {
                      source: "private",
                      tokenId: privateUsdcAssetId,
                      available: "100",
                    },
                  ]
                : [
                    {
                      source: "private",
                      tokenId: privateUsdcAssetId,
                      available: "100",
                    },
                    {
                      source: "public",
                      tokenId: privateUsdcAssetId,
                      available: "995000",
                    },
                    {
                      source: "private",
                      tokenId: wrapped,
                      available: "995000",
                    },
                  ],
            }
          : {
              tokens: [
                {
                  assetId: privateUsdcAssetId,
                  blockchain: "base",
                  symbol: "USDC",
                  decimals: 6,
                  contractAddress: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                },
              ],
            };
    return new Response(JSON.stringify(body));
  };
  const events: unknown[] = [];
  const proof = await new ConfidentialSettlement(
    "api-key",
    fetcher,
    () => now,
    key,
    (e) => events.push(e),
  ).read(signed, expected);
  assert.equal(proof.status, "awaitingSettlement");
  assert.deepEqual(events, [
    {
      event: "earn.settlement",
      route: "SUCCESS",
      credit: "zero",
      entries: ["private:asset", "public:asset", "private:wrapped"],
      entryFields: ["available", "source", "tokenId"],
      availableZero: false,
      baselineZero: false,
      baselineAtMs: now,
    },
  ]);
  for (const secret of ["995000", "100", C, deposit, tx, "jwt", "api-key"])
    assert.ok(!JSON.stringify(events).includes(secret));
});

test("Avalanche private credit requires a bound canonical source proof before any private balance credit", async () => {
  const f = setup(
      "nep141:avax-0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e.omdep.near",
    ),
    signed = await auth(),
    baseline = await f.service().baseline(signed);
  f.setBalance("995100");
  await assert.rejects(
    f.service().read(signed, {
      ...f.expected,
      baselineEnvelope: baseline.baselineEnvelope,
    }),
    /source|permit|origin/i,
  );
  assert.ok(!f.calls.some((path) => path.includes("history")));
});

import { readFileSync } from "node:fs";
import type { ReceiptPermitFunding } from "../../../src/ports/source-funding.port.ts";
test("Avalanche receipt gate leaves pending source uncredited then seals only bounded authenticated private credit", async () => {
  const fixture = JSON.parse(
    readFileSync(
      new URL("../../fixtures/avalanche-permit-unsigned.json", import.meta.url),
      "utf8",
    ),
  );
  const sourceProof: ReceiptPermitFunding = {
    quoteHash: fixture.quote.quote.hash,
    prepared: {
      version: 3,
      transport: "biconomy-permit",
      chainId: 43114,
      owner,
      token: fixture.quote.trigger.tokenAddress,
      originAsset:
        "nep141:avax-0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e.omdep.near",
      depositAddress: deposit,
      refundOwner: owner,
      principalAtoms: "1000000",
      budgetAtoms: "2000000",
      maximumSourceDebitAtoms: "1196626",
      maximumFeeAtoms: "196626",
      permitNonce: "0",
      companion: fixture.companion,
      meeVersion: "2.2.3",
      ...fixture.quote,
    },
  };
  let confirmed = false;
  const f = setup(sourceProof.prepared.originAsset, undefined, {
    receipt: async () => ({
      version: 3,
      transport: "biconomy-permit",
      sourceChainId: 43114,
      quoteHash: sourceProof.quoteHash,
      status: confirmed ? "confirmed" : "pending",
      found: confirmed,
      success: confirmed,
      cleanupComplete: confirmed,
      transactionHash: tx,
      principalAtoms: "1000000",
      receipts: [],
    }),
  });
  const signed = await auth(),
    baseline = await f.service().baseline(signed);
  f.setBalance("995100");
  const expected = {
    ...f.expected,
    baselineEnvelope: baseline.baselineEnvelope,
    sourceProof,
  };
  assert.equal((await f.service().read(signed, expected)).creditedAtoms, "0");
  confirmed = true;
  const proof = await f.service().read(signed, expected);
  assert.equal(proof.status, "credited");
  assert.equal(proof.creditedAtoms, "995000");
  assert.ok(!f.calls.some((path) => path.includes("history")));
  await assert.rejects(
    f.service().read(signed, {
      ...expected,
      sourceProof: {
        ...sourceProof,
        prepared: { ...sourceProof.prepared, principalAtoms: "1000001" },
      },
    }),
  );
  await assert.rejects(f.service().read(signed, expected, true));
});

test("retired private collateral in an authentic saved source credit cannot become Base credit", async () => {
  const f = setup(),
    envelopes = new EarnRecoveryEnvelope(key);
  const oldBalance = {
    confidentialAddress: C,
    assetId: monadUsdcAssetId,
    available: "100",
    timestampMs: now,
    authenticated: true,
    operationScoped: false,
  };
  const oldQuote = envelopes.open(
    "native-quote",
    f.expected.quoteEnvelope,
  ) as any;
  oldQuote.quote.destinationAsset = monadUsdcAssetId;
  oldQuote.settlement.destinationAsset = monadUsdcAssetId;
  const expected = {
    ...f.expected,
    baselineEnvelope: envelopes.seal("private-balance", oldBalance),
    quoteEnvelope: envelopes.seal("native-quote", oldQuote),
  };
  const binding = Object.fromEntries(
    Object.entries(expected)
      .filter(([k]) => k !== "revision")
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  const proof = {
    operationId: expected.operationId,
    revision: expected.revision,
    confidentialAddress: C,
    assetId: monadUsdcAssetId,
    depositAddress: deposit,
    transactionHash: tx,
    timestampMs: now,
    authenticated: true,
    operationScoped: true,
    creditedAtoms: "995000",
    status: "credited",
    verification: "balance-delta-v1",
  };
  const settlementEnvelope = envelopes.seal("source-credit", {
    binding,
    proof,
  });
  await assert.rejects(
    f.service().read(await auth(), { ...expected, settlementEnvelope }),
  );
  assert.equal(f.calls.length, 0);
});
