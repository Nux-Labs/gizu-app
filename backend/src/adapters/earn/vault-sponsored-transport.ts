import { z } from "zod";
import { providerAsset } from "./vault-provider-assets.ts";
import type { SponsoredVaultOriginExpectation } from "./sponsored-vault-origin.ts";

const nonzeroHash = z
  .string()
  .regex(/^0x[0-9a-f]{64}$/)
  .refine(
    (v) =>
      !/^0x0{64}$/.test(v) &&
      v !==
        "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470",
  );
export const baseSponsorPinsSchema = z.strictObject({
  entryPoint: z.literal("0x4337084d9e255ff0702461cf8895ce9e3b5ff108"),
  implementation: z.literal("0xe6cae83bde06e4c305530e199d7217f42808555b"),
  paymaster: z.literal("0x888888888888ec68a58ab8094cc1ad20ba3d2402"),
  gasToken: z
    .string()
    .refine((v) => v === providerAsset(8453).token.toLowerCase()),
  codeHashes: z.strictObject({
    entryPoint: nonzeroHash,
    implementation: nonzeroHash,
    paymaster: nonzeroHash,
    gasToken: nonzeroHash,
  }),
});
export type BaseSponsorPins = z.infer<typeof baseSponsorPinsSchema>;
/** Optional release qualification. A missing/bad artifact disables this new mode. */
export function loadBaseSponsorPins(raw?: string): BaseSponsorPins | undefined {
  if (!raw || raw.length > 8192) return undefined;
  try {
    return baseSponsorPinsSchema.parse(JSON.parse(raw));
  } catch {
    return undefined;
  }
}
export type SponsoredReturnBinding = BaseSponsorPins & {
  kind: "entrypoint-v0.8";
  chainId: 8453;
  originalEntryPointNonce: string;
  callData: string;
  maximumFeeTokenAtoms: string;
};
export function sponsoredExpectation(
  binding: SponsoredReturnBinding,
  owner: string,
  transactionHash: string,
  userOperationHash: string,
): SponsoredVaultOriginExpectation {
  return { ...binding, owner, transactionHash, userOperationHash };
}
