import assert from "node:assert/strict";
import { test } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import {
  EarnVaultRegistry,
  canonicalJson,
  descriptorHash,
  parseEarnVaultCandidates,
  registryMessage,
  canonicalRegistryBody,
  vaultDescriptorSchema,
  type EarnRegistryBodyV1,
} from "../../src/domain/earn-vaults.ts";

// Public deterministic TEST identity; never used by a runtime or release signer.
const signer = privateKeyToAccount(`0x${"01".repeat(32)}`);
const asset = {
  address: `0x${"22".repeat(20)}`,
  symbol: "USDT" as const,
  decimals: 6,
  assetId: "nep141:test-usdt.omft.near",
};
const descriptorInput = {
  vaultId: `eip155:8453:0x${"11".repeat(20)}`,
  chainId: 8453,
  address: `0x${"11".repeat(20)}`,
  family: "erc4626",
  asset,
  shareDecimals: 18,
  executionPolicyId: "base-guarded-test-v1",
};
export const descriptor = {
  ...descriptorInput,
  descriptorHash: descriptorHash(descriptorInput),
};
export function body(): EarnRegistryBodyV1 {
  return {
    version: 1,
    revision: "7",
    issuedAtMs: 1000,
    validUntilMs: 5000,
    entries: [
      {
        descriptor: vaultDescriptorSchema.parse(descriptor),
        depositEnabled: true,
      },
    ],
    executionPolicies: [
      {
        executionPolicyId: "base-guarded-test-v1",
        chainId: 8453,
        family: "erc4626",
        actions: [
          "deposit",
          "withdraw",
          "redeem",
          "private-return",
          "private-payout",
          "gas-bootstrap",
        ],
      },
    ],
  };
}
async function registry(input = body(), now = 2000, minimumRevision = "0") {
  const signed = {
    body: input,
    signature: await signer.signMessage({ message: registryMessage(input) }),
  };
  return EarnVaultRegistry.load(
    JSON.stringify(signed),
    signer.address,
    [8453],
    now,
    minimumRevision,
    { executionPolicies: input.executionPolicies },
  );
}
const ref = {
  vaultId: descriptor.vaultId,
  descriptorHash: descriptor.descriptorHash,
  registryRevision: "7",
};

test("registry_rejects_wrong_asset_chain_and_unsigned_entry", async () => {
  const good = await registry();
  assert.deepEqual(good.resolveVault(ref, "new-deposit"), descriptor);
  const changed = body();
  changed.entries[0]!.descriptor.asset.address = `0x${"33".repeat(20)}`;
  await assert.rejects(registry(changed), /descriptor/i);
  const wrong = body();
  wrong.entries[0]!.descriptor.chainId = 1;
  await assert.rejects(registry(wrong), /vault|identity/i);
  await assert.rejects(
    EarnVaultRegistry.load(
      JSON.stringify({ body: body(), signature: `0x${"00".repeat(65)}` }),
      signer.address,
      [8453],
      2000,
    ),
    /signature/i,
  );
  assert.throws(
    () =>
      good.resolveVault(
        { ...ref, descriptorHash: `0x${"44".repeat(32)}` },
        "withdraw",
      ),
    /descriptor/i,
  );
});
test("disabled_deposit_preserves_saved_withdrawal", async () => {
  const disabled = body();
  disabled.entries[0]!.depositEnabled = false;
  const loaded = await registry(disabled);
  assert.throws(() => loaded.resolveVault(ref, "new-deposit"), /disabled/i);
  assert.equal(
    loaded.resolveVault(ref, "withdraw").vaultId,
    descriptor.vaultId,
  );
  const expired = await registry(body(), 6000);
  assert.throws(() => expired.resolveVault(ref, "new-deposit"), /expired/i);
  assert.equal(
    expired.resolveVault(ref, "recover").vaultId,
    descriptor.vaultId,
  );
});
test("registry admission matches exact policy tuple and rejects rollback", async () => {
  const wrong = body();
  wrong.executionPolicies[0]!.family = "morpho-v2";
  await assert.rejects(registry(wrong), /policy/i);
  await assert.rejects(registry(body(), 2000, "8"), /revision/i);
  const loaded = await EarnVaultRegistry.load(undefined, undefined, [], 2000);
  assert.equal(loaded.capabilities().earnVaultContractVersion, 3);
  assert.deepEqual(loaded.capabilities().entries, []);
  assert.deepEqual(loaded.capabilities().executionPolicies, []);
});
test("canonical hashing is order independent and candidates are bounded strict data", () => {
  assert.equal(
    canonicalJson({ z: [3, 1], a: { z: false, a: 1 } }),
    '{"a":{"a":1,"z":false},"z":[3,1]}',
  );
  assert.equal(
    descriptorHash(descriptorInput),
    descriptorHash({ ...descriptorInput, asset: { ...asset } }),
  );
  assert.throws(() =>
    parseEarnVaultCandidates(
      JSON.stringify([{ ...descriptorInput, privateKey: "no" }]),
    ),
  );
  assert.throws(() => parseEarnVaultCandidates("[]"));
  assert.throws(() => parseEarnVaultCandidates(" ".repeat(262145)));
  assert.throws(() =>
    vaultDescriptorSchema.parse({
      ...descriptor,
      address: `0x${"00".repeat(20)}`,
    }),
  );
});

test("signatures and wire bodies use ASCII set order including policy punctuation", () => {
  const input = body();
  input.executionPolicies = ["p_1", "p:1", "p.1", "p-1"].map((id) => ({
    ...input.executionPolicies[0]!,
    executionPolicyId: id,
  }));
  input.entries[0]!.descriptor.executionPolicyId = "p-1";
  input.entries[0]!.descriptor.descriptorHash = descriptorHash(
    input.entries[0]!.descriptor,
  );
  assert.deepEqual(
    canonicalRegistryBody(input).executionPolicies.map(
      (p) => p.executionPolicyId,
    ),
    ["p-1", "p.1", "p:1", "p_1"],
  );
  assert.equal(
    registryMessage(input),
    `gizu:earn-vault-registry:v1\n${canonicalJson(canonicalRegistryBody(input))}`,
  );
});

test("signed data alone never enables a missing executable lifecycle", async () => {
  const input = body();
  const signed = {
    body: input,
    signature: await signer.signMessage({ message: registryMessage(input) }),
  };
  const loaded = await EarnVaultRegistry.load(
    JSON.stringify(signed),
    signer.address,
    [8453],
    2000,
  );
  assert.deepEqual(loaded.capabilities().entries, []);
  assert.throws(() => loaded.resolveVault(ref, "new-deposit"), /execution/i);
  assert.equal(loaded.resolveVault(ref, "recover").vaultId, descriptor.vaultId);
});

test("removed or replaced admission cannot revoke authenticated sealed recovery", async () => {
  const input = body();
  const sealed = {
    body: input,
    signature: await signer.signMessage({ message: registryMessage(input) }),
  };
  const empty = await EarnVaultRegistry.load(undefined, undefined, [], 7000);
  const resolved = await empty.resolveSealedVault(
    JSON.stringify(sealed),
    signer.address,
    ref,
  );
  assert.deepEqual(resolved.descriptor, descriptor);
  assert.equal(resolved.policy.executionPolicyId, "base-guarded-test-v1");
  await assert.rejects(
    empty.resolveSealedVault(JSON.stringify(sealed), signer.address, {
      ...ref,
      descriptorHash: `0x${"ee".repeat(32)}`,
    }),
    /descriptor/i,
  );
});

test("observed revision and body cannot roll back across independent runtime instances", async () => {
  let observedRevision = -1n,
    observedHash = "";
  const revisionStore = {
    observe: async (_signer: string, revision: string, hash: string) => {
      const next = BigInt(revision);
      if (
        next < observedRevision ||
        (next === observedRevision && hash !== observedHash)
      )
        return false;
      observedRevision = next;
      observedHash = hash;
      return true;
    },
  };
  const load = async (input: EarnRegistryBodyV1) =>
    EarnVaultRegistry.load(
      JSON.stringify({
        body: input,
        signature: await signer.signMessage({
          message: registryMessage(input),
        }),
      }),
      signer.address,
      [8453],
      2000,
      "0",
      { revisionStore, executionPolicies: input.executionPolicies },
    );
  const current = body();
  current.revision = "8";
  await load(current);
  await assert.rejects(load(body()), /rollback/i);
  const conflict = body();
  conflict.revision = "8";
  conflict.entries[0]!.depositEnabled = false;
  await assert.rejects(load(conflict), /conflict/i);
  assert.equal((await load(current)).capabilities().entries.length, 1);
});
test("transient registry observation retries the same signed release", async () => {
  const manifest = body(),
    signature = await signer.signMessage({
      message: registryMessage(manifest),
    });
  let reads = 0;
  const registry = await EarnVaultRegistry.load(
    JSON.stringify({ body: manifest, signature }),
    signer.address,
    [8453],
    2000,
    "0",
    {
      executionPolicies: manifest.executionPolicies,
      revisionStore: {
        observe: async () => {
          if (++reads === 2) throw Error("connection dropped");
          return true;
        },
      },
    },
  );
  await registry.refreshAdmission();
  assert.equal(registry.capabilities().entries.length, 0);
  await registry.refreshAdmission();
  assert.equal(registry.capabilities().entries.length, 1);
});
test("registry schema initialization retries after a dropped database connection", async () => {
  const { PgEarnRegistryRevisions } =
    await import("../../src/adapters/postgres/pg-earn-registry.ts");
  let attempts = 0;
  const pool = {
    query: async (sql: string) => {
      if (sql.startsWith("create") && ++attempts === 1)
        throw Error("connection dropped");
      return { rowCount: 1 };
    },
  } as unknown as ConstructorParameters<typeof PgEarnRegistryRevisions>[0];
  const revisions = new PgEarnRegistryRevisions(pool);
  await assert.rejects(
    revisions.observe(signer.address, "7", ref.descriptorHash),
  );
  assert.equal(
    await revisions.observe(signer.address, "7", ref.descriptorHash),
    true,
  );
  assert.equal(attempts, 2);
});

test("preserves case in the pinned NEP-245 multi-token identifier", () => {
  const assetId = "nep245:v2_1.omni.hot.tg:143_2dmLwYWkCQKyTjeUPAsGJuiVLbFx";
  const candidate = { ...descriptorInput, asset: { ...asset, assetId } };
  const parsed = vaultDescriptorSchema.parse({
    ...candidate,
    descriptorHash: descriptorHash(candidate),
  });
  assert.equal(parsed.asset.assetId, assetId);
  const bad = {
    ...candidate,
    asset: { ...asset, assetId: assetId.replace("omni", "OMNI") },
  };
  assert.equal(
    vaultDescriptorSchema.safeParse({
      ...bad,
      descriptorHash: descriptorHash(bad),
    }).success,
    false,
  );
});

test("unchanged active vault accepts a pending deposit reference after registry rollover", async () => {
  const next = body();
  next.revision = "8";
  const loaded = await registry(next);
  assert.deepEqual(loaded.resolveVault(ref, "new-deposit"), descriptor);
  for (const change of ["disabled", "changed", "removed"] as const) {
    const denied = structuredClone(next);
    if (change === "disabled") denied.entries[0]!.depositEnabled = false;
    if (change === "changed") {
      denied.entries[0]!.descriptor.shareDecimals = 12;
      denied.entries[0]!.descriptor.descriptorHash = descriptorHash(
        denied.entries[0]!.descriptor,
      );
    }
    if (change === "removed") denied.entries = [];
    const updated = await registry(denied);
    assert.throws(() => updated.resolveVault(ref, "new-deposit"));
  }
  assert.throws(() =>
    loaded.resolveVault(
      { ...ref, descriptorHash: "0x" + "dd".repeat(32) },
      "new-deposit",
    ),
  );
  assert.throws(() =>
    loaded.resolveVault({ ...ref, registryRevision: "9" }, "new-deposit"),
  );
  const expired = await registry(next, 6000);
  assert.throws(() => expired.resolveVault(ref, "new-deposit"), /expired/i);
});

test("historical Base sponsorship requires authenticated exit intent and the signed gas action", async () => {
  const old = body();
  const manifest = JSON.stringify({
    body: old,
    signature: await signer.signMessage({ message: registryMessage(old) }),
  });
  const absent = await EarnVaultRegistry.load(undefined, undefined, [], 7000);
  for (const action of ["withdraw", "redeem"] as const) {
    assert.deepEqual(
      await absent.resolveAction(ref, "gas-bootstrap", {
        sealedRegistryJson: manifest,
        pinnedSigner: signer.address,
        sponsoredAction: action,
      }),
      descriptor,
    );
  }
  for (const sponsoredAction of [undefined, "deposit"] as const)
    await assert.rejects(
      absent.resolveAction(ref, "gas-bootstrap", {
        sealedRegistryJson: manifest,
        pinnedSigner: signer.address,
        sponsoredAction,
      }),
    );
  await assert.rejects(
    absent.resolveAction(ref, "deposit", {
      sealedRegistryJson: manifest,
      pinnedSigner: signer.address,
    }),
  );
  const noGas = body();
  noGas.executionPolicies[0]!.actions = ["withdraw", "redeem"];
  const noGasManifest = JSON.stringify({
    body: noGas,
    signature: await signer.signMessage({ message: registryMessage(noGas) }),
  });
  await assert.rejects(
    absent.resolveAction(ref, "gas-bootstrap", {
      sealedRegistryJson: noGasManifest,
      pinnedSigner: signer.address,
      sponsoredAction: "redeem",
    }),
  );
  await assert.rejects(
    absent.resolveAction({ ...ref, registryRevision: "8" }, "gas-bootstrap", {
      sealedRegistryJson: manifest,
      pinnedSigner: signer.address,
      sponsoredAction: "redeem",
    }),
  );
  const active = await registry();
  assert.deepEqual(
    await active.resolveAction(ref, "gas-bootstrap", {
      sponsoredAction: "deposit",
    }),
    descriptor,
  );
  const disabled = body();
  disabled.entries[0]!.depositEnabled = false;
  const retired = await registry(disabled);
  await assert.rejects(
    retired.resolveAction(ref, "gas-bootstrap", { sponsoredAction: "deposit" }),
  );
  assert.deepEqual(
    await retired.resolveAction(ref, "gas-bootstrap", {
      sponsoredAction: "redeem",
    }),
    descriptor,
  );
});
