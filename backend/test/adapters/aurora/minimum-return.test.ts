import { PgVaultReturnArchive } from "../../../src/adapters/postgres/pg-vault-return-archive.ts";
import { readFileSync } from "node:fs";
import {
  EarnVaultRegistry,
  descriptorHash,
  registryMessage,
  type EarnRegistryBodyV1,
} from "../../../src/domain/earn-vaults.ts";
import { EarnVaultSettlement } from "../../../src/adapters/earn/vault-settlement.ts";
import { vault } from "../../fixtures/earn-vaults.ts";
import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import {
  validatorCompiler,
  serializerCompiler,
} from "@fastify/type-provider-zod";
import { registerEarnSettlementRoutes } from "../../../src/http/routes/earn-settlement.routes.ts";
import { ConfidentialSettlement } from "../../../src/adapters/aurora/settlement.ts";
import { privateKeyToAccount } from "viem/accounts";
import { hexToBytes } from "viem";
import { base58 } from "@scure/base";
import { MinimumReturnVerifier } from "../../../src/adapters/aurora/minimum-return.ts";
import { EarnRecoveryEnvelope } from "../../../src/adapters/earn/recovery-envelope.ts";
import {
  privateUsdcAssetId,
  ethereumUsdcAssetId,
  robinhoodUsdgAssetId,
} from "../../../src/adapters/aurora/assets.ts";
import type {
  MinimumReturnStore,
  MinimumReturnReceipt,
} from "../../../src/ports/minimum-return.port.ts";

// A missing durable sequence comparison must fail the overlap tests.
class MemoryStore implements MinimumReturnStore {
  sequences = new Map<string, string>();
  receipts = new Map<string, MinimumReturnReceipt>();
  async sequence(key: string) {
    return this.sequences.get(key) ?? "0";
  }
  async receipt(key: string) {
    return this.receipts.get(key);
  }
  async finish(value: MinimumReturnReceipt) {
    const old = this.receipts.get(value.routeKey);
    if (old)
      return old.accountKey === value.accountKey &&
        old.commitment === value.commitment
        ? old
        : undefined;
    if ((this.sequences.get(value.accountKey) ?? "0") !== value.sequence)
      return undefined;
    this.receipts.set(value.routeKey, { ...value });
    this.sequences.set(
      value.accountKey,
      (BigInt(value.sequence) + 1n).toString(),
    );
    return { ...value };
  }
}
const now = Date.parse("2026-11-09T10:00:00Z"),
  key = "11".repeat(32);
const account = privateKeyToAccount(("0x" + "1".repeat(64)) as `0x${string}`);
const C = account.address.toLowerCase(),
  owner = "0x" + "2".repeat(40),
  deposit = "0x" + "3".repeat(40),
  tx = "0x" + "a".repeat(64);
async function auth(clock = now) {
  const nonce = Buffer.alloc(32);
  Buffer.from("5628f6c600", "hex").copy(nonce);
  nonce.writeBigUInt64LE(BigInt(clock + 300000) * 1000000n, 9);
  nonce.writeBigUInt64LE(BigInt(clock) * 1000000n, 17);
  const payload = JSON.stringify({
    deadline: new Date(clock + 300000).toISOString(),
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
function fixture(originAsset = robinhoodUsdgAssetId) {
  const store = new MemoryStore(),
    envelopes = new EarnRecoveryEnvelope(key),
    calls: string[] = [];
  let balance = "100",
    clock = now,
    status = "SUCCESS",
    originValid = true,
    balanceHook: (() => Promise<void>) | undefined;
  const fetcher: typeof fetch = async (url) => {
    const path = String(url);
    calls.push(path);
    if (path.includes("history")) throw Error("History must never be used");
    if (path.includes("/account/balances/") && balanceHook) await balanceHook();
    const body = path.includes("authenticate")
      ? { accessToken: "PRIVATE-JWT" }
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
                  contractAddress: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                },
              ],
            };
    return new Response(JSON.stringify(body));
  };
  let confirmations = 0;
  const origin = {
    async confirm() {
      confirmations++;
      if (!originValid) throw Error("PRIVATE-RPC-URL");
    },
  };
  const service = (
    overrides: ConstructorParameters<typeof MinimumReturnVerifier>[0] = {},
  ) =>
    new MinimumReturnVerifier({
      key: "PRIVATE-API-KEY",
      recoveryKey: key,
      store,
      origin,
      fetcher,
      now: () => clock,
      ...overrides,
    });
  const quote = {
    operationId: "return_1",
    revision: 1,
    chainId: originAsset === robinhoodUsdgAssetId ? 4663 : 1,
    token:
      originAsset === robinhoodUsdgAssetId
        ? "0x5fc5360d0400a0fd4f2af552add042d716f1d168"
        : originAsset === ethereumUsdcAssetId
          ? "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
          : "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    recipient: deposit,
    refundOwner: owner,
    confidentialAccount: C,
    originAsset,
    destinationAsset: privateUsdcAssetId,
    amountAtoms: "1000000",
    minimumCreditAtoms: "990000",
    maximumCreditAtoms: "995000",
    quoteCreatedAt: now / 1000,
    expiresAt: now / 1000 + 600,
  };
  const expected = {
    operationId: quote.operationId,
    revision: 2,
    depositAddress: deposit,
    sourceOwner: owner,
    confidentialAccount: C,
    originAsset,
    amountAtoms: quote.amountAtoms,
    minimumCreditAtoms: quote.minimumCreditAtoms,
    transactionHash: tx,
    quoteEnvelope: envelopes.seal("native-quote", { quote, settlement: quote }),
  };
  return {
    service,
    store,
    expected,
    quote,
    envelopes,
    calls,
    get confirmations() {
      return confirmations;
    },
    setBalance(v: string) {
      balance = v;
    },
    setStatus(v: string) {
      status = v;
    },
    setClock(v: number) {
      clock = v;
    },
    setOriginValid(v: boolean) {
      originValid = v;
    },
    setBalanceHook(v: (() => Promise<void>) | undefined) {
      balanceHook = v;
    },
  };
}
test("minimum return retains only the quoted lower bound and immutable observation across replicas and consumption", async () => {
  const f = fixture(),
    signed = await auth(),
    baseline = await f.service().baseline(signed);
  f.setBalance("1995100");
  const expected = {
    ...f.expected,
    baselineEnvelope: baseline.baselineEnvelope,
  };
  const proof = await f.service().minimumReturn(signed, expected);
  assert.equal(proof.status, "minimumReceived");
  assert.equal(proof.verifiedMinimumAtoms, "990000");
  assert.equal(proof.observedAtMs, now);
  assert.equal(proof.verification, "minimum-return-v1");
  assert.equal(proof.spendingAuthorized, false);
  assert.equal(proof.exactAmountKnown, false);
  assert.equal("creditedAtoms" in proof, false);
  assert.equal("settlementEnvelope" in proof, false);
  assert.ok(proof.minimumReturnEnvelope);
  f.setBalance("0");
  f.setClock(now + 1000);
  const calls = f.calls.length;
  const replay = await f
    .service()
    .minimumReturn(await auth(now + 1000), { ...expected, revision: 9 });
  assert.equal(replay.observedAtMs, now);
  assert.equal(replay.timestampMs, now + 1000);
  assert.equal(f.calls.length, calls);
  assert.equal(f.confirmations, 1);
  assert.equal(f.store.receipts.size, 1);
  assert.deepEqual([...f.store.sequences.values()], ["1"]);
  assert.throws(() =>
    f.envelopes.open("source-credit", proof.minimumReturnEnvelope!),
  );
  assert.ok(!f.calls.some((v) => v.includes("history")));
  const persisted = JSON.stringify([...f.store.receipts.values()]);
  for (const secret of [
    C,
    owner,
    deposit,
    tx,
    signed.payload,
    signed.signature,
    "PRIVATE",
    "1995100",
  ])
    assert.equal(persisted.includes(secret), false);
});
function otherRoute(
  f: ReturnType<typeof fixture>,
  id = "return_2",
  address = "0x" + "4".repeat(40),
) {
  const quote = { ...f.quote, operationId: id, recipient: address };
  return {
    ...f.expected,
    operationId: id,
    depositAddress: address,
    transactionHash: "0x" + "b".repeat(64),
    quoteEnvelope: f.envelopes.seal("native-quote", {
      quote,
      settlement: quote,
    }),
  };
}
test("pending minimum evidence carries zero and explicit nonspending flags without a reusable receipt", async () => {
  const f = fixture(),
    signed = await auth(),
    baseline = await f.service().baseline(signed);
  const expected = {
    ...f.expected,
    baselineEnvelope: baseline.baselineEnvelope,
  };
  for (const [status, balance] of [
    ["PROCESSING", "1995100"],
    ["SUCCESS", "100"],
    ["SUCCESS", "990099"],
  ]) {
    f.setStatus(status!);
    f.setBalance(balance!);
    const proof = await f.service().minimumReturn(signed, expected);
    assert.equal(proof.status, "awaitingSettlement");
    assert.equal(proof.verifiedMinimumAtoms, "0");
    assert.equal(proof.observedAtMs, now);
    assert.equal(proof.minimumReturnEnvelope, undefined);
    assert.equal(proof.spendingAuthorized, false);
    assert.equal(proof.exactAmountKnown, false);
    assert.equal("creditedAtoms" in proof, false);
    assert.equal(f.store.receipts.size, 0);
  }
});
test("concurrent replicas confirm the same route only once and reject overlapping different routes", async () => {
  for (const different of [false, true]) {
    const f = fixture(),
      signed = await auth(),
      baseline = await f.service().baseline(signed);
    f.setBalance("1995100");
    const expected = {
      ...f.expected,
      baselineEnvelope: baseline.baselineEnvelope,
    };
    const other = {
      ...(different ? otherRoute(f) : f.expected),
      baselineEnvelope: baseline.baselineEnvelope,
    };
    const outcomes = await Promise.allSettled([
      f.service().minimumReturn(signed, expected),
      f.service().minimumReturn(signed, other),
    ]);
    assert.equal(
      outcomes.filter((v) => v.status === "fulfilled").length,
      different ? 1 : 2,
    );
    assert.equal(f.store.receipts.size, 1);
    assert.deepEqual([...f.store.sequences.values()], ["1"]);
  }
});
test("legacy migration is first claim only; fenced sequential snapshots retain surplus and permit outflows", async () => {
  const f = fixture(),
    signed = await auth(),
    baseline = await f.service().baseline(signed);
  const unfenced = f.envelopes.open(
    "private-balance",
    baseline.baselineEnvelope,
  ) as Record<string, unknown>;
  delete unfenced.observationSequence;
  const legacy = f.envelopes.seal("private-balance", unfenced);
  f.setBalance("1995100");
  await f
    .service()
    .minimumReturn(signed, { ...f.expected, baselineEnvelope: legacy });
  const second = otherRoute(f);
  await assert.rejects(
    f.service().minimumReturn(signed, { ...second, baselineEnvelope: legacy }),
    { code: "EARN_MINIMUM_RETURN_CONFLICT" },
  );
  await assert.rejects(
    f.service().minimumReturn(signed, {
      ...second,
      baselineEnvelope: baseline.baselineEnvelope,
    }),
    { code: "EARN_MINIMUM_RETURN_CONFLICT" },
  );
  f.setBalance("123");
  const next = await f.service().baseline(signed);
  assert.equal(next.observationSequence, "1");
  f.setBalance("1000123");
  const proof = await f.service().minimumReturn(signed, {
    ...second,
    baselineEnvelope: next.baselineEnvelope,
  });
  assert.equal(proof.verifiedMinimumAtoms, "990000");
  assert.deepEqual([...f.store.sequences.values()], ["2"]);
});
test("snapshot is rejected if a concurrent confirmation advances the sequence during the balance read", async () => {
  const f = fixture(),
    signed = await auth();
  const baseline = await f.service().baseline(signed);
  f.setBalance("990100");
  await f.service().minimumReturn(signed, {
    ...f.expected,
    baselineEnvelope: baseline.baselineEnvelope,
  });
  f.setBalanceHook(async () => {
    for (const key of f.store.sequences.keys()) f.store.sequences.set(key, "2");
  });
  await assert.rejects(f.service().baseline(signed), {
    code: "EARN_MINIMUM_RETURN_CONFLICT",
  });
});
test("minimum verification preserves quote, baseline, owner and asset checks and rejects changed replay bindings", async () => {
  for (const origin of [
    robinhoodUsdgAssetId,
    ethereumUsdcAssetId,
    "nep141:eth.omft.near",
  ]) {
    const f = fixture(origin),
      signed = await auth(),
      baseline = await f.service().baseline(signed);
    f.setBalance("1995100");
    const expected = {
      ...f.expected,
      baselineEnvelope: baseline.baselineEnvelope,
    };
    for (const patch of [
      { amountAtoms: "1000001" },
      { minimumCreditAtoms: "990001" },
      { maximumCreditAtoms: "995001" },
      { confidentialAccount: owner },
      { originAsset: privateUsdcAssetId },
      { settlementEnvelope: "exact-envelope" },
    ])
      await assert.rejects(
        f.service().minimumReturn(signed, { ...expected, ...patch }),
      );
    const value = f.envelopes.open(
      "private-balance",
      baseline.baselineEnvelope,
    ) as Record<string, unknown>;
    for (const patch of [
      { confidentialAddress: owner },
      { timestampMs: now - 60001 },
      { timestampMs: now + 601000 },
      { assetId: "wrong" },
      { authenticated: false },
      { operationScoped: true },
    ])
      await assert.rejects(
        f.service().minimumReturn(signed, {
          ...expected,
          baselineEnvelope: f.envelopes.seal("private-balance", {
            ...value,
            ...patch,
          }),
        }),
      );
    assert.equal(
      (await f.service().minimumReturn(signed, expected)).status,
      "minimumReceived",
    );
    await assert.rejects(
      f.service().minimumReturn(signed, {
        ...expected,
        transactionHash: "0x" + "c".repeat(64),
      }),
      { code: "EARN_MINIMUM_RETURN_CONFLICT" },
    );
    await assert.rejects(
      f
        .service()
        .minimumReturn(signed, { ...expected, operationId: "changed" }),
      { code: "EARN_MINIMUM_RETURN_CONFLICT" },
    );
  }
});
test("unconfirmed origin, reduced balance and missing or failed durable store fail closed with sanitized errors", async () => {
  const f = fixture(),
    signed = await auth(),
    baseline = await f.service().baseline(signed),
    expected = { ...f.expected, baselineEnvelope: baseline.baselineEnvelope };
  f.setBalance("1995100");
  f.setOriginValid(false);
  await assert.rejects(
    f.service().minimumReturn(signed, expected),
    (error: any) =>
      error.code === "EARN_MINIMUM_RETURN_UNAVAILABLE" &&
      !error.message.includes("PRIVATE"),
  );
  assert.equal(f.store.receipts.size, 0);
  f.setOriginValid(true);
  f.setBalance("99");
  await assert.rejects(f.service().minimumReturn(signed, expected));
  await assert.rejects(
    f.service({ store: undefined }).minimumReturn(signed, expected),
    { statusCode: 503 },
  );
  const broken: MinimumReturnStore = {
    async sequence() {
      throw Error("PRIVATE-DB-URL");
    },
    async receipt() {
      throw Error("PRIVATE-DB-URL");
    },
    async finish() {
      throw Error("PRIVATE-DB-URL");
    },
  };
  await assert.rejects(
    f.service({ store: broken }).minimumReturn(signed, expected),
    (error: any) =>
      error.statusCode === 503 && !error.message.includes("PRIVATE"),
  );
  await assert.rejects(f.service({ store: broken }).baseline(signed), {
    statusCode: 503,
  });
});

test("minimum capability routes to independent service with the unchanged body and fenced baseline", async () => {
  const f = fixture(),
    signed = await auth();
  const app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerEarnSettlementRoutes(app, new ConfidentialSettlement(), f.service());
  try {
    const baseline = await app.inject({
      method: "POST",
      url: "/v1/earn/native/settlement-baseline",
      payload: { signedData: signed },
    });
    assert.equal(baseline.statusCode, 200);
    assert.equal(baseline.json().observationSequence, "0");
    const payload = {
      signedData: signed,
      expected: {
        ...f.expected,
        baselineEnvelope: baseline.json().baselineEnvelope,
      },
    };
    f.setBalance("1995100");
    const proof = await app.inject({
      method: "POST",
      url: "/v1/earn/native/settlement",
      payload,
      headers: { "x-gizu-settlement-proof": "minimum-return-v1" },
    });
    assert.equal(proof.statusCode, 200);
    assert.equal(proof.json().status, "minimumReceived");
    assert.equal(proof.json().verifiedMinimumAtoms, "990000");
    assert.equal(proof.json().creditedAtoms, undefined);
    assert.equal(proof.headers["cache-control"], "no-store");
    const legacy = await app.inject({
      method: "POST",
      url: "/v1/earn/native/settlement",
      payload,
    });
    assert.equal(legacy.statusCode, 503);
  } finally {
    await app.close();
  }
});

test("obsolete history-recovery headers never request invite-only history", async () => {
  const f = fixture(),
    signed = await auth();
  const baseline = await f.service().baseline(signed);
  f.setBalance("100");
  const app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerEarnSettlementRoutes(app, new ConfidentialSettlement(), f.service());
  try {
    await app.inject({
      method: "POST",
      url: "/v1/earn/native/settlement",
      payload: {
        signedData: signed,
        expected: {
          ...f.expected,
          baselineEnvelope: baseline.baselineEnvelope,
        },
      },
      headers: {
        "x-gizu-settlement-proof": "minimum-return-v1",
        "x-gizu-return-history-recovery": "v1",
      },
    });
    assert.equal(
      f.calls.some((url) => url.includes("/account/history/")),
      false,
    );
  } finally {
    await app.close();
  }
});

test("v3 settlement seals the canonical exit scope around authenticated minimum evidence and validates archived proofs", async () => {
  const f = fixture(),
    signed = await auth(),
    baseline = await f.service().baseline(signed);
  const descriptor = vault("erc4626", 4663);
  descriptor.asset = {
    address: f.quote.token,
    symbol: "USDG",
    decimals: 6,
    assetId: f.quote.originAsset,
  };
  descriptor.descriptorHash = descriptorHash(descriptor);
  const body: EarnRegistryBodyV1 = {
    version: 1,
    revision: "1",
    issuedAtMs: 1,
    validUntilMs: 2,
    entries: [{ descriptor, depositEnabled: true }],
    executionPolicies: [
      {
        chainId: 4663,
        family: "erc4626",
        executionPolicyId: descriptor.executionPolicyId,
        actions: [
          "deposit",
          "redeem",
          "gas-bootstrap",
          "private-payout",
          "private-return",
        ],
      },
    ],
  };
  const sealedRegistryJson =
    " ".repeat(200000) +
    JSON.stringify({
      body,
      signature: await account.signMessage({ message: registryMessage(body) }),
    });
  const vaultRef = {
    vaultId: descriptor.vaultId,
    descriptorHash: descriptor.descriptorHash,
    registryRevision: "1",
  };
  const released = await EarnVaultRegistry.load(
    sealedRegistryJson,
    account.address,
    [4663],
    1,
    "0",
    { executionPolicies: body.executionPolicies },
  );
  assert.equal(
    released.resolveVault(vaultRef, "new-deposit").descriptorHash,
    descriptor.descriptorHash,
  );
  const manifests = new Map<string, string>();
  const winners = new Map<string, string>();
  const db = new PgVaultReturnArchive({
    query: async (sql: string, params?: string[]) => {
      if (sql.startsWith("insert into earn_v3_return_winners")) {
        const winner = JSON.stringify(params!.slice(1)),
          previous = winners.get(params![0]!);
        if (previous && previous !== winner) return { rowCount: 0 };
        winners.set(params![0]!, winner);
        return { rowCount: 1 };
      }
      if (sql.startsWith("insert into earn_v3_signed_manifests"))
        manifests.set(params![0]!, params![1]!);
      return {
        rows: sql.startsWith("select manifest")
          ? [{ manifest: manifests.get(params![0]!) }]
          : [],
      };
    },
  } as unknown as ConstructorParameters<typeof PgVaultReturnArchive>[0]);
  const digest = await db.putManifest(sealedRegistryJson);
  const exitTransactionHash = "0x" + "b".repeat(64);
  const service = new EarnVaultSettlement(
    key,
    account.address,
    await EarnVaultRegistry.load(),
    f.service(),
    db,
  );
  const binding = {
    vault: vaultRef,
    manifestDigest: digest,
    candidateKey: "controlled-exit",
    exitTransactionHash,
    expected: f.expected,
  };
  const request = {
    earnContractVersion: 3 as const,
    vault: vaultRef,
    operationId: f.expected.operationId,
    revision: f.expected.revision,
    owner: f.expected.sourceOwner as `0x${string}`,
    baselineEnvelope: baseline.baselineEnvelope,
    settlementEnvelope: service.sealVerifiedReturn(binding),
    signedData: signed,
  };
  f.setBalance("1995100");
  const result = await service.read(request);
  assert.equal(winners.size, 1);
  await assert.rejects(
    db.claimWinner("controlled-exit", f.expected.revision + 1, "replacement"),
    /already settled/,
  );
  const evidence = result.evidence;
  assert.equal(evidence.status, "minimumReceived");
  assert.equal(evidence.exitTransactionHash, exitTransactionHash);
  assert.deepEqual(evidence.vault, vaultRef);
  assert.ok(evidence.vaultMinimumReturnEnvelope);
  const sealed = f.envelopes.open(
    "vault-minimum-return-v3",
    evidence.vaultMinimumReturnEnvelope!,
  ) as { scope: unknown };
  assert.deepEqual(sealed.scope, evidence.scope);
  const archive = evidence.vaultMinimumReturnEnvelope!;
  const replay = await service.read({
    ...request,
    vaultMinimumReturnEnvelope: archive,
  });
  assert.deepEqual(replay.evidence.scope, evidence.scope);
  await assert.rejects(
    service.read({
      ...request,
      vaultMinimumReturnEnvelope: archive.slice(0, -3),
    }),
  );
  await assert.rejects(
    service.read({
      ...request,
      vaultMinimumReturnEnvelope: archive,
      settlementEnvelope: service.sealVerifiedReturn({
        ...binding,
        exitTransactionHash: "0x" + "c".repeat(64),
      }),
    }),
  );
  await assert.rejects(
    service.read({
      ...request,
      settlementEnvelope: service.sealVerifiedReturn({
        ...binding,
        exitTransactionHash: "0x" + "c".repeat(64),
      }),
    }),
  );
  const fixtureUrl = new URL(
    "../../../../mobile/modules/gizu-stored-signer/ios/Tests/Fixtures/vault-minimum-return-v3.json",
    import.meta.url,
  );
  const golden = JSON.parse(readFileSync(fixtureUrl, "utf8"));
  assert.deepEqual(golden.scope, evidence.scope);
  const restoredGolden = await service.read({
    ...request,
    vaultMinimumReturnEnvelope: golden.evidence.vaultMinimumReturnEnvelope,
  });
  assert.deepEqual(restoredGolden.evidence.scope, evidence.scope);
});
test("six fenced v3 origins accept only their own server quote and authenticate Base-private credit", async () => {
  const { providerAsset } =
    await import("../../../src/adapters/earn/vault-provider-assets.ts");
  for (const id of [1, 143, 4663, 8453, 42161, 43114] as const) {
    const route = providerAsset(id),
      f = fixture(route.assetId),
      signed = await auth(),
      baseline = await f.service().baseline(signed);
    const quote = { ...f.quote, chainId: id, token: route.token };
    const expected = {
      ...f.expected,
      revision: quote.revision,
      vaultQuoteVersion: 3 as const,
      transferNonce: 4,
      baselineEnvelope: baseline.baselineEnvelope,
      quoteEnvelope: f.envelopes.seal("vault-native-quote-v3", {
        quote,
        settlement: quote,
      }),
    };
    const scope = {
      version: 3,
      vault: { vaultId: "v", descriptorHash: "h", registryRevision: "1" },
      exitTransactionHash: "0x" + "c".repeat(64),
      operationId: expected.operationId,
      revision: expected.revision,
      sourceOwner: owner,
      confidentialAccount: C,
      depositAddress: deposit,
      originAsset: route.assetId,
      privateAssetId: privateUsdcAssetId,
      amountAtoms: quote.amountAtoms,
      minimumCreditAtoms: quote.minimumCreditAtoms,
      returnTransactionHash: tx,
    };
    f.setBalance("1995100");
    await assert.rejects(
      f
        .service()
        .minimumReturn(
          signed,
          { ...expected, quoteEnvelope: f.expected.quoteEnvelope },
          scope,
        ),
    );
    const proof = await f.service().minimumReturn(signed, expected, scope);
    assert.equal(proof.status, "minimumReceived");
    assert.equal(proof.assetId, privateUsdcAssetId);
    assert.equal(f.confirmations, 1);
  }
});
