import { z } from "zod";
import { keccak256, stringToHex, verifyMessage } from "viem";

export const earnChainIds = [1, 143, 4663, 8453, 42161, 43114] as const;
export const earnChainSchema = z.union(earnChainIds.map((id) => z.literal(id)));
export type EarnChainId = z.infer<typeof earnChainSchema>;
export const vaultFamilySchema = z.enum(["erc4626", "morpho-v1", "morpho-v2"]);
export type VaultFamily = z.infer<typeof vaultFamilySchema>;
export const earnActionSchema = z.enum([
  "deposit",
  "withdraw",
  "redeem",
  "private-payout",
  "private-return",
  "gas-bootstrap",
]);
export type EarnAction = z.infer<typeof earnActionSchema>;
const address = z
  .string()
  .regex(/^0x[0-9a-f]{40}$/)
  .refine((v) => !/^0x0{40}$/.test(v));
export const hashSchema = z.string().regex(/^0x[0-9a-f]{64}$/);
export const revisionSchema = z.string().regex(/^(0|[1-9][0-9]{0,19})$/);
const policyId = z.string().regex(/^[a-z0-9][a-z0-9:._-]{0,127}$/);
export const vaultAssetSchema = z.strictObject({
  address,
  symbol: z.enum(["USDC", "USDT", "USDG"]),
  decimals: z.number().int().min(0).max(36),
  assetId: z
    .string()
    .min(8)
    .max(256)
    .regex(/^(?:nep141:[a-z0-9_.-]+|nep245:[a-z0-9_.-]+:[A-Za-z0-9_.:-]+)$/),
});
export const vaultRuntimeSchema = z.strictObject({
  codeHash: hashSchema,
  implementation: z
    .strictObject({ kind: z.literal("eip1967"), address, codeHash: hashSchema })
    .optional(),
});
const descriptorFields = {
  runtime: vaultRuntimeSchema.optional(),
  vaultId: z
    .string()
    .regex(/^eip155:(1|143|4663|8453|42161|43114):0x[0-9a-f]{40}$/),
  chainId: earnChainSchema,
  address,
  family: vaultFamilySchema,
  asset: vaultAssetSchema,
  shareDecimals: z.number().int().min(0).max(36),
  executionPolicyId: policyId,
};

/** Arrays retain their semantic order; callers sort registry sets explicitly. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number" && Number.isSafeInteger(value))
    return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (
    value &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  }
  throw new Error("Invalid canonical registry data");
}
export function descriptorHash(value: unknown): string {
  const { descriptorHash: _ignored, ...descriptor } = value as Record<
    string,
    unknown
  >;
  return keccak256(stringToHex(canonicalJson(descriptor)));
}
export const vaultCandidateSchema = z
  .strictObject(descriptorFields)
  .superRefine((v, ctx) => {
    if (v.vaultId !== `eip155:${v.chainId}:${v.address}`)
      ctx.addIssue({ code: "custom", message: "Vault identity mismatch" });
    if (v.asset.address === v.address)
      ctx.addIssue({
        code: "custom",
        message: "Vault cannot be its underlying asset",
      });
  });
export const vaultDescriptorSchema = z
  .strictObject({ ...descriptorFields, descriptorHash: hashSchema })
  .superRefine((v, ctx) => {
    if (v.vaultId !== `eip155:${v.chainId}:${v.address}`)
      ctx.addIssue({ code: "custom", message: "Vault identity mismatch" });
    if (v.asset.address === v.address || v.descriptorHash !== descriptorHash(v))
      ctx.addIssue({ code: "custom", message: "Vault descriptor mismatch" });
  });
export type VaultCandidateV1 = z.infer<typeof vaultCandidateSchema>;
export type VaultDescriptorV1 = z.infer<typeof vaultDescriptorSchema>;
export const vaultRefSchema = z.strictObject({
  vaultId: descriptorFields.vaultId,
  descriptorHash: hashSchema,
  registryRevision: revisionSchema,
});
export type VaultRefV1 = z.infer<typeof vaultRefSchema>;
export const earnPolicyTupleSchema = z.strictObject({
  executionPolicyId: policyId,
  chainId: earnChainSchema,
  family: vaultFamilySchema,
  actions: z
    .array(earnActionSchema)
    .min(1)
    .max(6)
    .refine((a) => new Set(a).size === a.length),
});
export type EarnPolicyTupleV1 = z.infer<typeof earnPolicyTupleSchema>;
export const earnRegistryBodySchema = z
  .strictObject({
    version: z.literal(1),
    revision: revisionSchema,
    issuedAtMs: z.number().int().nonnegative().safe(),
    validUntilMs: z.number().int().positive().safe(),
    entries: z
      .array(
        z.strictObject({
          descriptor: vaultDescriptorSchema,
          depositEnabled: z.boolean(),
        }),
      )
      .max(256),
    executionPolicies: z.array(earnPolicyTupleSchema).max(128),
  })
  .superRefine((v, ctx) => {
    if (v.validUntilMs <= v.issuedAtMs)
      ctx.addIssue({ code: "custom", message: "Invalid registry lifetime" });
    if (
      new Set(v.entries.map((e) => e.descriptor.vaultId)).size !==
        v.entries.length ||
      new Set(v.executionPolicies.map((p) => p.executionPolicyId)).size !==
        v.executionPolicies.length
    ) {
      ctx.addIssue({ code: "custom", message: "Duplicate registry identity" });
    }
    for (const { descriptor: d } of v.entries) {
      if (
        !v.executionPolicies.some(
          (p) =>
            p.executionPolicyId === d.executionPolicyId &&
            p.chainId === d.chainId &&
            p.family === d.family &&
            [
              "deposit",
              "private-payout",
              "private-return",
              "gas-bootstrap",
            ].every((action) => p.actions.includes(action as EarnAction)) &&
            (p.actions.includes("withdraw") || p.actions.includes("redeem")),
        )
      ) {
        ctx.addIssue({
          code: "custom",
          message: "Missing complete vault execution policy",
        });
      }
    }
  });
export type EarnRegistryBodyV1 = z.infer<typeof earnRegistryBodySchema>;
export const signedEarnRegistrySchema = z.strictObject({
  body: earnRegistryBodySchema,
  signature: z.string().regex(/^0x[0-9a-f]{130}$/),
});
export type SignedEarnRegistryV1 = z.infer<typeof signedEarnRegistrySchema>;
const asciiCompare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export function canonicalRegistryBody(
  body: EarnRegistryBodyV1,
): EarnRegistryBodyV1 {
  return {
    ...body,
    entries: [...body.entries].sort((a, b) =>
      asciiCompare(a.descriptor.vaultId, b.descriptor.vaultId),
    ),
    executionPolicies: [...body.executionPolicies].sort((a, b) =>
      asciiCompare(a.executionPolicyId, b.executionPolicyId),
    ),
  };
}
export function registryMessage(body: EarnRegistryBodyV1): string {
  return `gizu:earn-vault-registry:v1\n${canonicalJson(canonicalRegistryBody(body))}`;
}
export function parseEarnVaultCandidates(json: string): VaultCandidateV1[] {
  if (Buffer.byteLength(json) > 262144)
    throw new Error("Vault candidates too large");
  const candidates = z
    .array(vaultCandidateSchema)
    .min(1)
    .max(256)
    .parse(JSON.parse(json));
  if (new Set(candidates.map((v) => v.vaultId)).size !== candidates.length)
    throw new Error("Duplicate vault candidate");
  return candidates;
}

/** Release data is independent of public funding and the legacy two-profile API. */
export interface EarnRegistryRevisionStore {
  observe(signer: string, revision: string, bodyHash: string): Promise<boolean>;
}
type RegistryRuntime = {
  executableDescriptor?(descriptor: VaultDescriptorV1): boolean;
  executionPolicies?: readonly EarnPolicyTupleV1[];
  revisionStore?: EarnRegistryRevisionStore;
};
export class EarnVaultRegistry {
  private superseded = false;
  private observationUnavailable = false;
  private constructor(
    private readonly signed: SignedEarnRegistryV1 | null,
    private readonly chains: readonly number[],
    private readonly now: () => number,
    private readonly runtime: RegistryRuntime = {},
    private readonly runtimeSigner?: string,
  ) {}
  static async load(
    json?: string,
    signer?: string,
    chains: readonly number[] = [],
    nowMs?: number,
    minimumRevision = "0",
    runtime: RegistryRuntime = {},
  ): Promise<EarnVaultRegistry> {
    revisionSchema.parse(minimumRevision);
    if (!json)
      return new EarnVaultRegistry(null, chains, () => nowMs ?? Date.now());
    if (Buffer.byteLength(json) > 1048576)
      throw new Error("Registry too large");
    const signed = signedEarnRegistrySchema.parse(JSON.parse(json));
    if (!signer || !/^0x[0-9a-f]{40}$/i.test(signer))
      throw new Error("Missing registry signature identity");
    let verified = false;
    try {
      verified = await verifyMessage({
        address: signer as `0x${string}`,
        message: registryMessage(signed.body),
        signature: signed.signature as `0x${string}`,
      });
    } catch {
      /* fixed public error below */
    }
    if (!verified) throw new Error("Invalid registry signature");
    if (BigInt(signed.body.revision) < BigInt(minimumRevision))
      throw new Error("Registry revision rollback");
    const registry = new EarnVaultRegistry(
      signed,
      [...chains],
      () => nowMs ?? Date.now(),
      runtime,
      signer.toLowerCase(),
    );
    if (runtime.revisionStore) {
      let current: boolean;
      try {
        current = await runtime.revisionStore.observe(
          signer.toLowerCase(),
          signed.body.revision,
          keccak256(
            stringToHex(canonicalJson(canonicalRegistryBody(signed.body))),
          ),
        );
      } catch {
        registry.observationUnavailable = true;
        return registry;
      }
      if (!current) throw new Error("Registry revision rollback or conflict");
    }
    return registry;
  }
  private fresh(): boolean {
    return (
      !this.superseded &&
      !this.observationUnavailable &&
      !!this.signed &&
      this.signed.body.issuedAtMs <= this.now() &&
      this.now() < this.signed.body.validUntilMs
    );
  }
  async refreshAdmission(): Promise<void> {
    if (!this.signed || !this.runtime.revisionStore || this.superseded) return;
    try {
      const current = await this.runtime.revisionStore.observe(
        this.runtimeSigner!,
        this.signed.body.revision,
        keccak256(
          stringToHex(canonicalJson(canonicalRegistryBody(this.signed.body))),
        ),
      );
      this.observationUnavailable = false;
      if (!current) this.superseded = true;
    } catch {
      this.observationUnavailable = true;
    }
  }
  private executable(d: VaultDescriptorV1): boolean {
    const signedPolicy = this.signed?.body.executionPolicies.find(
      (p) => p.executionPolicyId === d.executionPolicyId,
    );
    return (
      !!signedPolicy &&
      (this.runtime.executableDescriptor?.(d) ?? true) &&
      !!this.runtime.executionPolicies?.some(
        (p) =>
          p.executionPolicyId === d.executionPolicyId &&
          p.chainId === d.chainId &&
          p.family === d.family &&
          signedPolicy.actions.every((action) => p.actions.includes(action)),
      )
    );
  }
  resolveVault(
    input: VaultRefV1,
    purpose: "new-deposit" | "withdraw" | "recover",
  ): VaultDescriptorV1 {
    const ref = vaultRefSchema.parse(input);
    const row = this.signed?.body.entries.find(
      (entry) => entry.descriptor.vaultId === ref.vaultId,
    );
    if (!row || row.descriptor.descriptorHash !== ref.descriptorHash)
      throw new Error("Vault descriptor unavailable");
    if (BigInt(ref.registryRevision) > BigInt(this.signed!.body.revision))
      throw new Error("Unknown registry revision");
    if (purpose === "new-deposit") {
      if (!this.fresh()) throw new Error("Registry expired or not yet valid");
      if (!row.depositEnabled || !this.chains.includes(row.descriptor.chainId))
        throw new Error("Vault deposit disabled");
      if (!this.executable(row.descriptor))
        throw new Error("Vault execution unavailable");
      // Saved children retain their original reference across registry releases.
      // The exact descriptor and all current admission gates above still apply.
    }
    return structuredClone(row.descriptor);
  }
  /** Sponsorship inherits the authenticated business action's admission purpose. */
  async resolveAction(
    ref: VaultRefV1,
    action: EarnAction | "read",
    context: {
      sealedRegistryJson?: string;
      pinnedSigner?: string;
      sponsoredAction?: "deposit" | "withdraw" | "redeem";
    } = {},
  ): Promise<VaultDescriptorV1> {
    const { sealedRegistryJson, pinnedSigner, sponsoredAction } = context;
    if (sponsoredAction && action !== "gas-bootstrap")
      throw Error("Unexpected sponsored action");
    const businessAction = sponsoredAction ?? action;
    let descriptor: VaultDescriptorV1;
    let policy: EarnRegistryBodyV1["executionPolicies"][number] | undefined;
    if (sealedRegistryJson) {
      if (
        !pinnedSigner ||
        !["withdraw", "redeem", "private-return", "read"].includes(
          businessAction,
        )
      )
        throw Error("Historical vault action unavailable");
      const historical = await this.resolveSealedVault(
        sealedRegistryJson,
        pinnedSigner,
        ref,
      );
      descriptor = historical.descriptor;
      policy = historical.policy;
    } else {
      await this.refreshAdmission();
      descriptor = this.resolveVault(
        ref,
        ["deposit", "private-payout", "gas-bootstrap"].includes(businessAction)
          ? "new-deposit"
          : "withdraw",
      );
      policy = this.signed?.body.executionPolicies.find(
        (p) => p.executionPolicyId === descriptor.executionPolicyId,
      );
    }
    for (const required of new Set([action, businessAction]))
      if (required !== "read" && !policy?.actions.includes(required))
        throw Error("Action outside signed vault policy");
    return descriptor;
  }
  /** Only authenticated saved snapshots may be used by operation recovery. A
   * current catalog is never its authority. Role/ownership is checked by native. */
  async resolveSealedVault(
    sealedRegistryJson: string,
    pinnedSigner: string,
    ref: VaultRefV1,
  ) {
    const historical = await EarnVaultRegistry.load(
      sealedRegistryJson,
      pinnedSigner,
      [],
      this.now(),
    );
    const descriptor = historical.resolveVault(ref, "recover");
    if (historical.signed!.body.revision !== ref.registryRevision)
      throw new Error("Sealed registry revision mismatch");
    const policy = historical.signed!.body.executionPolicies.find(
      (p) => p.executionPolicyId === descriptor.executionPolicyId,
    )!;
    return { descriptor, policy: structuredClone(policy) };
  }
  capabilities() {
    const entries = this.fresh()
      ? this.signed!.body.entries.filter(
          (e) =>
            e.depositEnabled &&
            this.chains.includes(e.descriptor.chainId) &&
            this.executable(e.descriptor),
        )
      : [];
    return structuredClone({
      earnVaultContractVersion: 3 as const,
      registry: this.signed,
      entries,
      executionPolicies: this.fresh()
        ? this.signed!.body.executionPolicies.filter((p) =>
            entries.some(
              (e) => e.descriptor.executionPolicyId === p.executionPolicyId,
            ),
          )
        : [],
    });
  }
}
