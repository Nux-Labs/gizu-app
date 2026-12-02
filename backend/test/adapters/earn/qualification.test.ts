import assert from "node:assert/strict";
import { test } from "node:test";
import { keccak256, type Hex } from "viem";
import { earnChainIds } from "../../../src/domain/earn-vaults.ts";
import { qualifyExecutionPolicy } from "../../../src/adapters/earn/qualification.ts";

for (const chainId of earnChainIds) {
  test(`missing_guarded_router_blocks_admission on ${chainId}`, async () => {
    const report = await qualifyExecutionPolicy(
      { chainId, family: "erc4626" },
      { chainId: async () => chainId, runtimeCode: async () => "0x" },
    );
    assert.equal(report.qualified, false);
    assert.ok(report.blockers.includes("GUARDED_ROUTER_UNQUALIFIED"));
  });
}
test("a successful funding RPC or code probe cannot qualify vault routing", async () => {
  const code: Hex = "0x60006000";
  const input = {
    chainId: 8453 as const,
    family: "erc4626" as const,
    router: {
      address: `0x${"11".repeat(20)}`,
      runtimeCodeHash: keccak256(code),
      kind: "erc4626-alliance" as const,
    },
    provenance: {
      sourceUrl: "https://github.com/ERC4626-Alliance/ERC4626-Contracts",
      sourceCommit: "a".repeat(40),
      compiler: "solc-0.8.10",
      buildRuntimeCodeHash: keccak256(code),
    },
  };
  const report = await qualifyExecutionPolicy(input, {
    chainId: async () => 8453,
    runtimeCode: async () => code,
  });
  assert.equal(report.qualified, false);
  assert.ok(report.blockers.includes("FORK_ACCEPTANCE_MISSING"));
  assert.ok(report.blockers.includes("EARN_GAS_TRANSPORT_UNQUALIFIED"));
  const mismatch = await qualifyExecutionPolicy(input, {
    chainId: async () => 143,
    runtimeCode: async () => code,
  });
  assert.ok(mismatch.blockers.includes("RPC_CHAIN_MISMATCH"));
});

test("signed runtime facts bind the actual vault, proxy slot and implementation at one canonical block", async () => {
  const { checkVaultRuntime } =
    await import("../../../src/adapters/earn/qualification.ts");
  const vault = "0x1111111111111111111111111111111111111111" as const;
  const implementation = "0x2222222222222222222222222222222222222222" as const;
  const facts = {
    codeHash: keccak256("0x6000"),
    implementation: {
      kind: "eip1967" as const,
      address: implementation,
      codeHash: keccak256("0x6001"),
    },
  };
  const anchor = { number: 42n, hash: keccak256("0xab") };
  const probes = {
    block: async () => anchor,
    code: async (address: string, n: bigint) => {
      assert.equal(n, 42n);
      return address === vault ? ("0x6000" as const) : ("0x6001" as const);
    },
    slot: async () =>
      ("0x" + "0".repeat(24) + implementation.slice(2)) as `0x${string}`,
  };
  await checkVaultRuntime(vault, facts, probes);
  await assert.rejects(
    checkVaultRuntime(vault, { ...facts, codeHash: keccak256("0xaa") }, probes),
  );
  await assert.rejects(
    checkVaultRuntime(
      vault,
      {
        ...facts,
        implementation: {
          ...facts.implementation,
          codeHash: keccak256("0xaa"),
        },
      },
      probes,
    ),
  );
  await assert.rejects(
    checkVaultRuntime(vault, facts, {
      ...probes,
      slot: async () => ("0x" + "00".repeat(32)) as `0x${string}`,
    }),
  );
  await assert.rejects(
    checkVaultRuntime(vault, { codeHash: facts.codeHash }, probes),
  );
  await assert.rejects(
    checkVaultRuntime(vault, facts, {
      ...probes,
      block: async (n) =>
        n === undefined ? anchor : { ...anchor, hash: keccak256("0xcd") },
    }),
  );
});

test("Morpho V3 qualification requires the guarded ABI and canonical family-specific factory membership", async () => {
  const factory = "0x" + "12".repeat(20),
    vaultAddress = "0x" + "34".repeat(20),
    code = "0x6000" as const;
  const runtimeCodeHash = keccak256(code);
  const anchor = { number: 42n, hash: runtimeCodeHash };
  for (const family of ["morpho-v1", "morpho-v2"] as const) {
    const input = {
      chainId: 8453 as const,
      family,
      router: {
        kind: "erc4626-alliance" as const,
        address: "0x" + "56".repeat(20),
        runtimeCodeHash,
      },
      provenance: {
        sourceUrl: "https://example.org/fixture",
        sourceCommit: "1".repeat(40),
        compiler: "fixture",
        buildRuntimeCodeHash: runtimeCodeHash,
      },
      factory: { address: factory, runtimeCodeHash, vaultAddress },
    };
    const probes = {
      chainId: async () => 8453,
      runtimeCode: async () => code,
      vaultRuntime: {
        block: async () => anchor,
        code: async () => code,
        slot: async () => runtimeCodeHash,
      },
      async factoryContains(
        address: string,
        method: string,
        vault: string,
        block: bigint,
      ) {
        assert.deepEqual(
          [address, method, vault, block],
          [
            factory,
            family === "morpho-v1" ? "isMetaMorpho" : "isVaultV2",
            vaultAddress,
            42n,
          ],
        );
        return true;
      },
    };
    assert.equal(
      (await qualifyExecutionPolicy(input, probes)).blockers.includes(
        "MORPHO_FACTORY_UNQUALIFIED",
      ),
      false,
    );
    assert.ok(
      (
        await qualifyExecutionPolicy(input, {
          ...probes,
          factoryContains: async () => false,
        })
      ).blockers.includes("MORPHO_FACTORY_UNQUALIFIED"),
    );
    assert.ok(
      (
        await qualifyExecutionPolicy(
          { ...input, router: { ...input.router, kind: "morpho-bundles" } },
          probes,
        )
      ).blockers.includes("GUARDED_ROUTER_UNQUALIFIED"),
    );
  }
});
