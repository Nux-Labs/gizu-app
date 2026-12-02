import assert from "node:assert/strict";
import { test } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import {
  EarnVaultRegistry, canonicalJson, descriptorHash, parseEarnVaultCandidates,
  registryMessage, vaultDescriptorSchema, type EarnRegistryBodyV1,
} from "../../src/domain/earn-vaults.ts";

// Public deterministic TEST identity; never used by a runtime or release signer.
const signer = privateKeyToAccount(`0x${"01".repeat(32)}`);
const asset = { address: `0x${"22".repeat(20)}`, symbol: "USDT" as const, decimals: 6,
  assetId: "nep141:test-usdt.omft.near" };
const descriptorInput = { vaultId: `eip155:8453:0x${"11".repeat(20)}`,
  chainId: 8453, address: `0x${"11".repeat(20)}`, family: "erc4626",
  asset, shareDecimals: 18, executionPolicyId: "base-guarded-test-v1" };
export const descriptor = { ...descriptorInput, descriptorHash: descriptorHash(descriptorInput) };
export function body(): EarnRegistryBodyV1 {
  return { version: 1, revision: "7", issuedAtMs: 1000, validUntilMs: 5000,
    entries: [{ descriptor: vaultDescriptorSchema.parse(descriptor), depositEnabled: true }],
    executionPolicies: [{ executionPolicyId: "base-guarded-test-v1", chainId: 8453,
      family: "erc4626", actions: ["deposit", "withdraw", "redeem", "private-return", "private-payout", "gas-bootstrap"] }] };
}
async function registry(input = body(), now = 2000, minimumRevision = "0") {
  const signed = { body: input, signature: await signer.signMessage({ message: registryMessage(input) }) };
  return EarnVaultRegistry.load(JSON.stringify(signed), signer.address, [8453], now, minimumRevision);
}
const ref = { vaultId: descriptor.vaultId, descriptorHash: descriptor.descriptorHash, registryRevision: "7" };

test("registry_rejects_wrong_asset_chain_and_unsigned_entry", async () => {
  const good = await registry();
  assert.deepEqual(good.resolveVault(ref, "new-deposit"), descriptor);
  const changed = body(); changed.entries[0]!.descriptor.asset.address = `0x${"33".repeat(20)}`;
  await assert.rejects(registry(changed), /descriptor/i);
  const wrong = body(); wrong.entries[0]!.descriptor.chainId = 1;
  await assert.rejects(registry(wrong), /vault|identity/i);
  await assert.rejects(EarnVaultRegistry.load(JSON.stringify({ body: body(), signature: `0x${"00".repeat(65)}` }), signer.address, [8453], 2000), /signature/i);
  assert.throws(() => good.resolveVault({ ...ref, descriptorHash: `0x${"44".repeat(32)}` }, "withdraw"), /descriptor/i);
});
test("disabled_deposit_preserves_saved_withdrawal", async () => {
  const disabled = body(); disabled.entries[0]!.depositEnabled = false;
  const loaded = await registry(disabled);
  assert.throws(() => loaded.resolveVault(ref, "new-deposit"), /disabled/i);
  assert.equal(loaded.resolveVault(ref, "withdraw").vaultId, descriptor.vaultId);
  const expired = await registry(body(), 6000);
  assert.throws(() => expired.resolveVault(ref, "new-deposit"), /expired/i);
  assert.equal(expired.resolveVault(ref, "recover").vaultId, descriptor.vaultId);
});
test("registry admission matches exact policy tuple and rejects rollback", async () => {
  const wrong = body(); wrong.executionPolicies[0]!.family = "morpho-v2";
  await assert.rejects(registry(wrong), /policy/i);
  await assert.rejects(registry(body(), 2000, "8"), /revision/i);
  const loaded = await EarnVaultRegistry.load(undefined, undefined, [], 2000);
  assert.equal(loaded.capabilities().earnVaultContractVersion, 3);
  assert.deepEqual(loaded.capabilities().entries, []);
  assert.deepEqual(loaded.capabilities().executionPolicies, []);
});
test("canonical hashing is order independent and candidates are bounded strict data", () => {
  assert.equal(canonicalJson({ z: [3, 1], a: { z: false, a: 1 } }), '{"a":{"a":1,"z":false},"z":[3,1]}');
  assert.equal(descriptorHash(descriptorInput), descriptorHash({ ...descriptorInput, asset: { ...asset } }));
  assert.throws(() => parseEarnVaultCandidates(JSON.stringify([{ ...descriptorInput, privateKey: "no" }])));
  assert.throws(() => parseEarnVaultCandidates("[]"));
  assert.throws(() => parseEarnVaultCandidates(" ".repeat(262145)));
  assert.throws(() => vaultDescriptorSchema.parse({ ...descriptor, address: `0x${"00".repeat(20)}` }));
});
