import { z } from "zod";
import {
  vaultRefSchema,
  type VaultDescriptorV1,
} from "../../domain/earn-vaults.ts";
import { privateUsdcAssetId } from "../aurora/assets.ts";
import {
  descriptorProviderAsset,
  type ConfiguredAsset,
} from "./vault-provider-assets.ts";
import {
  payoutSuballocationSchema,
  selectedVaultAllocation,
  distributionSchema,
} from "./distribution.ts";
import {
  requireVaultFeeRoute,
  type AuroraFeeQualification,
} from "./fee-policy.ts";
import { inspectIndicativeQuote } from "./payout-preview.ts";

import { qualifiedGasAsset, type GasAsset } from "./vault-gas-asset.ts";
const id = z.string().regex(/^[-a-zA-Z0-9_]{1,128}$/);
const address = z
  .string()
  .regex(/^0x[0-9a-f]{40}$/i)
  .refine((v) => !/^0x0{40}$/i.test(v));
const units = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,77})$/)
  .refine((v) => BigInt(v) < 1n << 256n);
const amount = units.refine((v) => v !== "0");
const scope = {
  earnContractVersion: z.literal(3),
  vault: vaultRefSchema,
  operationId: id,
  revision: z.number().int().positive().max(2147483647),
  walletGeneration: z.string().min(1).max(128),
  intentId: z.string().min(1).max(512),
  journeyId: id,
  cycleIndex: z.number().int().min(1).max(1000000),
  investmentSlot: z.number().int().min(0).max(4),
  owner: address,
  confidentialAccount: address,
  maxProviderFeeBps: z.number().int().min(0).max(100),
};
export const indicativePayout = z.strictObject({
  ...scope,
  suballocation: payoutSuballocationSchema.optional(),
  distribution: distributionSchema,
  leg: z.string().regex(/^invest:[0-4]$/),
  grossUsdcAtoms: amount,
  splitOffsetAtoms: units,
});
export const indicativeReturn = z.strictObject({
  ...scope,
  assetsAtoms: amount,
  sealedRegistryJson: z.string().min(1).max(1048576).optional(),
});
export type VaultIndicativeInput =
  z.infer<typeof indicativePayout> | z.infer<typeof indicativeReturn>;

export class VaultIndicativePreview {
  constructor(
    private readonly apiKey: string | undefined,
    private readonly fees: AuroraFeeQualification | undefined,
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly gasAssets?: readonly GasAsset[],
    private readonly providerAssets?: readonly ConfiguredAsset[],
  ) {}
  async preview(input: VaultIndicativeInput, descriptor: VaultDescriptorV1) {
    const payout = "distribution" in input;
    if (
      !this.apiKey ||
      input.vault.vaultId !== descriptor.vaultId ||
      input.vault.descriptorHash !== descriptor.descriptorHash ||
      input.intentId !==
        `earn-v3:${input.walletGeneration}:${descriptor.vaultId}:${input.cycleIndex}` ||
      input.confidentialAccount.toLowerCase() === input.owner.toLowerCase()
    )
      throw Error("Invalid indicative vault scope");
    const route = descriptorProviderAsset(descriptor, this.providerAssets);
    if (
      payout &&
      (input.leg !== `invest:${input.investmentSlot}` ||
        input.investmentSlot >= input.distribution.weightsBps.length)
    )
      throw Error("Invalid indicative distribution slot");
    const gas =
      payout && input.suballocation?.purpose === "gas-reserve"
        ? qualifiedGasAsset(this.gasAssets, descriptor.chainId)
        : undefined;
    const inputAmount = payout
      ? selectedVaultAllocation(
          input.suballocation,
          input.distribution,
          input.leg,
          BigInt(input.splitOffsetAtoms),
          BigInt(input.grossUsdcAtoms),
        ).toString()
      : input.assetsAtoms;
    const feeRoute =
      gas?.feeRoute ?? (payout ? route.payoutFeeRoute : route.returnFeeRoute);
    requireVaultFeeRoute(this.fees, feeRoute);
    const quotedAtMs = this.now(),
      inputAssetId = payout ? privateUsdcAssetId : route.assetId,
      outputAssetId = payout
        ? (gas?.assetId ?? route.assetId)
        : privateUsdcAssetId;
    const origin = payout ? "CONFIDENTIAL_INTENTS" : "ORIGIN_CHAIN";
    const request = {
      dry: true,
      swapType: "EXACT_INPUT",
      depositType: origin,
      depositMode: "SIMPLE",
      confidentiality: "advanced",
      amount: inputAmount,
      originAsset: inputAssetId,
      destinationAsset: outputAssetId,
      slippageTolerance: payout ? (route.chainId === 4663 ? 700 : 100) : 0,
      refundTo: (payout
        ? input.confidentialAccount
        : input.owner
      ).toLowerCase(),
      refundType: origin,
      recipient: (payout
        ? input.owner
        : input.confidentialAccount
      ).toLowerCase(),
      recipientType: payout ? "DESTINATION_CHAIN" : "CONFIDENTIAL_INTENTS",
      deadline: new Date(quotedAtMs + 600000).toISOString(),
    };
    const quote = await inspectIndicativeQuote(
      { auroraApiKey: this.apiKey, auroraFeeQualification: this.fees },
      this.fetcher,
      this.now,
      request,
      feeRoute,
      quotedAtMs,
      true,
    );
    if (quote.feePolicy.totalBps > input.maxProviderFeeBps)
      throw Error("Indicative provider fee exceeds approved limit");
    const { sealedRegistryJson: _, ...review } =
      input as VaultIndicativeInput & { sealedRegistryJson?: string };
    return {
      ...review,
      profileChainId: descriptor.chainId,
      kind: "preview" as const,
      readOnly: true as const,
      executionAvailable: false as const,
      assumption: payout
        ? "indicative-unfunded-confidential-route"
        : "indicative-before-vault-exit",
      inputAssetId,
      outputAssetId,
      inputDecimals: payout ? 6 : descriptor.asset.decimals,
      outputDecimals: payout ? (gas?.decimals ?? descriptor.asset.decimals) : 6,
      amountAtoms: inputAmount,
      ...quote,
    };
  }
}
