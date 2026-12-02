import type { Address } from "viem";
import type { VaultDescriptorV1 } from "../../domain/earn-vaults.ts";
import { Erc4626VaultAdapter } from "./erc4626.ts";

/** All V3 calls use the qualified guarded router. Family-specific capacity
 * and gates are evaluated in readVaultSnapshot at the same block. */
export class MorphoVaultAdapter extends Erc4626VaultAdapter {
  override async snapshot(
    descriptor: VaultDescriptorV1,
    owner: Address,
    router: Address,
    blockNumber?: bigint,
  ) {
    if (descriptor.family !== "morpho-v1" && descriptor.family !== "morpho-v2")
      throw new Error("Morpho family required");
    return super.snapshot(descriptor, owner, router, blockNumber);
  }
}
