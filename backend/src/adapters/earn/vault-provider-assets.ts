import { z } from "zod";
import { type Address } from "viem";
import { earnChainSchema, vaultAssetSchema } from "../../domain/earn-vaults.ts";
import { auroraRoutes } from "./fee-policy.ts";
import {
  earnChainIds,
  type EarnChainId,
  type VaultDescriptorV1,
} from "../../domain/earn-vaults.ts";
import { ethereumUsdcAssetId, robinhoodUsdgAssetId } from "../aurora/assets.ts";
import { fundingChain } from "../pimlico/funding-chains.ts";
import { ROBINHOOD_PROFILE } from "./robinhood-vault.ts";
import { ETHEREUM_PROFILE } from "./vault.ts";

/** Token and provider identifiers come only from configured public routes. No source signer or transport is selected here. */
export function providerAsset(chainId: EarnChainId) {
  const decimals = 6 as const;
  if (chainId === 1)
    return {
      chainId,
      decimals,
      symbol: "USDC" as const,
      token: ETHEREUM_PROFILE.usdc,
      assetId: ethereumUsdcAssetId,
      returnFeeRoute: "returnUsdc" as const,
      payoutFeeRoute: "payoutEthereum" as const,
    };
  if (chainId === 4663)
    return {
      chainId,
      decimals,
      symbol: "USDG" as const,
      token: ROBINHOOD_PROFILE.token,
      assetId: robinhoodUsdgAssetId,
      returnFeeRoute: "returnRobinhood" as const,
      payoutFeeRoute: "payoutRobinhood" as const,
    };
  const asset = fundingChain(chainId);
  const fees = {
    143: "returnMonadUsdc",
    8453: "returnBaseUsdc",
    42161: "returnArbitrumUsdc",
    43114: "returnAvalancheUsdc",
  } as const;
  return {
    chainId,
    decimals,
    symbol: "USDC" as const,
    token: asset.token,
    assetId: asset.originAsset,
    returnFeeRoute: fees[chainId],
    payoutFeeRoute: (
      {
        143: "payoutMonadUsdc",
        8453: "payoutBaseUsdc",
        42161: "payoutArbitrumUsdc",
        43114: "payoutAvalancheUsdc",
      } as const
    )[chainId],
  };
}
const configuredSchema = vaultAssetSchema
  .extend({
    chainId: earnChainSchema,
    payoutFeeRoute: z.enum(auroraRoutes),
    returnFeeRoute: z.enum(auroraRoutes),
  })
  .refine(
    (a) =>
      a.payoutFeeRoute === "payout" + a.chainId + a.symbol &&
      a.returnFeeRoute === "return" + a.chainId + a.symbol,
  );
export type ConfiguredAsset = ReturnType<typeof loadProviderAssets>[number];
export function loadProviderAssets(raw?: string) {
  const values = raw
    ? z.array(configuredSchema).max(64).parse(JSON.parse(raw))
    : [];
  const extra = values.map(({ address, ...asset }) => ({
    ...asset,
    token: address as Address,
  }));
  const all = [...earnChainIds.map(providerAsset), ...extra];
  if (
    new Set(all.map((a) => a.assetId)).size !== all.length ||
    new Set(all.map((a) => a.chainId + ":" + a.token.toLowerCase())).size !==
      all.length
  )
    throw Error("Ambiguous provider asset");
  return extra;
}
export function providerAssetById(
  assetId: string,
  configured: readonly ConfiguredAsset[] = [],
) {
  return [...earnChainIds.map(providerAsset), ...configured].find(
    (r) => r.assetId === assetId,
  );
}
export function descriptorProviderAsset(
  descriptor: VaultDescriptorV1,
  configured: readonly ConfiguredAsset[] = [],
) {
  const route = providerAssetById(descriptor.asset.assetId, configured);
  if (
    !route ||
    route.chainId !== descriptor.chainId ||
    descriptor.asset.decimals !== route.decimals ||
    descriptor.asset.symbol !== route.symbol ||
    descriptor.asset.address.toLowerCase() !== route.token.toLowerCase()
  )
    throw Error("Unqualified provider asset route");
  return route;
}
