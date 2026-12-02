import assert from "node:assert/strict";
import test from "node:test";
import {
  providerAsset,
  providerAssetById,
} from "../../../src/adapters/earn/vault-provider-assets.ts";
test("six investment provider bindings reverse-resolve only exact public asset identifiers", () => {
  for (const id of [1, 143, 4663, 8453, 42161, 43114] as const) {
    const value = providerAsset(id);
    assert.equal(providerAssetById(value.assetId)?.chainId, id);
    assert.equal(value.decimals, 6);
    assert.equal(value.symbol, id === 4663 ? "USDG" : "USDC");
  }
  assert.equal(providerAssetById("USDT"), undefined);
});
