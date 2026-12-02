import test from "node:test";
import assert from "node:assert/strict";
import { vaultGasAllocation } from "../../../src/adapters/earn/distribution.ts";

const weights = { version: 1 as const, weightsBps: [3700, 6300] };
test("private gas suballocation conserves the original weighted slot across credited sources and rounding", () => {
  const terms = {
    distributionBudgetAtoms: "1000001",
    slotGasInputUsdcAtoms: "100000",
  };
  const run = (offset: bigint, credit: bigint) =>
    vaultGasAllocation(terms, weights, "invest:0", offset, credit);
  const whole = run(0n, 1000001n);
  assert.deepEqual(whole, {
    slotAtoms: 370000n,
    gasAtoms: 100000n,
    underlyingAtoms: 270000n,
  });
  const slices = [
    run(0n, 100000n),
    run(100000n, 250001n),
    run(350001n, 650000n),
  ];
  for (const k of ["slotAtoms", "gasAtoms", "underlyingAtoms"] as const)
    assert.equal(
      slices.reduce((n, s) => n + s[k], 0n),
      whole[k],
    );
  assert.equal(slices[0]!.underlyingAtoms, 0n);
  assert.equal(slices[2]!.gasAtoms, 0n);
});
test("private gas suballocation rejects overspend, an empty underlying leg, and a different slot", () => {
  for (const [leg, reserve, offset, credit] of [
    ["hold", "7", 0n, 500n],
    ["invest:0", "370", 0n, 1000n],
    ["invest:2", "7", 0n, 500n],
    ["invest:1", "7", 502n, 500n],
    ["invest:1", "-1", 0n, 500n],
  ] as const)
    assert.throws(() =>
      vaultGasAllocation(
        { distributionBudgetAtoms: "1000", slotGasInputUsdcAtoms: reserve },
        weights,
        leg,
        offset,
        credit,
      ),
    );
});

test("qualified executor and nondefault asset match exact tuple, signed runtime and independently pinned code", async () => {
  const { loadVaultExecutors } =
    await import("../../../src/adapters/earn/vault-release-executors.ts");
  const { loadProviderAssets } =
    await import("../../../src/adapters/earn/vault-provider-assets.ts");
  const { vault, router } = await import("../../fixtures/earn-vaults.ts");
  const { keccak256 } = await import("viem");
  const d = vault(),
    hash = keccak256("0x6000");
  d.runtime = { codeHash: hash };
  const config = {
    version: 1,
    policies: [
      {
        scope: {
          executionPolicyId: d.executionPolicyId,
          chainId: d.chainId,
          family: d.family,
          actions: ["deposit"],
        },
        asset: d.asset,
        assetCodeHash: hash,
        router: { address: router, codeHash: hash },
        slippageBps: 10,
        zeroReset: true,
        evidence: {
          sourceCommit: "1".repeat(40),
          forkHash: hash,
          gasHash: hash,
          providerHash: hash,
          nativeHostHash: hash,
        },
      },
    ],
  };
  const assets = loadProviderAssets(
    JSON.stringify([
      {
        ...d.asset,
        chainId: d.chainId,
        payoutFeeRoute: "payout8453USDT",
        returnFeeRoute: "return8453USDT",
      },
    ]),
  );
  const x = loadVaultExecutors(JSON.stringify(config), assets);
  assert.equal(loadVaultExecutors().admits(d), false);
  assert.equal(x.admits(d), true);
  assert.equal(x.admits({ ...d, runtime: undefined }), false);
  assert.equal(
    x.admits({ ...d, asset: { ...d.asset, assetId: d.asset.assetId + "x" } }),
    false,
  );
  const rpc = {
    getChainId: async () => 8453,
    getBlock: async () => ({ number: 1n, hash }),
    getStorageAt: async () => "0x" + "00".repeat(32),
    getCode: async () => "0x6000",
  };
  await x.verify(d, rpc as never);
  await assert.rejects(
    x.verify(d, { ...rpc, getCode: async () => "0x1234" } as never),
  );
  assert.throws(() =>
    loadProviderAssets(
      JSON.stringify([
        {
          ...d.asset,
          chainId: d.chainId,
          payoutFeeRoute: "payout8453USDC",
          returnFeeRoute: "return8453USDT",
        },
      ]),
    ),
  );
});

test("immutable authenticated budget accepts sibling purposes, rejects unsplit and changed reserve across source tranches", async () => {
  const { bindVaultSlotBudget } =
    await import("../../../src/adapters/earn/distribution.ts");
  const { OperationCoordinator } =
    await import("../../../src/adapters/earn/operation-coordinator.ts");
  const bindings = new Map<string, string>();
  const c = new OperationCoordinator(
    {
      async bind(key, digest) {
        const prior = bindings.get(key);
        if (prior) return prior === digest;
        bindings.set(key, digest);
        return true;
      },
    },
    "11".repeat(32),
  );
  const scope = {
    vault: { vaultId: "test" },
    confidentialAccount: "C",
    recipient: "R",
    journeyId: "j",
    cycleIndex: 4,
    leg: "invest:1",
    distribution: weights,
  };
  const split = {
    purpose: "gas-reserve" as const,
    slotGasInputUsdcAtoms: "7",
    distributionBudgetAtoms: "100",
  };
  await bindVaultSlotBudget(c, scope, split);
  await bindVaultSlotBudget(c, scope, {
    ...split,
    purpose: "vault-underlying",
  });
  await assert.rejects(bindVaultSlotBudget(c, scope));
  await assert.rejects(
    bindVaultSlotBudget(c, scope, { ...split, slotGasInputUsdcAtoms: "10" }),
  );
  const fresh = { ...scope, cycleIndex: 5 };
  await bindVaultSlotBudget(c, fresh);
  await assert.rejects(bindVaultSlotBudget(c, fresh, split));
});
