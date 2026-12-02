import { z } from "zod";
import { keccak256, type Hex } from "viem";
import {
  earnActionSchema,
  earnChainSchema,
  hashSchema,
  vaultFamilySchema,
  vaultRuntimeSchema,
  type EarnChainId,
  type VaultFamily,
  type VaultCandidateV1,
  descriptorHash,
} from "../../domain/earn-vaults.ts";

const routerSchema = z.strictObject({
  address: z
    .string()
    .regex(/^0x[0-9a-f]{40}$/)
    .refine((a) => !/^0x0{40}$/.test(a)),
  runtimeCodeHash: hashSchema,
  kind: z.enum(["erc4626-alliance", "morpho-bundles"]),
});
export const executionQualificationInputSchema = z.strictObject({
  chainId: earnChainSchema,
  family: vaultFamilySchema,
  router: routerSchema.optional(),
  factory: z
    .strictObject({
      address: routerSchema.shape.address,
      runtimeCodeHash: hashSchema,
      vaultAddress: routerSchema.shape.address,
    })
    .optional(),
  vaultRuntime: z
    .strictObject({
      address: routerSchema.shape.address,
      runtime: vaultRuntimeSchema,
    })
    .optional(),
  provenance: z
    .strictObject({
      sourceUrl: z.url().refine((u) => u.startsWith("https://")),
      sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
      compiler: z.string().min(1).max(128),
      buildRuntimeCodeHash: hashSchema,
    })
    .optional(),
});
export type ExecutionQualificationInput = z.infer<
  typeof executionQualificationInputSchema
>;
export interface VaultRuntimeProbes {
  block(number?: bigint): Promise<{ number: bigint; hash: Hex }>;
  code(address: string, number: bigint): Promise<Hex>;
  slot(address: string, number: bigint): Promise<Hex>;
}
export const implementationSlot =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
export async function checkVaultRuntime(
  address: string,
  expected: z.infer<typeof vaultRuntimeSchema>,
  probes: VaultRuntimeProbes,
) {
  const anchor = await probes.block();
  const code = await probes.code(address, anchor.number);
  if (code === "0x" || keccak256(code) !== expected.codeHash)
    throw new Error("VAULT_RUNTIME_MISMATCH");
  const word = await probes.slot(address, anchor.number);
  const target = expected.implementation;
  const expectedWord = target
    ? "0x" + "0".repeat(24) + target.address.slice(2)
    : "0x" + "0".repeat(64);
  if (word.toLowerCase() !== expectedWord)
    throw new Error("VAULT_PROXY_IDENTITY_MISMATCH");
  if (target) {
    const implementation = await probes.code(target.address, anchor.number);
    if (
      implementation === "0x" ||
      keccak256(implementation) !== target.codeHash
    )
      throw new Error("VAULT_IMPLEMENTATION_MISMATCH");
  }
  const canonical = await probes.block(anchor.number);
  if (canonical.hash !== anchor.hash || canonical.number !== anchor.number)
    throw new Error("VAULT_RUNTIME_BLOCK_CHANGED");
  return {
    address,
    runtime: expected,
    blockNumber: anchor.number.toString(),
    blockHash: anchor.hash,
  };
}
export interface ExecutionQualificationProbes {
  factoryContains?(
    address: string,
    method: "isMetaMorpho" | "isVaultV2",
    vault: string,
    blockNumber: bigint,
  ): Promise<boolean>;
  vaultRuntime?: VaultRuntimeProbes;
  chainId(): Promise<number>;
  runtimeCode(address: string): Promise<Hex>;
  /** These run controlled chain-specific acceptance, never a source-funding test.
   * No default successful implementation exists; missing evidence fails closed. */
  forkAcceptance?(input: ExecutionQualificationInput): Promise<{
    passed: boolean;
    evidenceHash: string;
    actions: z.infer<typeof earnActionSchema>[];
  }>;
  gasAcceptance?(
    input: ExecutionQualificationInput,
  ): Promise<{ passed: boolean; evidenceHash: string }>;
}
export async function qualifyExecutionPolicy(
  candidate: ExecutionQualificationInput,
  probes: ExecutionQualificationProbes,
) {
  const input = executionQualificationInputSchema.parse(candidate);
  const blockers: string[] = [];
  let observedCodeHash: string | null = null;
  try {
    if ((await probes.chainId()) !== input.chainId)
      blockers.push("RPC_CHAIN_MISMATCH");
  } catch {
    blockers.push("RPC_UNAVAILABLE");
  }
  if (
    !input.router ||
    input.router.kind !== "erc4626-alliance" ||
    !input.provenance
  )
    blockers.push("GUARDED_ROUTER_UNQUALIFIED");
  else {
    try {
      const code = await probes.runtimeCode(input.router.address);
      observedCodeHash = code === "0x" ? null : keccak256(code);
      if (
        !observedCodeHash ||
        observedCodeHash !== input.router.runtimeCodeHash ||
        observedCodeHash !== input.provenance.buildRuntimeCodeHash
      ) {
        blockers.push("ROUTER_RUNTIME_MISMATCH");
      }
    } catch {
      blockers.push("ROUTER_CODE_UNAVAILABLE");
    }
  }
  let observedFactory: {
    address: string;
    vaultAddress: string;
    blockHash: Hex;
    blockNumber: string;
  } | null = null;
  if (input.family !== "erc4626") {
    try {
      const f = input.factory,
        rpc = probes.vaultRuntime;
      if (
        !f ||
        !rpc ||
        !probes.factoryContains ||
        (input.vaultRuntime && input.vaultRuntime.address !== f.vaultAddress)
      )
        throw Error();
      const at = await rpc.block();
      const code = await rpc.code(f.address, at.number);
      const method =
        input.family === "morpho-v1" ? "isMetaMorpho" : "isVaultV2";
      if (
        code === "0x" ||
        keccak256(code) !== f.runtimeCodeHash ||
        !(await probes.factoryContains(
          f.address,
          method,
          f.vaultAddress,
          at.number,
        ))
      )
        throw Error();
      const canonical = await rpc.block(at.number);
      if (canonical.hash !== at.hash || canonical.number !== at.number)
        throw Error();
      observedFactory = {
        address: f.address,
        vaultAddress: f.vaultAddress,
        blockNumber: at.number.toString(),
        blockHash: at.hash,
      };
    } catch {
      blockers.push("MORPHO_FACTORY_UNQUALIFIED");
    }
  }
  let observedVaultRuntime: Awaited<
    ReturnType<typeof checkVaultRuntime>
  > | null = null;
  if (input.vaultRuntime) {
    try {
      if (!probes.vaultRuntime) throw new Error("Missing runtime probes");
      observedVaultRuntime = await checkVaultRuntime(
        input.vaultRuntime.address,
        input.vaultRuntime.runtime,
        probes.vaultRuntime,
      );
    } catch {
      blockers.push("VAULT_RUNTIME_UNQUALIFIED");
    }
  }
  let forkEvidence: string | null = null,
    gasEvidence: string | null = null;
  if (
    probes.forkAcceptance &&
    input.router &&
    input.provenance &&
    blockers.length === 0
  ) {
    try {
      const result = await probes.forkAcceptance(input);
      const required = [
        "deposit",
        "withdraw",
        "redeem",
        "private-return",
        "private-payout",
        "gas-bootstrap",
      ] as const;
      if (
        !result.passed ||
        !hashSchema.safeParse(result.evidenceHash).success ||
        !required.every((a) => result.actions.includes(a))
      )
        blockers.push("FORK_ACCEPTANCE_FAILED");
      else forkEvidence = result.evidenceHash;
    } catch {
      blockers.push("FORK_ACCEPTANCE_FAILED");
    }
  } else blockers.push("FORK_ACCEPTANCE_MISSING");
  if (probes.gasAcceptance && blockers.length === 0) {
    try {
      const result = await probes.gasAcceptance(input);
      if (!result.passed || !hashSchema.safeParse(result.evidenceHash).success)
        blockers.push("EARN_GAS_TRANSPORT_UNQUALIFIED");
      else gasEvidence = result.evidenceHash;
    } catch {
      blockers.push("EARN_GAS_TRANSPORT_UNQUALIFIED");
    }
  } else blockers.push("EARN_GAS_TRANSPORT_UNQUALIFIED");
  return {
    chainId: input.chainId,
    family: input.family,
    qualified: blockers.length === 0,
    blockers,
    observedCodeHash,
    observedVaultRuntime,
    observedFactory,
    forkEvidence,
    gasEvidence,
  };
}

export interface VaultQualificationProbes {
  runtime?(chainId: EarnChainId): VaultRuntimeProbes;
  inspect(candidate: VaultCandidateV1): Promise<{
    chainId: number;
    asset: string;
    assetDecimals: number;
    shareDecimals: number;
    supportedTokenBehavior: boolean;
    family: VaultFamily;
    completeDepositReturnRoute: boolean;
  }>;
  execution(
    chainId: EarnChainId,
    family: VaultFamily,
    vaultAddress: string,
  ): Promise<{
    qualified: boolean;
    observedFactory?: { vaultAddress: string } | null;
  }>;
}
export async function qualifyEarnVaults(
  candidates: VaultCandidateV1[],
  probes: VaultQualificationProbes,
) {
  const entries = [];
  for (const candidate of candidates) {
    const state = await probes.inspect(candidate);
    const execution = await probes.execution(
      candidate.chainId,
      candidate.family,
      candidate.address,
    );
    if (candidate.runtime) {
      if (!probes.runtime)
        throw new Error("Vault runtime qualification unavailable");
      await checkVaultRuntime(
        candidate.address,
        candidate.runtime,
        probes.runtime(candidate.chainId),
      );
    }
    if (
      state.chainId !== candidate.chainId ||
      state.asset.toLowerCase() !== candidate.asset.address ||
      state.assetDecimals !== candidate.asset.decimals ||
      state.shareDecimals !== candidate.shareDecimals ||
      state.family !== candidate.family ||
      !state.supportedTokenBehavior ||
      !state.completeDepositReturnRoute ||
      !execution.qualified ||
      (candidate.family !== "erc4626" &&
        execution.observedFactory?.vaultAddress !== candidate.address)
    )
      throw new Error("Earn vault qualification failed");
    entries.push({
      descriptor: { ...candidate, descriptorHash: descriptorHash(candidate) },
      depositEnabled: true,
    });
  }
  return { entries };
}
