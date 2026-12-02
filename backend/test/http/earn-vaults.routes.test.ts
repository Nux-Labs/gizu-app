import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { validatorCompiler } from "@fastify/type-provider-zod";
import { registerEarnVaultRoutes } from "../../src/http/routes/earn-vaults.routes.ts";
import { owner, vault, reader, router } from "../fixtures/earn-vaults.ts";
import { Erc4626VaultAdapter } from "../../src/adapters/earn/erc4626.ts";
const descriptor = vault();
const ref = {
  vaultId: descriptor.vaultId,
  descriptorHash: descriptor.descriptorHash,
  registryRevision: "1",
};
const common = {
  earnContractVersion: 3,
  vault: ref,
  operationId: "op1",
  revision: 1,
  owner,
  deadline: "1100",
};
test("strict bodies, approved bounds and saved Max share count", async () => {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  const adapter = new Erc4626VaultAdapter(reader());
  registerEarnVaultRoutes(app, {
    resolve: async () => descriptor,
    read: () => adapter,
    execution: () => ({ adapter, router, slippageBps: 0, zeroReset: true }),
  });
  const post = (body: object) =>
    app.inject({ method: "POST", url: "/v1/earn/v3/plan", payload: body });
  const deposit = {
    ...common,
    action: "deposit",
    assetsAtoms: "100",
    minSharesAtoms: "1",
  };
  assert.equal((await post(deposit)).statusCode, 200);
  assert.equal(
    (await post({ ...deposit, earnContractVersion: 2 })).statusCode,
    400,
  );
  assert.equal((await post({ ...deposit, router })).statusCode, 400);
  assert.equal(
    (await post({ ...deposit, minSharesAtoms: "1000000000000000001" }))
      .statusCode,
    409,
  );
  const redeem = await post({
    ...common,
    action: "redeem",
    sharesAtoms: "100",
    minAssetsAtoms: "1",
  });
  assert.equal(redeem.statusCode, 200);
  assert.equal(redeem.json().sharesAtoms, "100");
  await app.close();
});
test("balance reads are vault-bound and survive disabled admission", async () => {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  const adapter = new Erc4626VaultAdapter(reader());
  registerEarnVaultRoutes(app, {
    resolve: async (v, action) => {
      assert.equal(action, "read");
      assert.deepEqual(v, ref);
      return descriptor;
    },
    read: () => adapter,
    execution: () => undefined,
  });
  const read = (owners: string[], block?: { number: string; hash: string }) =>
    app.inject({
      method: "POST",
      url: "/v1/earn/v3/withdrawal-balances",
      payload: {
        earnContractVersion: 3,
        vault: ref,
        owners,
        ...(block ? { block } : {}),
      },
    });
  const response = await read([owner, router]);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(
    response.json().positions.map((p: { owner: string }) => p.owner),
    [owner, router],
  );
  assert.equal(response.json().positions[0].assetDecimals, 6);
  assert.equal(response.json().positions[0].shareDecimals, 18);
  assert.equal((await read([owner, owner])).statusCode, 400);
  const at = response.json().positions[0];
  assert.equal(
    (await read([owner], { number: at.blockNumber, hash: at.blockHash }))
      .statusCode,
    200,
  );
  assert.equal(
    (
      await read([owner], {
        number: at.blockNumber,
        hash: "0x" + "cd".repeat(32),
      })
    ).statusCode,
    503,
  );
  await app.close();
});
test("private actions never fall through to a legacy handler", async () => {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  registerEarnVaultRoutes(app, {
    resolve: async () => descriptor,
    read: () => {
      throw Error();
    },
    execution: () => undefined,
  });
  for (const action of [
    {
      action: "private-return",
      assetsAtoms: "1",
      minCreditUsdcAtoms: "1",
      maxProviderFeeBps: 10,
      maxGasCostAtoms: "50000",
      receiptEnvelope: "receipt",
      ownerSignature: `0x${"0a".repeat(65)}`,
      confidentialAccount: router,
      exitTransactionHash: `0x${"ab".repeat(32)}`,
    },
    {
      action: "gas-bootstrap",
      maxGasFeeAtoms: "1",
      maxUsdcAtoms: "1",
      inputUsdcAtoms: "1",
      minimumNativeAtoms: "1",
      resolverGasPriceWei: "1",
      confidentialAccount: router,
    },
  ]) {
    const response = await app.inject({
      method: "POST",
      url: "/v1/earn/v3/plan",
      payload: { ...common, ...action },
    });
    assert.equal(response.statusCode, 503);
  }
  await app.close();
});
test("qualified private preparation binds the native operation and deadline", async () => {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  const adapter = new Erc4626VaultAdapter(reader());
  const deadline = String(Math.floor(Date.now() / 1000) + 60);
  registerEarnVaultRoutes(app, {
    resolve: async () => descriptor,
    read: () => adapter,
    execution: () => ({
      router,
      adapter,
      zeroReset: false,
      slippageBps: 0,
      providerPlanner: {
        async plan(input, resolved) {
          assert.equal(input.owner, owner);
          assert.deepEqual(resolved, descriptor);
          return { deadline, recoveryEnvelope: "controlled-provider-envelope" };
        },
      },
    }),
  });
  const response = await app.inject({
    method: "POST",
    url: "/v1/earn/v3/plan",
    payload: {
      ...common,
      deadline,
      action: "private-return",
      assetsAtoms: "100",
      minCreditUsdcAtoms: "90",
      maxProviderFeeBps: 10,
      maxGasCostAtoms: "50000",
      receiptEnvelope: "receipt",
      ownerSignature: `0x${"0a".repeat(65)}`,
      confidentialAccount: router,
      exitTransactionHash: `0x${"ab".repeat(32)}`,
    },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().vault, ref);
  assert.equal(response.json().operationId, common.operationId);
  assert.equal(
    response.json().recoveryEnvelope,
    "controlled-provider-envelope",
  );
  await app.close();
});

test("source quote and preview require Account 1 and the registered target cycle", async () => {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  const adapter = new Erc4626VaultAdapter(reader());
  let calls = 0,
    enabled = true;
  registerEarnVaultRoutes(app, {
    resolve: async () => descriptor,
    read: () => adapter,
    execution: () =>
      enabled
        ? { adapter, router, slippageBps: 0, zeroReset: false }
        : undefined,
    async sourceQuote(request, d, preview) {
      calls++;
      assert.equal(request.quote.sourceChainId, 143);
      assert.equal(d.vaultId, ref.vaultId);
      return { preview };
    },
  });
  const body = {
    earnContractVersion: 3,
    vault: ref,
    walletGeneration: "wallet",
    intentId: `earn-v3:wallet:${ref.vaultId}:5`,
    journeyId: "journey",
    cycleIndex: 5,
    sourceAccountIndex: 1,
    quote: {
      operationId: "op1",
      revision: 1,
      sourceChainId: 143,
      sourceOwner: owner,
      confidentialAccount: router,
      amountAtoms: "100",
      settlementMode: "balance-delta-v1",
    },
  };
  const post = (value: object, mode = "quote") =>
    app.inject({
      method: "POST",
      url: "/v1/earn/v3/source-" + mode,
      payload: value,
    });
  for (const mode of ["quote", "preview"]) {
    const r = await post(body, mode);
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().quote.preview, mode === "preview");
  }
  assert.equal(
    (await post({ ...body, sourceAccountIndex: 0 })).statusCode,
    400,
  );
  assert.equal((await post({ ...body, intentId: "old" })).statusCode, 409);
  assert.equal(
    (await post({ ...body, quote: { ...body.quote, profileChainId: 1 } }))
      .statusCode,
    400,
  );
  enabled = false;
  assert.equal((await post(body)).statusCode, 503);
  assert.equal(calls, 2);
  await app.close();
});

test("nonzero policy slippage encodes tighter approved bounds when canonical previews satisfy them", async () => {
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  const adapter = new Erc4626VaultAdapter(reader());
  registerEarnVaultRoutes(app, {
    resolve: async () => descriptor,
    read: () => adapter,
    execution: () => ({ adapter, router, slippageBps: 50, zeroReset: false }),
  });
  const post = (body: object) =>
    app.inject({
      method: "POST",
      url: "/v1/earn/v3/plan",
      payload: { ...common, ...body },
    });
  const cases = [
    {
      action: "deposit",
      assetsAtoms: "1000000",
      minSharesAtoms: "1000000000000000000",
    },
    {
      action: "withdraw",
      assetsAtoms: "1000000",
      maxSharesAtoms: "1000000000000000000",
    },
    {
      action: "redeem",
      sharesAtoms: "4000000000000000000",
      minAssetsAtoms: "4000000",
    },
  ];
  for (const body of cases) {
    const result = await post(body);
    assert.equal(result.statusCode, 200, result.body);
    const key =
      body.action === "deposit"
        ? "minSharesAtoms"
        : body.action === "withdraw"
          ? "maxSharesAtoms"
          : "minAssetsAtoms";
    assert.equal(result.json()[key], body[key as keyof typeof body]);
    const { decodeFunctionData } = await import("viem");
    const { guardedVaultRouterAbi } =
      await import("../../src/adapters/earn/erc4626.ts");
    const decoded = decodeFunctionData({
      abi: guardedVaultRouterAbi,
      data: result.json().calls.at(-1).data,
    });
    assert.equal(decoded.args?.[3]?.toString(), result.json()[key]);
  }
  for (const body of [
    { ...cases[0], minSharesAtoms: "1000000000000000001" },
    { ...cases[1], maxSharesAtoms: "999999999999999999" },
    { ...cases[2], minAssetsAtoms: "4000001" },
  ])
    assert.equal((await post(body)).statusCode, 409);
  await app.close();
});

test("Base sponsor routes authenticate the sealed action before resolving historical registry authority", async () => {
  const { VaultProviderPlanner } =
    await import("../../src/adapters/earn/vault-provider-planner.ts");
  const d = vault("erc4626", 8453);
  const reference = {
    ...ref,
    vaultId: d.vaultId,
    descriptorHash: d.descriptorHash,
  };
  const scope = {
    ...common,
    vault: reference,
    deadline: String(Math.floor(Date.now() / 1000) + 60),
  };
  const unavailable = async (): Promise<never> => {
    throw Error("unexpected provider");
  };
  const envelopes = new VaultProviderPlanner("13".repeat(32), {
    payout: { prepare: unavailable, prepareVault: unavailable },
    fusion: { quote: unavailable },
    gateway: { vaultReturnQuote: unavailable },
    client: () => {
      throw Error("unexpected RPC");
    },
    settlement: {
      sealVerifiedReturn: () => {
        throw Error("unexpected settlement");
      },
    },
    registryJson: () => undefined,
  });
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  const adapter = new Erc4626VaultAdapter(reader());
  let resolved = 0;
  registerEarnVaultRoutes(app, {
    sponsoredVaultAction: (input) => envelopes.sponsoredVaultAction(input),
    resolve: async (v, action, sealed, sponsoredAction) => {
      resolved++;
      assert.deepEqual(v, reference);
      assert.equal(action, "gas-bootstrap");
      assert.equal(sealed, "sealed-historical-registry");
      assert.equal(sponsoredAction, "redeem");
      return d;
    },
    read: () => adapter,
    execution: () => ({ adapter, router, slippageBps: 0, zeroReset: false }),
    providerPlanner: {
      plan: async () => ({
        deadline: scope.deadline,
        recoveryEnvelope: "sponsor",
      }),
    },
  });
  const envelope = envelopes.sealGasCalls(scope, {
    earnContractVersion: 3,
    action: "redeem",
    descriptor: d,
    owner,
    deadline: scope.deadline,
    snapshot: {} as never,
    calls: [{ to: router, data: "0x1234", value: 0n }],
  });
  const body = {
    ...scope,
    action: "gas-bootstrap",
    gasMode: "base-usdc-sponsored-vault",
    maxFeeUsdcAtoms: "100",
    vaultCallEnvelope: envelope,
    sealedRegistryJson: "sealed-historical-registry",
  };
  const post = (payload: object) =>
    app.inject({ method: "POST", url: "/v1/earn/v3/plan", payload });
  const ok = await post(body);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(resolved, 1);
  for (const changed of [
    { operationId: "other" },
    { revision: 2 },
    { owner: router },
    { vaultCallEnvelope: envelope.slice(0, -2) + "xx" },
    { vault: { ...reference, registryRevision: "2" } },
  ])
    assert.equal((await post({ ...body, ...changed })).statusCode, 409);
  assert.equal(resolved, 1);
  await app.close();
});
