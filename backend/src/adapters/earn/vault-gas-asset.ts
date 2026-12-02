import { earnExecutionChain } from "./execution-policy.ts";
import { providerAsset } from "./vault-provider-assets.ts";
import { z } from "zod";
import { zeroAddress, type Address } from "viem";
import { earnChainSchema, type EarnChainId } from "../../domain/earn-vaults.ts";
import { auroraRoutes } from "./fee-policy.ts";

/** Operator's independently reviewed provider-to-chain asset mapping. Never accepted on a plan request. */
export const gasAssetSchema = z
  .strictObject({
    chainId: earnChainSchema,
    kind: z.enum(["erc20", "native"]),
    delivery: z.enum(["erc20-transfer", "direct-native"]),
    address: z
      .string()
      .regex(/^0x[0-9a-f]{40}$/)
      .transform((v) => v as Address),
    assetId: z.string().regex(/^nep(141|245):[!-~]{1,250}$/),
    decimals: z.number().int().min(0).max(36),
    symbol: z.string().regex(/^[A-Za-z0-9]{1,12}$/),
    feeRoute: z.enum(auroraRoutes),
  })
  .refine((g) =>
    g.kind === "native"
      ? g.delivery === "direct-native" &&
        g.address === zeroAddress &&
        g.decimals === 18
      : g.delivery === "erc20-transfer" && g.address !== zeroAddress,
  )
  .refine((g) => g.feeRoute === "gasReserve" + g.chainId)
  .refine((g) => {
    if (g.kind === "native")
      return g.symbol === earnExecutionChain(g.chainId).nativeCurrency.symbol;
    const token = providerAsset(g.chainId);
    return (
      g.symbol === token.symbol &&
      g.decimals === token.decimals &&
      g.address === token.token.toLowerCase() &&
      g.assetId === token.assetId
    );
  });
export type GasAsset = z.infer<typeof gasAssetSchema>;
export function loadGasAssets(raw?: string): GasAsset[] {
  if (!raw) return [];
  if (Buffer.byteLength(raw) > 16384)
    throw Error("Invalid gas asset qualification");
  const rows = z.array(gasAssetSchema).max(6).parse(JSON.parse(raw));
  if (new Set(rows.map((g) => g.chainId)).size !== rows.length)
    throw Error("Ambiguous gas asset qualification");
  return rows;
}
export function qualifiedGasAsset(
  rows: readonly GasAsset[] | undefined,
  chain: EarnChainId,
) {
  const match = rows?.find((g) => g.chainId === chain);
  if (!match) throw Error("Gas reserve delivery unqualified");
  return match;
}
