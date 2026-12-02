import assert from "node:assert/strict";
import test from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import {
  EarnVaultRegistry,
  registryMessage,
  type EarnRegistryBodyV1,
} from "../../../src/domain/earn-vaults.ts";
import { EarnVaultSettlement } from "../../../src/adapters/earn/vault-settlement.ts";
import { owner, vault } from "../../fixtures/earn-vaults.ts";
test("settlement recovers the exact historical manifest before private balance verification", async () => {
  const descriptor = vault();
  const signer = privateKeyToAccount(`0x${"01".repeat(32)}`);
  const body: EarnRegistryBodyV1 = {
    version: 1,
    revision: "1",
    issuedAtMs: 1,
    validUntilMs: 2,
    entries: [{ descriptor, depositEnabled: false }],
    executionPolicies: [
      {
        chainId: descriptor.chainId,
        family: descriptor.family,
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
  const sealedRegistryJson = JSON.stringify({
    body,
    signature: await signer.signMessage({ message: registryMessage(body) }),
  });
  const ref = {
    vaultId: descriptor.vaultId,
    descriptorHash: descriptor.descriptorHash,
    registryRevision: "1",
  };
  const expected = {
    operationId: "op",
    revision: 1,
    sourceOwner: owner,
    originAsset: descriptor.asset.assetId,
    depositAddress: owner,
    confidentialAccount: owner,
    amountAtoms: "100",
    minimumCreditAtoms: "90",
    transactionHash: `0x${"04".repeat(32)}`,
  };
  let calls = 0;
  const settlement = new EarnVaultSettlement(
    "05".repeat(32),
    signer.address,
    await EarnVaultRegistry.load(),
    {
      minimumReturn: async (_auth, expectation) => {
        calls++;
        assert.deepEqual(expectation, expected);
        throw new Error("controlled verifier");
      },
    },
  );
  const request = {
    earnContractVersion: 3 as const,
    vault: ref,
    owner,
    operationId: "op",
    revision: 1,
    settlementEnvelope: settlement.sealVerifiedReturn({
      vault: ref,
      sealedRegistryJson,
      exitTransactionHash: "0x" + "a".repeat(64),
      expected,
    }),
    signedData: {
      standard: "erc191" as const,
      payload: "test",
      signature: "test",
    },
  };
  await assert.rejects(
    settlement.read({ ...request, operationId: "other" }),
    /binding unavailable/,
  );
  await assert.rejects(
    settlement.read({ ...request, vault: { ...ref, registryRevision: "2" } }),
    /binding unavailable/,
  );
  assert.equal(calls, 0);
  await assert.rejects(settlement.read(request), /controlled verifier/);
  assert.equal(calls, 1);
  await assert.rejects(
    settlement.read({ ...request, userOperationHash: "0x" + "b".repeat(64) }),
    /transport/,
  );
  const sameReceipt = {
    ...request,
    settlementEnvelope: settlement.sealVerifiedReturn({
      vault: ref,
      sealedRegistryJson,
      exitTransactionHash: expected.transactionHash,
      expected,
    }),
  };
  await assert.rejects(settlement.read(sameReceipt), /separate receipts/);
  assert.equal(calls, 1);
});
