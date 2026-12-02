import { z } from "zod";
import {
  erc20Abi,
  keccak256,
  parseAbi,
  type Address,
  type PublicClient,
} from "viem";
import {
  earnPolicyTupleSchema,
  hashSchema,
  vaultAssetSchema,
  type EarnAction,
  type VaultDescriptorV1,
} from "../../domain/earn-vaults.ts";
import { implementationSlot } from "./qualification.ts";
import { Erc4626VaultAdapter } from "./erc4626.ts";
import { MorphoVaultAdapter } from "./morpho.ts";
import { ViemVaultReader } from "./vault-adapter.ts";
import {
  descriptorProviderAsset,
  type ConfiguredAsset,
} from "./vault-provider-assets.ts";

const hash = hashSchema.refine(
  (s) => !/^0x0{64}$/.test(s) && s !== keccak256("0x"),
);
const contract = z.strictObject({
  address: vaultAssetSchema.shape.address,
  codeHash: hash,
});
const policy = z
  .strictObject({
    scope: earnPolicyTupleSchema,
    router: contract,
    asset: vaultAssetSchema,
    assetCodeHash: hash,
    factory: contract.optional(),
    slippageBps: z.number().int().min(0).max(100),
    zeroReset: z.boolean(),
    evidence: z.strictObject({
      sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
      forkHash: hash,
      gasHash: hash,
      providerHash: hash,
      nativeHostHash: hash,
    }),
  })
  .refine((r) => (r.scope.family === "erc4626" ? !r.factory : !!r.factory));
export function loadVaultExecutors(
  raw?: string,
  assets: readonly ConfiguredAsset[] = [],
) {
  const cfg = raw
    ? z
        .strictObject({
          version: z.literal(1),
          policies: z.array(policy).max(128),
        })
        .parse(JSON.parse(raw))
    : { policies: [] };
  const rows = new Map(cfg.policies.map((r) => [r.scope.executionPolicyId, r]));
  if (rows.size !== cfg.policies.length)
    throw Error("Duplicate executor policy");
  function match(d: VaultDescriptorV1) {
    const row = rows.get(d.executionPolicyId);
    if (
      !row ||
      row.scope.chainId !== d.chainId ||
      row.scope.family !== d.family ||
      (d.family === "erc4626" && !d.runtime) ||
      row.asset.address !== d.asset.address ||
      row.asset.assetId !== d.asset.assetId ||
      row.asset.symbol !== d.asset.symbol ||
      row.asset.decimals !== d.asset.decimals
    )
      return;
    descriptorProviderAsset(d, assets);
    return row;
  }
  return {
    policies: cfg.policies.map((r) => r.scope),
    admits(d: VaultDescriptorV1) {
      try {
        return !!match(d);
      } catch {
        return false;
      }
    },
    executor(d: VaultDescriptorV1, action: EarnAction, client: PublicClient) {
      const row = match(d);
      if (!row || !row.scope.actions.includes(action)) return;
      const reader = new ViemVaultReader(client);
      return {
        router: row.router.address as Address,
        slippageBps: row.slippageBps,
        zeroReset: row.zeroReset,
        adapter:
          d.family === "erc4626"
            ? new Erc4626VaultAdapter(reader, true)
            : new MorphoVaultAdapter(reader, true),
      };
    },
    async verify(
      d: VaultDescriptorV1,
      client: PublicClient,
      action?: EarnAction,
    ) {
      const row = match(d);
      if (!row || (await client.getChainId()) !== d.chainId)
        throw Error("Missing qualified vault executor");
      const b = await client.getBlock({ blockTag: "finalized" });
      const verifyCode = async (address: string, expected: string) => {
        const code = await client.getCode({
          address: address as Address,
          blockNumber: b.number,
        });
        if (!code || code === "0x" || keccak256(code) !== expected)
          throw Error("Changed executable runtime");
      };
      await Promise.all([
        verifyCode(row.router.address, row.router.codeHash),
        verifyCode(row.asset.address, row.assetCodeHash),
      ]);
      if (
        (action === "deposit" || action === "private-payout") &&
        (await client.readContract({
          address: d.asset.address as Address,
          abi: erc20Abi,
          functionName: "allowance",
          args: [row.router.address as Address, d.address as Address],
          blockNumber: b.number,
        })) === 0n
      )
        throw Error("Missing guarded router-to-vault allowance");
      if (row.factory) {
        await verifyCode(row.factory.address, row.factory.codeHash);
        if (
          !(await client.readContract({
            address: row.factory.address as Address,
            abi: parseAbi([
              "function isVaultV2(address) view returns(bool)",
              "function isMetaMorpho(address) view returns(bool)",
            ]),
            functionName:
              d.family === "morpho-v2" ? "isVaultV2" : "isMetaMorpho",
            args: [d.address as Address],
            blockNumber: b.number,
          }))
        )
          throw Error("Changed vault factory membership");
      }
      if (d.runtime) {
        await verifyCode(d.address, d.runtime.codeHash);
        const slot = await client.getStorageAt({
          address: d.address as Address,
          slot: implementationSlot,
          blockNumber: b.number,
        });
        const implementation = d.runtime.implementation;
        if (
          slot !==
          "0x" +
            "0".repeat(24) +
            (implementation?.address.slice(2) ?? "0".repeat(40))
        )
          throw Error("Changed vault implementation");
        if (implementation)
          await verifyCode(implementation.address, implementation.codeHash);
      }
      if ((await client.getBlock({ blockNumber: b.number })).hash !== b.hash)
        throw Error("Executor reference reorganized");
    },
  };
}
