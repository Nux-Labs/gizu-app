import assert from "node:assert/strict";
import { test } from "node:test";
import { MorphoVaultAdapter } from "../../../src/adapters/earn/morpho.ts";
import { owner, router, vault, reader } from "../../fixtures/earn-vaults.ts";

test("Morpho V2 zero max views use supported adapter capacity, V1 honors standard max", async () => {
  const zeroViews = reader({ maxDeposit: 0n, maxWithdraw: 0n, maxRedeem: 0n });
  const adapter = new MorphoVaultAdapter(zeroViews);
  const v2 = await adapter.snapshot(vault("morpho-v2"), owner, router);
  assert.equal(v2.depositCapacityAssets, "8000000");
  assert.equal(v2.withdrawableAssets, "3000000");
  assert.equal(v2.redeemableShares, "3000000000000000000");
  const v1 = await adapter.snapshot(vault("morpho-v1"), owner, router);
  assert.equal(v1.withdrawableAssets, "0");
});
test("V2 missing liquidity data and gates never produce an optimistic Max", async () => {
  const unsupported = reader();
  delete unsupported.morphoV2Capacity;
  await assert.rejects(
    new MorphoVaultAdapter(unsupported).snapshot(
      vault("morpho-v2"),
      owner,
      router,
    ),
    /liquidity/i,
  );
  const gated = await new MorphoVaultAdapter(
    reader({ canSendShares: false }),
  ).snapshot(vault("morpho-v2"), owner, router);
  assert.equal(gated.withdrawableAssets, "0");
  assert.equal(gated.redeemableShares, "0");
});
test("V3 Morpho V1 and V2 use the same guarded calldata and bounded approvals as ERC4626", async () => {
  const { Erc4626VaultAdapter } =
    await import("../../../src/adapters/earn/erc4626.ts");
  for (const family of ["morpho-v1", "morpho-v2"] as const) {
    const descriptor = vault(family);
    const common = {
      descriptor,
      owner,
      router,
      slippageBps: 10,
      deadline: "1100",
    };
    const rpc = reader({
      previewRedeem: 3_000_000n,
      allowance: (1n << 256n) - 1n,
    });
    const morpho = new MorphoVaultAdapter(rpc),
      standard = new Erc4626VaultAdapter(rpc);
    const deposit = { ...common, assetsAtoms: "1000000" };
    assert.deepEqual(
      await morpho.planDeposit(deposit),
      await standard.planDeposit(deposit),
    );
    for (const amount of [
      { kind: "max" as const },
      { kind: "assets" as const, atoms: "1000000" },
    ]) {
      const input = { ...common, amount };
      assert.deepEqual(
        await morpho.planWithdraw(input),
        await standard.planWithdraw(input),
      );
    }
  }
});

test("V2 capacity hints reject a block replaced while hydrating its liquidity adapter", async () => {
  const rpc = reader(),
    readBlock = rpc.block.bind(rpc);
  rpc.block = async (number) => {
    const b = await readBlock(number);
    return number === undefined ? b : { ...b, hash: `0x${"ab".repeat(32)}` };
  };
  await assert.rejects(
    new MorphoVaultAdapter(rpc).snapshot(vault("morpho-v2"), owner, router),
    /block/i,
  );
});
