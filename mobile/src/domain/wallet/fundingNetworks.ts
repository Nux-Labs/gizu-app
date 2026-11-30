import type { FundingChainId, FundingSourceKey } from "./storedSigner";

export const fundingTokens: Readonly<Record<FundingChainId, string>> = {
  143: "0x754704bc059f8c67012fed69bc8a327a5aafb603",
  8453: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  42161: "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
  43114: "0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e",
};
export function isFundingChain(value: unknown): value is FundingChainId {
  return value === 143 || value === 8453 || value === 42161 || value === 43114;
}
export function fundingSourceIdentity(source: FundingSourceKey): string {
  if (
    !isFundingChain(source.sourceChainId) ||
    source.token.toLowerCase() !== fundingTokens[source.sourceChainId] ||
    !Number.isSafeInteger(source.accountIndex) ||
    source.accountIndex < 1 ||
    source.accountIndex === 2 ||
    (source.sourceChainId !== 143 && source.accountIndex !== 1) ||
    !/^0x[0-9a-f]{40}$/i.test(source.owner)
  )
    throw new Error("Invalid funding source");
  return `${source.sourceChainId}:${source.token.toLowerCase()}:${source.owner.toLowerCase()}`;
}

/** Version 2 can only authorize its original transaction transports. */
export function fundingCapabilityChains(raw: unknown): readonly FundingChainId[] | null {
  if (!raw || typeof raw !== "object" || !("fundingContractVersion" in raw)) return null;
  if (raw.fundingContractVersion !== 2 && raw.fundingContractVersion !== 3) return [];
  if (!("fundingChainIds" in raw) || !Array.isArray(raw.fundingChainIds)) return [];
  const ids: unknown[] = raw.fundingChainIds;
  if (
    !ids.length ||
    ids.length > 4 ||
    !ids.every(isFundingChain) ||
    new Set(ids).size !== ids.length
  )
    return [];
  if (raw.fundingContractVersion === 2) return ids.includes(43114) ? [] : ids;
  if (
    !("fundingTransports" in raw) ||
    !raw.fundingTransports ||
    typeof raw.fundingTransports !== "object"
  )
    return [];
  const transports = raw.fundingTransports as Record<string, unknown>;
  if (
    Object.keys(transports).length !== ids.length ||
    ids.some((id) => transports[id] !== (id === 43114 ? "biconomy-permit" : "pimlico-7702"))
  )
    return [];
  return ids;
}
