import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { privateKeyToAccount } from "viem/accounts";
import { base58 } from "@scure/base";
import { hexToBytes, toHex, encodeEventTopics, erc20Abi } from "viem";
import * as gateways from "../../../src/adapters/earn/confidential-cashout.ts";
import * as routes from "../../../src/http/routes/confidential-cashout.routes.ts";
import { EarnRecoveryEnvelope } from "../../../src/adapters/earn/recovery-envelope.ts";
import { observedAuroraFeeQualification } from "../../../src/adapters/earn/fee-policy.ts";
const C = "0x1000000000000000000000000000000000000001";
const R = "0x2000000000000000000000000000000000000002";
const at = Date.parse("2026-11-05T12:00:00Z");
const source =
  "nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near";
const destination =
  "nep141:hood-0x5fc5360d0400a0fd4f2af552add042d716f1d168.omft.near";
const auth = {
  standard: "erc191",
  payload: "auth",
  signature: "secp256k1:" + "1".repeat(87),
};
const tx = "0x" + "b".repeat(64);
function fixture() {
  const bindings = new Map<string, string>();
  const coordination = {
    bind: async (scope: string, identity: unknown, binding: unknown) => {
      const key = scope + JSON.stringify(identity),
        value = JSON.stringify(binding);
      if (bindings.has(key) && bindings.get(key) !== value)
        throw Error("Receipt already consumed");
      bindings.set(key, value);
    },
  };
  const message = {
    signer_id: C,
    verifying_contract: "intents.far",
    nonce: Buffer.alloc(32, 1).toString("base64"),
    deadline: new Date(at + 240000).toISOString(),
    intents: [
      {
        intent: "transfer",
        receiver_id: "deposit",
        tokens: { ["imt:" + "a".repeat(64) + ":" + source]: "1000000" },
      },
    ],
  };
  const providers = {
    authenticate: async () => C,
    balance: async () => ({
      available: "3000000",
      confidentialAddress: C,
      assetId: source,
      timestampMs: at,
      authenticated: true,
      operationScoped: false,
    }),
    quote: async (request: any) => ({
      quoteRequest: { ...request },
      signature: "provider",
      quote: {
        depositAddress: "deposit",
        amountIn: request.amount,
        amountOut: "990000",
        minAmountOut: "980000",
        deadline: new Date(at + 240000).toISOString(),
      },
    }),
    intent: async () => ({
      standard: "erc191",
      payload: JSON.stringify(message),
    }),
    verify: async () => C,
    history: async () => {
      throw Error("History is unavailable");
    },
    routeStatus: async () => ({ status: "SUCCESS" }),
    confirmReceipt: async (_q: any, hash: string) => ({
      transactionHash: hash,
      receivedAtoms: "990000",
      blockNumber: "101",
      blockHash: "0x" + "c".repeat(64),
      logIndex: 7,
    }),
    reference: async () => ({
      referenceBlock: "100",
      referenceHash: "0x" + "a".repeat(64),
      initialDestinationAtoms: "0",
    }),
    confirm: async (_q: any, hash: string, amount: string) => ({
      transactionHash: hash,
      receivedAtoms: amount,
      blockNumber: "101",
      blockHash: "0x" + "c".repeat(64),
      logIndex: 7,
    }),
  };
  const config = { recoveryKey: "ab".repeat(32), coordination };
  const Constructor = (gateways as any).ConfidentialPrivateFundingGateway;
  assert.equal(
    typeof Constructor,
    "function",
    "private funding gateway must exist",
  );
  const create = () => new Constructor(config, providers, () => at);
  const prepare = {
    operationId: "deposit_1_0",
    amountAtoms: "1000000",
    recipient: R,
    signedData: auth,
  };
  const status = (p: any) => ({
    recoveryEnvelope: p.recoveryEnvelope,
    signedData: auth,
    submittedIntent: { ...p.intent, signature: auth.signature },
    intentHash: "intent1",
    destinationTransactionHash: tx,
  });
  return {
    create,
    gateway: create(),
    providers,
    config,
    coordination,
    bindings,
    message,
    prepare,
    status,
  };
}
test("private funding directly prepares advanced exact-input Monad USDC to Robinhood USDG", async () => {
  const f = fixture(),
    p = await f.gateway.prepare(f.prepare);
  assert.equal(p.destinationChainId, 4663);
  assert.equal(
    p.destinationToken.toLowerCase(),
    "0x5fc5360d0400a0fd4f2af552add042d716f1d168",
  );
  assert.equal(p.destinationRecipient, R);
  assert.equal(p.assetId, source);
  assert.equal(p.destinationAssetId, destination);
  assert.equal(p.amountAtoms, "1000000");
  assert.equal(p.providerFeeBps, 0);
  assert.equal(p.quoteRequest.destinationAsset, destination);
  assert.equal(p.quoteRequest.swapType, "EXACT_INPUT");
  assert.equal(p.quoteRequest.confidentiality, "advanced");
  assert.equal(p.quoteRequest.slippageTolerance, 100);
  assert.equal(p.quoteRequest.appFees, undefined);
  assert.equal(Date.parse(JSON.parse(p.intent.payload).deadline), at + 60000);
});
test("version 2 private funding pins Ethereum USDC and resumes from its sealed profile", async () => {
  const f = fixture();
  const p = await f.gateway.prepare({
    ...f.prepare,
    version: 2,
    profileChainId: 1,
  });
  assert.equal(p.version, 2);
  assert.equal(p.profileChainId, 1);
  assert.equal(p.destinationChainId, 1);
  assert.equal(
    p.destinationToken.toLowerCase(),
    "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  );
  assert.equal(
    p.destinationAssetId,
    "nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near",
  );
  assert.equal(p.quoteRequest.originAsset, source);
  assert.equal(p.quoteRequest.destinationAsset, p.destinationAssetId);
  const paid = await f.create().status(f.status(p));
  assert.equal(paid.status, "paid");
  assert.equal(paid.destinationChainId, 1);
  assert.equal(paid.receivedAtoms, "990000");
});
test("Ethereum private funding uses the qualified payoutEthereum fee policy", async () => {
  const f = fixture();
  const quote = f.providers.quote;
  f.providers.quote = async (request: any) => {
    const response = await quote(request);
    response.quoteRequest.appFees = [
      { recipient: "widget_collect.sputnik-dao.near", fee: 4 },
    ];
    response.quoteRequest.referral = null;
    return response;
  };
  const gateway = new gateways.ConfidentialPrivateFundingGateway(
    {
      ...f.config,
      auroraFeeQualification: {
        version: "operator-qualified-ethereum-fixture",
        routes: {
          payoutEthereum: {
            collectors: [
              { recipient: "widget_collect.sputnik-dao.near", maximumBps: 4 },
            ],
            maximumTotalBps: 4,
            referral: null,
            integratorFeeBps: 0,
            applicationFeeAtoms: "0",
            qualificationReference: "operator-approved-ethereum-fixture",
          },
        },
      },
    },
    f.providers,
    () => at,
  );
  const p = await gateway.prepare({
    ...f.prepare,
    version: 2,
    profileChainId: 1,
  });
  assert.equal(p.feePolicy.route, "payoutEthereum");
  assert.equal(p.providerFeeBps, 4);
});
test("private funding requires a versioned allowlisted profile and cashout cannot select it", async () => {
  const f = fixture();
  for (const extra of [
    { profileChainId: 1 },
    { version: 1, profileChainId: 1 },
    { version: 2, profileChainId: 143 },
    { version: 2 },
  ]) {
    await assert.rejects(f.gateway.prepare({ ...f.prepare, ...extra }));
  }
  const app = Fastify({ logger: false });
  routes.registerConfidentialPrivateFundingRoutes(app, f.gateway);
  routes.registerConfidentialCashoutRoutes(
    app,
    new gateways.ConfidentialCashoutGateway(f.config, f.providers, () => at),
  );
  try {
    const success = await app.inject({
      method: "POST",
      url: "/v1/earn/native/private-funding/prepare",
      payload: { ...f.prepare, version: 2, profileChainId: 1 },
    });
    assert.equal(success.statusCode, 200);
    assert.equal(success.json().destinationChainId, 1);
    for (const extra of [
      { profileChainId: 1 },
      { version: 1, profileChainId: 1 },
      { version: 2, profileChainId: 143 },
      { version: 2 },
      { version: 2, profileChainId: 1, destinationToken: C },
    ]) {
      const denied = await app.inject({
        method: "POST",
        url: "/v1/earn/native/private-funding/prepare",
        payload: { ...f.prepare, ...extra },
      });
      assert.equal(denied.statusCode, 400);
    }
    const cashout = await app.inject({
      method: "POST",
      url: "/v1/earn/native/cashout/prepare",
      payload: { ...f.prepare, version: 2, profileChainId: 1 },
    });
    assert.equal(cashout.statusCode, 400);
  } finally {
    await app.close();
  }
});
test("private funding binds the same qualified service fees as its preview", async () => {
  const f = fixture();
  const quote = f.providers.quote;
  f.providers.quote = async (request: any) => {
    const response: any = await quote(request);
    response.quoteRequest.appFees = [
      { fee: 25, recipient: "widget_collect.sputnik-dao.near" },
      {
        recipient:
          "2238fd089f1c92b206c218cd16b8676cb98964e0d50f8ab729c6396a81e07805",
        fee: 20,
      },
    ];
    response.quoteRequest.referral = "aurora-jh500bnyo9";
    return response;
  };
  const gateway = new gateways.ConfidentialPrivateFundingGateway(
    { ...f.config, auroraFeeQualification: observedAuroraFeeQualification },
    f.providers,
    () => at,
  );
  const prepared = await gateway.prepare(f.prepare);
  assert.equal(prepared.providerFeeBps, 45);
  assert.equal(prepared.feePolicy.route, "payoutRobinhood");
  assert.equal(prepared.feePolicy.totalBps, 45);
  assert.equal(prepared.feePolicy.integratorFeeBps, 0);
  assert.equal(prepared.feePolicy.applicationFeeAtoms, "0");
  assert.equal(prepared.minimumDestinationAtoms, "980000");
  const recovered: any = new EarnRecoveryEnvelope(f.config.recoveryKey).open(
    "confidential-private-funding",
    prepared.recoveryEnvelope,
  );
  assert.deepEqual(recovered.feePolicy, prepared.feePolicy);
  f.providers.quote = async (request: any) => {
    const response: any = await quote(request);
    response.quoteRequest.appFees = [{ recipient: "unqualified.near", fee: 1 }];
    response.quoteRequest.referral = "aurora-jh500bnyo9";
    return response;
  };
  await assert.rejects(gateway.prepare(f.prepare));
});
test("saved signed private funding reconciles through route and receipt when history access is unavailable", async () => {
  const f = fixture();
  let route = "PROCESSING";
  Object.assign(f.providers, {
    history: async () => {
      throw new Error("History is invite-only for now");
    },
    routeStatus: async () => ({ status: route }),
    confirmReceipt: async (quote: any, hash: string) =>
      f.providers.confirm(quote, hash, "990000"),
  });
  // Existing sealed preparation and exact signed bytes survive a server restart.
  const prepared = await f.gateway.prepare(f.prepare);
  const signed = f.status(prepared);
  const pending = await f.create().status(signed);
  assert.equal(pending.status, "pending");
  assert.equal(pending.verification, "signed-route-receipt-v1");
  assert.equal(pending.receivedAtoms, "0");
  route = "SUCCESS";
  const waiting = await f
    .create()
    .status({ ...signed, destinationTransactionHash: undefined });
  assert.equal(waiting.status, "awaitingReceipt");
  assert.equal(waiting.receivedAtoms, "0");
  const paid = await f.create().status(signed);
  assert.equal(paid.status, "paid");
  assert.equal(paid.receivedAtoms, "990000");
  assert.equal(
    (await f.create().status({ ...signed, intentHash: undefined })).status,
    "paid",
  );
  await assert.rejects(
    f.create().status({
      ...signed,
      submittedIntent: { ...signed.submittedIntent, payload: "changed" },
    }),
  );
});

test("private funding shares an investment recipient across sources but claims each receipt only once", async () => {
  const f = fixture();
  Object.assign(f.providers, {
    history: async () => {
      throw new Error("History unavailable");
    },
    routeStatus: async () => ({ status: "SUCCESS" }),
    confirmReceipt: async (quote: any, hash: string) =>
      f.providers.confirm(quote, hash, "990000"),
  });
  const first = await f.gateway.prepare(f.prepare);
  assert.equal((await f.gateway.status(f.status(first))).status, "paid");
  f.message.nonce = Buffer.alloc(32, 2).toString("base64");
  const second = await f.gateway.prepare({
    ...f.prepare,
    operationId: "deposit_second_source",
  });
  await assert.rejects(f.gateway.status(f.status(second)), /consumed/);
  const secondTx = "0x" + "c".repeat(64);
  const paid = await f.gateway.status({
    ...f.status(second),
    destinationTransactionHash: secondTx,
  });
  assert.equal(paid.status, "paid");
  assert.equal(paid.receipt.transactionHash, secondTx);
});

test("private funding and cashout recovery domains reject one another and the legacy engine domain stays distinct", async () => {
  const f = fixture(),
    cashout = new gateways.ConfidentialCashoutGateway(
      f.config,
      f.providers,
      () => at,
    );
  const privateQuote = await f.gateway.prepare(f.prepare),
    publicQuote = await cashout.prepare(f.prepare);
  assert.equal(publicQuote.destinationChainId, 143);
  assert.equal(
    publicQuote.quoteRequest.destinationAsset,
    "nep245:v2_1.omni.hot.tg:143_2dmLwYWkCQKyTjeUPAsGJuiVLbFx",
  );
  await assert.rejects(cashout.status(f.status(privateQuote)));
  await assert.rejects(f.gateway.status(f.status(publicQuote)));
});
for (const change of [
  "source",
  "asset",
  "stale",
  "unauthenticated",
  "operationScoped",
  "insufficient",
] as const)
  test(`private funding rejects ${change} balance evidence`, async () => {
    const f = fixture(),
      balance: any = await f.providers.balance();
    if (change === "source") balance.confidentialAddress = R;
    if (change === "asset") balance.assetId = destination;
    if (change === "stale") balance.timestampMs = at - 60001;
    if (change === "unauthenticated") balance.authenticated = false;
    if (change === "operationScoped") balance.operationScoped = true;
    if (change === "insufficient") balance.available = "999999";
    f.providers.balance = async () => balance;
    await assert.rejects(f.gateway.prepare(f.prepare));
  });
for (const change of [
  "destination",
  "recipient",
  "origin",
  "confidentiality",
  "slippage",
  "fees",
  "quoteFees",
  "responseFees",
  "feeBps",
  "minimum",
  "extraEffect",
] as const)
  test(`private funding rejects changed quote ${change}`, async () => {
    const f = fixture(),
      quote = f.providers.quote;
    f.providers.quote = async (request: any) => {
      const response: any = await quote(request);
      if (change === "destination")
        response.quoteRequest.destinationAsset = source;
      if (change === "recipient") response.quoteRequest.recipient = C;
      if (change === "origin") response.quoteRequest.originAsset = destination;
      if (change === "confidentiality")
        response.quoteRequest.confidentiality = "standard";
      if (change === "slippage") response.quoteRequest.slippageTolerance = 101;
      if (change === "fees")
        response.quoteRequest.appFees = [{ recipient: R, fee: 100 }];
      if (change === "quoteFees")
        response.quote.appFees = [{ recipient: R, fee: 1 }];
      if (change === "responseFees")
        response.appFees = [{ recipient: R, fee: 1 }];
      if (change === "feeBps") response.quoteRequest.feeBps = 1;
      if (change === "minimum") response.quote.minAmountOut = "1000001";
      if (change === "extraEffect")
        response.quoteRequest.customRecipientMsg = "changed";
      return response;
    };
    await assert.rejects(f.gateway.prepare(f.prepare));
  });
for (const change of [
  "signer",
  "debit",
  "asset",
  "receiver",
  "nonce",
  "duplicate",
  "extraIntent",
  "extraField",
] as const)
  test(`private funding rejects unsigned intent ${change}`, async () => {
    const f = fixture(),
      m: any = f.message;
    if (change === "signer") m.signer_id = R;
    if (change === "debit")
      m.intents[0].tokens[Object.keys(m.intents[0].tokens)[0]!] = "999999";
    if (change === "asset")
      m.intents[0].tokens = {
        ["imt:" + "a".repeat(64) + ":" + destination]: "1000000",
      };
    if (change === "receiver") m.intents[0].receiver_id = R;
    if (change === "nonce") m.nonce = "bad";
    if (change === "extraIntent") m.intents.push(m.intents[0]);
    if (change === "extraField") m.extra = "unexpected";
    if (change === "duplicate")
      f.providers.intent = async () => ({
        standard: "erc191",
        payload: JSON.stringify(m).replace(
          '"signer_id":',
          '"signer_id":"' + R + '","signer_id":',
        ),
      });
    await assert.rejects(f.gateway.prepare(f.prepare));
  });
for (const change of [
  "readAuth",
  "signedBytes",
  "signedSigner",
  "receipt",
  "belowMinimum",
  "transaction",
  "logIndex",
] as const)
  test(`private funding denies changed ${change} settlement evidence without history`, async () => {
    const f = fixture(),
      p = await f.gateway.prepare(f.prepare),
      input: any = f.status(p);
    if (change === "readAuth") f.providers.authenticate = async () => R;
    if (change === "signedBytes") input.submittedIntent.payload += " ";
    if (change === "signedSigner") f.providers.verify = async () => R;
    const confirm = f.providers.confirmReceipt;
    f.providers.confirmReceipt = async (q: any, hash: string) => {
      if (change === "receipt") throw Error("Noncanonical receipt");
      const receipt = await confirm(q, hash);
      if (change === "belowMinimum") receipt.receivedAtoms = "1";
      if (change === "transaction")
        receipt.transactionHash = "0x" + "f".repeat(64);
      if (change === "logIndex") receipt.logIndex = -1;
      return receipt;
    };
    await assert.rejects(f.gateway.status(input));
  });
test("private funding route never accepts destination overrides and returns private generic failures", async () => {
  const f = fixture(),
    register = (routes as any).registerConfidentialPrivateFundingRoutes;
  assert.equal(typeof register, "function");
  const app = Fastify({ logger: false });
  register(app, f.gateway);
  try {
    const success = await app.inject({
      method: "POST",
      url: "/v1/earn/native/private-funding/prepare",
      payload: f.prepare,
    });
    assert.equal(success.statusCode, 200);
    assert.equal(success.headers["cache-control"], "no-store");
    for (const extra of [
      { destinationChainId: 143 },
      { destinationAsset: source },
      { destinationToken: C },
    ]) {
      const denied = await app.inject({
        method: "POST",
        url: "/v1/earn/native/private-funding/prepare",
        payload: { ...f.prepare, ...extra },
      });
      assert.equal(denied.statusCode, 400);
      assert.deepEqual(denied.json(), {
        code: "INVALID_PRIVATE_FUNDING_REQUEST",
      });
    }
    f.providers.authenticate = async () => {
      throw Error("secret account " + C);
    };
    const failed = await app.inject({
      method: "POST",
      url: "/v1/earn/native/private-funding/prepare",
      payload: f.prepare,
    });
    assert.equal(failed.statusCode, 503);
    assert.equal(
      failed.json().code,
      "CONFIDENTIAL_PRIVATE_FUNDING_UNAVAILABLE",
    );
    assert.ok(!failed.body.includes(C));
  } finally {
    await app.close();
  }
});
test("private funding sealed route binding cannot be confused with Monad cashout metadata", async () => {
  const f = fixture(),
    p = await f.gateway.prepare(f.prepare);
  const envelope = new EarnRecoveryEnvelope("ab".repeat(32));
  const changed = { ...p, destinationChainId: 143, destinationAssetId: source };
  await assert.rejects(
    f.gateway.status({
      ...f.status(p),
      recoveryEnvelope: envelope.seal(
        "confidential-private-funding" as any,
        changed,
      ),
    }),
  );
});
test("private funding preparation never outlives its exact signer deadline", async () => {
  const f = fixture();
  f.message.deadline = new Date(at + 20000).toISOString();
  const p = await f.gateway.prepare(f.prepare);
  assert.equal(p.expiresAtMs, at + 20000);
});
test("private funding receipt commitments share the existing global event scope", async () => {
  const f = fixture(),
    p = await f.gateway.prepare(f.prepare);
  await f.coordination.bind(
    "confidential-cashout-receipt",
    {
      chainId: 4663,
      token: p.destinationToken,
      transactionHash: tx,
      logIndex: 7,
    },
    { purpose: "another-payout", operationId: "previous" },
  );
  await assert.rejects(f.gateway.status(f.status(p)), /consumed/);
});
async function signedReadAndIntent() {
  const account = privateKeyToAccount(
    ("0x" + "00".repeat(31) + "01") as `0x${string}`,
  );
  const signer = account.address.toLowerCase();
  async function sign(payload: string) {
    const bytes = hexToBytes(await account.signMessage({ message: payload }));
    bytes[64]! -= 27;
    return {
      standard: "erc191",
      payload,
      signature: "secp256k1:" + base58.encode(bytes),
    };
  }
  const nonce = Buffer.alloc(32);
  Buffer.from("5628f6c600", "hex").copy(nonce);
  nonce.writeBigUInt64LE(BigInt(at + 300000) * 1000000n, 9);
  nonce.writeBigUInt64LE(BigInt(at) * 1000000n, 17);
  const read = await sign(
    JSON.stringify({
      deadline: new Date(at + 300000).toISOString(),
      intents: [],
      nonce: nonce.toString("base64"),
      signer_id: signer,
      verifying_contract: "intents.near",
    }),
  );
  return { signer, read, sign };
}
for (const profile of [4663, 1, 143] as const)
  for (const receiptOnly of [profile === 143])
    for (const change of [
      "none",
      "wrongChain",
      "wrongToken",
      "wrongRecipient",
      "wrongAmount",
      "failedReceipt",
      "notFinal",
      "referenceReorg",
      "receiptReorg",
      "staleReceipt",
      "beforeReference",
      "duplicateTransfer",
      "transactionMismatch",
      "reorgAfter",
    ] as const)
      test(`${receiptOnly ? "cashout receipt" : `private funding ${profile}`} production RPC verifies the chain-specific canonical transfer: ${change}`, async (t) => {
        const f = fixture(),
          { signer, read, sign } = await signedReadAndIntent();
        const token = receiptOnly
          ? "0x754704bc059f8c67012fed69bc8a327a5aafb603"
          : profile === 1
            ? "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
            : "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
        const chainId = profile;
        let prepared = false,
          receiptBlockReads = 0;
        const rpc = receiptOnly
          ? "https://rpc.monad.xyz/"
          : "https://private-funding-rpc.test/";
        t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
          const path = String(url),
            body = init?.body ? JSON.parse(String(init.body)) : undefined;
          let result: any;
          if (path === rpc) {
            if (body.method === "eth_chainId")
              result = toHex(
                change === "wrongChain" && prepared
                  ? receiptOnly
                    ? 4663
                    : 143
                  : chainId,
              );
            else if (body.method === "eth_call")
              result = toHex(0n, { size: 32 });
            else if (body.method === "eth_getBlockByNumber") {
              const isReference =
                body.params[0] === "0x64" ||
                (!prepared && body.params[0] === "finalized");
              const isReceipt = body.params[0] === "0x65";
              if (isReceipt) receiptBlockReads++;
              result = {
                number: isReference
                  ? "0x64"
                  : isReceipt
                    ? "0x65"
                    : change === "notFinal"
                      ? "0x64"
                      : "0x66",
                hash:
                  "0x" +
                  (isReference
                    ? change === "referenceReorg" && prepared
                      ? "d"
                      : "a"
                    : isReceipt
                      ? change === "receiptReorg" ||
                        (change === "reorgAfter" && receiptBlockReads > 1)
                        ? "d"
                        : "c"
                      : "e"
                  ).repeat(64),
                timestamp: toHex(
                  BigInt(
                    (at -
                      (change === "staleReceipt" && isReceipt ? 60000 : 0)) /
                      1000,
                  ),
                ),
                transactions: [],
              };
            } else if (body.method === "eth_getTransactionReceipt") {
              const log = {
                address:
                  change === "wrongToken"
                    ? receiptOnly
                      ? "0x5fc5360d0400a0fd4f2af552add042d716f1d168"
                      : "0x754704bc059f8c67012fed69bc8a327a5aafb603"
                    : token,
                data: toHex(
                  change === "wrongAmount"
                    ? 979999n
                    : receiptOnly
                      ? 995012n
                      : 990000n,
                  {
                    size: 32,
                  },
                ),
                topics: encodeEventTopics({
                  abi: erc20Abi,
                  eventName: "Transfer",
                  args: {
                    from: C as `0x${string}`,
                    to: (change === "wrongRecipient"
                      ? signer
                      : R) as `0x${string}`,
                  },
                }),
                transactionHash: tx,
                blockHash: "0x" + "c".repeat(64),
                blockNumber: "0x65",
                logIndex: "0x7",
                transactionIndex: "0x0",
                removed: false,
              };
              result = {
                transactionHash:
                  change === "transactionMismatch" ? "0x" + "d".repeat(64) : tx,
                blockHash: "0x" + "c".repeat(64),
                blockNumber: change === "beforeReference" ? "0x64" : "0x65",
                status: change === "failedReceipt" ? "0x0" : "0x1",
                transactionIndex: "0x0",
                gasUsed: "0x1",
                cumulativeGasUsed: "0x1",
                effectiveGasPrice: "0x1",
                from: C,
                to: R,
                type: "0x2",
                logs:
                  change === "duplicateTransfer"
                    ? [log, { ...log, logIndex: "0x8" }]
                    : [log],
              };
            } else throw Error("Unexpected RPC method " + body.method);
            return Response.json({ jsonrpc: "2.0", id: body.id, result });
          }
          if (path.includes("/auth/authenticate/"))
            result = { accessToken: "test-session" };
          else if (path.includes("/tokens/"))
            result = {
              tokens: [
                {
                  blockchain: "base",
                  symbol: "USDC",
                  decimals: 6,
                  contractAddress: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                  assetId: source,
                },
              ],
            };
          else if (path.includes("/account/balances/"))
            result = {
              balances: [
                { source: "private", tokenId: source, available: "3000000" },
              ],
            };
          else if (path.includes("/quote/"))
            result = await f.providers.quote(body);
          else if (path.includes("/status/")) result = { status: "SUCCESS" };
          else if (path.includes("/generate-intent/"))
            result = {
              intent: {
                standard: "erc191",
                payload: JSON.stringify({ ...f.message, signer_id: signer }),
              },
            };
          else if (path.includes("/account/history/"))
            throw Error("History not allowed");
          else throw Error("Unexpected provider route");
          return Response.json(result);
        });
        const Gateway = receiptOnly
          ? gateways.ConfidentialCashoutGateway
          : (gateways as any).ConfidentialPrivateFundingGateway;
        const gateway = new Gateway(
          {
            ...f.config,
            auroraApiKey: "test-only",
            robinhoodRpcUrl: rpc,
            ethereumRpcUrl: rpc,
          },
          undefined,
          () => at,
        );
        const p = await gateway.prepare(
          {
            ...f.prepare,
            signedData: read,
            ...(profile === 1 ? { version: 2, profileChainId: 1 } : {}),
          },
          receiptOnly,
        );
        prepared = true;
        const input = {
          ...f.status(p),
          signedData: read,
          submittedIntent: await sign(p.intent.payload),
        };
        if (change === "none" || (profile === 4663 && change === "notFinal")) {
          const paid = await gateway.status(input, receiptOnly);
          assert.equal(paid.status, "paid");
          if (receiptOnly) assert.equal(paid.receivedAtoms, "995012");
        } else await assert.rejects(gateway.status(input, receiptOnly));
      });
test("v3 sealed private balance payouts restore only for the approved vault, cycle and slot across all six destinations", async () => {
  const { providerAsset } =
    await import("../../../src/adapters/earn/vault-provider-assets.ts");
  const { vault } = await import("../../fixtures/earn-vaults.ts");
  for (const chain of [1, 143, 4663, 8453, 42161, 43114] as const) {
    const f = fixture(),
      route = providerAsset(chain),
      row = vault("erc4626", chain);
    const ref = {
      vaultId: row.vaultId,
      descriptorHash: row.descriptorHash,
      registryRevision: "1",
    };
    const allocation = {
      cycleIndex: 0,
      journeyId: "journey",
      leg: "invest:0",
      distribution: { version: 1, weightsBps: [10000] },
    };
    const service = new gateways.ConfidentialPrivateFundingGateway(
      {
        ...f.config,
        auroraFeeQualification: {
          version: "test",
          routes: {
            [route.payoutFeeRoute]: {
              collectors: [{ recipient: "named", maximumBps: 2 }],
              maximumTotalBps: 2,
              referral: null,
              integratorFeeBps: 0,
              applicationFeeAtoms: "0",
              qualificationReference: "fixture",
            },
          },
        },
      },
      f.providers,
      () => at,
    );
    const originalQuote = f.providers.quote;
    f.providers.quote = async (request) => {
      const result = await originalQuote(request);
      result.quote.amountOut = "1050000";
      result.quote.minAmountOut = "1010000";
      return result;
    };
    const p = await service.prepareVault(chain, ref, {
      ...f.prepare,
      allocation,
    });
    assert.equal(p.minimumDestinationAtoms, "1010000");
    assert.equal(p.destinationChainId, chain);
    assert.equal(p.destinationToken.toLowerCase(), route.token.toLowerCase());
    const m = { operationId: "deposit_1", leg: "invest:0", recipient: R },
      saved = { ...f.status(p), revision: 1 };
    assert.equal(
      (await service.restoreVaultMember(chain, ref, m, saved, allocation))
        .operationId,
      p.operationId,
    );
    await assert.rejects(
      service.restoreVaultMember(chain, ref, m, saved, {
        ...allocation,
        cycleIndex: 1,
      }),
    );
  }
});

test("private gas subleg uses qualified native units, the same saved wallet and an exclusive split budget", async () => {
  const { zeroAddress } = await import("viem");
  const { providerAsset } =
    await import("../../../src/adapters/earn/vault-provider-assets.ts");
  const { vault } = await import("../../fixtures/earn-vaults.ts");
  const f = fixture(),
    chain = 43114,
    d = vault("erc4626", chain),
    route = providerAsset(chain);
  const ref = {
    vaultId: d.vaultId,
    descriptorHash: d.descriptorHash,
    registryRevision: "1",
  };
  const gas = {
    chainId: chain as 43114,
    address: zeroAddress,
    kind: "native" as const,
    delivery: "direct-native" as const,
    assetId: "nep141:test-gas.near",
    symbol: "AVAX",
    decimals: 18,
    feeRoute: "gasReserve43114" as const,
  };
  const rule = {
    collectors: [{ recipient: "named", maximumBps: 2 }],
    maximumTotalBps: 2,
    referral: null,
    integratorFeeBps: 0 as const,
    applicationFeeAtoms: "0" as const,
    qualificationReference: "fixture",
  };
  const service = new gateways.ConfidentialPrivateFundingGateway(
    {
      ...f.config,
      gasAssets: [gas],
      auroraFeeQualification: {
        version: "test",
        routes: { [gas.feeRoute]: rule, [route.payoutFeeRoute]: rule },
      },
    },
    f.providers,
    () => at,
  );
  const allocation = {
    cycleIndex: 1,
    journeyId: "gas-fixture",
    leg: "invest:0",
    distribution: { version: 1, weightsBps: [10000] },
    suballocation: {
      purpose: "gas-reserve" as const,
      distributionBudgetAtoms: "2000000",
      slotGasInputUsdcAtoms: "1000000",
    },
  };
  const original = f.providers.quote;
  f.providers.quote = async (req) => {
    const out = await original(req);
    assert.equal(req.destinationAsset, gas.assetId);
    out.quote.minAmountOut = "190000000000";
    out.quote.amountOut = "200000000000";
    return out;
  };
  const p = await service.prepareVault(chain, ref, {
    ...f.prepare,
    operationId: "deposit_1_0_gas",
    allocation,
  });
  assert.equal(p.destinationToken, zeroAddress);
  assert.equal(p.feePolicy.route, gas.feeRoute);
  assert.equal(p.minimumDestinationAtoms, "190000000000");
  const member = {
      operationId: "deposit_1",
      leg: "invest:0",
      recipient: R,
      suballocation: allocation.suballocation,
    },
    saved = { ...f.status(p), revision: 1 };
  await service.restoreVaultMember(chain, ref, member, saved, allocation);
  const { settleVaultSubleg } =
    await import("../../../src/http/routes/earn-vault-subleg.routes.ts");
  const { OperationCoordinator } =
    await import("../../../src/adapters/earn/operation-coordinator.ts");
  const hash = "0x" + "7".repeat(64),
    blockHash = "0x" + "8".repeat(64),
    target = R,
    value = 195000000000n;
  f.providers.routeStatus = async () => ({
    status: "SUCCESS",
    swapDetails: { destinationChainTxHashes: [{ hash }] },
  });
  const rpc = {
    getChainId: async () => chain,
    getTransaction: async () => ({
      hash,
      to: target,
      from: C,
      input: "0x",
      value,
      blockHash,
      blockNumber: 101n,
    }),
    getTransactionReceipt: async () => ({
      transactionHash: hash,
      status: "success",
      to: target,
      from: C,
      blockHash,
      blockNumber: 101n,
    }),
    getBlock: async (o: any) =>
      o.blockTag
        ? { number: 102n }
        : o.blockNumber === 100n
          ? { number: 100n, hash: p.referenceHash }
          : {
              number: 101n,
              hash: blockHash,
              transactions: [hash],
              timestamp: BigInt(Math.floor(at / 1000) + 1),
            },
    getCode: async () => "0x",
    request: async () => ({
      type: "CALL",
      from: C,
      to: target,
      input: "0x",
      value: "0x" + value.toString(16),
    }),
  };
  const commitments = new Map<string, string>();
  const coordination = new OperationCoordinator(
    {
      async bind() {
        throw Error();
      },
      async bindMany(rows) {
        if (
          rows.some(
            (r) =>
              commitments.has(r.opaqueKey) &&
              !r.commitments.includes(commitments.get(r.opaqueKey)!),
          )
        )
          return false;
        for (const r of rows) commitments.set(r.opaqueKey, r.commitments[0]!);
        return true;
      },
    },
    "11".repeat(32),
  );
  const deps = {
    gasAssets: [gas],
    privateGateway: service,
    fundedGateway: {} as never,
    client: () => rpc as never,
    resolve: async () => d,
    coordination,
  };
  const body = {
    earnContractVersion: 3 as const,
    vault: ref,
    journeyId: allocation.journeyId,
    cycleIndex: 1,
    distribution: { version: 1 as const, weightsBps: [10000] },
    member: { ...member, kind: "private" as const },
    child: saved,
  };
  const paid = await settleVaultSubleg(body, deps);
  assert.equal(paid.status, "confirmed");
  if (paid.status === "confirmed") {
    assert.equal(paid.receivedAtoms, value.toString());
    assert.equal(paid.provider.depositId, p.depositId);
    assert.equal(paid.receipt.kind, "direct-native");
  }
  assert.deepEqual(await settleVaultSubleg(body, deps), paid);
  await assert.rejects(
    settleVaultSubleg(
      { ...body, member: { ...body.member, recipient: C } },
      deps,
    ),
  );

  await assert.rejects(
    service.restoreVaultMember(
      chain,
      ref,
      { ...member, suballocation: undefined },
      saved,
      allocation,
    ),
  );
  await assert.rejects(
    service.prepareVault(chain, ref, {
      ...f.prepare,
      allocation: { ...allocation, suballocation: undefined },
    }),
  );
});
