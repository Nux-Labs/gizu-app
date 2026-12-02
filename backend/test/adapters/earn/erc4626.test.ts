import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFunctionData } from "viem";
import {
  Erc4626VaultAdapter,
  guardedVaultRouterAbi,
} from "../../../src/adapters/earn/erc4626.ts";
import { owner, router, vault, reader } from "../../fixtures/earn-vaults.ts";

test("standard capacity preserves zero limits and actual asset/share units", async () => {
  const adapter = new Erc4626VaultAdapter(
    reader({ maxWithdraw: 0n, maxRedeem: 0n }),
  );
  const snapshot = await adapter.snapshot(vault(), owner, router);
  assert.equal(snapshot.assetDecimals, 6);
  assert.equal(snapshot.shareDecimals, 18);
  assert.equal(snapshot.withdrawableAssets, "0");
  assert.equal(snapshot.redeemableShares, "0");
  await assert.rejects(
    adapter.planWithdraw({
      descriptor: vault(),
      owner,
      router,
      amount: { kind: "assets", atoms: "1000000" },
      slippageBps: 10,
      deadline: "1100",
    }),
    /capacity/i,
  );
});
test("partial withdrawal binds exact assets, share ceiling and original owner", async () => {
  const adapter = new Erc4626VaultAdapter(reader());
  const plan = await adapter.planWithdraw({
    descriptor: vault(),
    owner,
    router,
    amount: { kind: "assets", atoms: "1000000" },
    slippageBps: 10,
    deadline: "1100",
  });
  assert.equal(plan.action, "withdraw");
  assert.equal(plan.assetsAtoms, "1000000");
  assert.equal(plan.maxSharesAtoms, "1001000000000000000");
  const call = plan.calls.at(-1)!;
  const decoded = decodeFunctionData({
    abi: guardedVaultRouterAbi,
    data: call.data,
  });
  assert.equal(call.to, router);
  assert.equal(call.value, 0n);
  assert.equal(decoded.functionName, "withdraw");
  assert.deepEqual(decoded.args, [
    vault().address,
    owner,
    1_000_000n,
    1001000000000000000n,
  ]);
});
test("Max freezes approved redeemable shares and atomic minimum assets", async () => {
  const adapter = new Erc4626VaultAdapter(reader());
  const plan = await adapter.planWithdraw({
    descriptor: vault(),
    owner,
    router,
    amount: { kind: "max" },
    slippageBps: 10,
    deadline: "1100",
  });
  assert.equal(plan.sharesAtoms, "4000000000000000000");
  assert.equal(plan.minAssetsAtoms, "3996000");
  const decoded = decodeFunctionData({
    abi: guardedVaultRouterAbi,
    data: plan.calls.at(-1)!.data,
  });
  assert.deepEqual(decoded.args, [
    vault().address,
    owner,
    4n * 10n ** 18n,
    3996000n,
  ]);
});
test("changed underlying and stale or unbounded requests fail before a call is built", async () => {
  const adapter = new Erc4626VaultAdapter(
    reader({ asset: `0x${"99".repeat(20)}` }),
  );
  await assert.rejects(adapter.snapshot(vault(), owner, router), /underlying/i);
  for (const amount of ["0", "01", "1.5"]) {
    await assert.rejects(
      new Erc4626VaultAdapter(reader()).planDeposit({
        descriptor: vault(),
        owner,
        router,
        assetsAtoms: amount,
        slippageBps: 10,
        deadline: "1100",
        zeroReset: true,
      }),
      /amount/i,
    );
  }
});
test("USDT zero-reset approval and deposit minShares use the existing guarded router", async () => {
  const adapter = new Erc4626VaultAdapter(reader({ allowance: 9n }));
  const plan = await adapter.planDeposit({
    descriptor: vault(),
    owner,
    router,
    assetsAtoms: "1000000",
    slippageBps: 10,
    deadline: "1100",
    zeroReset: true,
  });
  assert.equal(plan.minSharesAtoms, "999000000000000000");
  assert.equal(plan.calls.length, 3);
  const decoded = decodeFunctionData({
    abi: guardedVaultRouterAbi,
    data: plan.calls.at(-1)!.data,
  });
  assert.equal(decoded.functionName, "depositToVault");
  assert.deepEqual(decoded.args, [
    vault().address,
    owner,
    1_000_000n,
    999000000000000000n,
  ]);
});
