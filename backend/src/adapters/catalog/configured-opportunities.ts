import type {
  EarnVaultRegistry,
  EarnChainId,
  VaultDescriptorV1,
} from "../../domain/earn-vaults.ts";
import type { CatalogChain, CatalogEntry } from "../../domain/catalog.ts";
import { DomainError } from "../../domain/errors/domain-error.ts";
import { NotFoundError } from "../../domain/errors/not-found-error.ts";
import type {
  Opportunities,
  Opportunity,
  OpportunityDetail,
  OpportunityPage,
  ListOpportunitiesQuery,
  ProtocolFacet,
  TvlRecordsQuery,
} from "../../ports/opportunities.port.ts";
import type { VaultMetadata, VaultMetadataSource } from "./morpho-vaults.ts";
import { nativeCatalogAsset, nativeCatalogProfile } from "./native-catalog.ts";

const TTL_MS = 5 * 60 * 1000;
const METADATA_CONCURRENCY = 8;
async function mapConcurrent<T, U>(
  rows: T[],
  read: (row: T) => Promise<U>,
): Promise<U[]> {
  const result: U[] = new Array(rows.length);
  let next = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(rows.length, METADATA_CONCURRENCY) },
      async () => {
        while (next < rows.length) {
          const index = next++;
          result[index] = await read(rows[index]!);
        }
      },
    ),
  );
  return result;
}
type ListedEntry = CatalogEntry &
  Pick<Opportunity, "earnVault" | "earnVaultAdmittedUntilMs"> & {
    displayDescriptor?: VaultDescriptorV1;
  };
const chainNames: Record<EarnChainId, string> = {
  1: "Ethereum",
  143: "Monad",
  4663: "Robinhood",
  8453: "Base",
  42161: "Arbitrum",
  43114: "Avalanche",
};
const configuredId = (vault: Pick<CatalogEntry, "chainId" | "address">) =>
  `configured:${vault.chainId}:${vault.address.toLowerCase()}`;

/**
 * Combine historical profiles and explicit promotions with current signed registry admission.
 * Cache public metrics separately from the authorization to open new registered deposits.
 */
export class ConfiguredOpportunities implements Opportunities {
  private readonly metadata = new Map<
    string,
    { expires: number; promise: Promise<VaultMetadata | null> }
  >();
  private readonly details = new Map<
    string,
    { expires: number; promise: Promise<OpportunityDetail> }
  >();
  constructor(
    private readonly chains: CatalogChain[],
    private readonly vaults: CatalogEntry[],
    private readonly morpho: VaultMetadataSource,
    private readonly registry?: EarnVaultRegistry,
  ) {}

  private async entries(): Promise<ListedEntry[]> {
    await this.registry?.refreshAdmission();
    const caps = this.registry?.capabilities();
    const rows = new Map<string, ListedEntry>(
      this.vaults
        .filter((row) => this.chains.some((c) => c.id === row.chainId))
        .map((row) => [configuredId(row), row]),
    );
    if (!caps?.registry) return [...rows.values()];
    // Signed descriptive identity can outlive admission for an explicitly promoted vault.
    for (const { descriptor } of caps.registry.body.entries) {
      const key = configuredId(descriptor),
        configured = rows.get(key);
      if (configured?.featured)
        rows.set(key, { ...configured, displayDescriptor: descriptor });
    }
    for (const { descriptor } of caps.entries) {
      const policy = caps.executionPolicies.find(
        (p) => p.executionPolicyId === descriptor.executionPolicyId,
      );
      if (
        !policy?.actions.includes("withdraw") ||
        !policy.actions.includes("redeem")
      )
        continue;
      const key = configuredId(descriptor),
        configured = this.vaults.find((row) => configuredId(row) === key);
      const name =
        configured?.name ??
        `${descriptor.asset.symbol} vault · ${descriptor.address.slice(0, 6)}…${descriptor.address.slice(-4)}`;
      rows.set(key, {
        ...configured,
        address: descriptor.address,
        chainId: descriptor.chainId,
        name,
        earnVault: {
          name,
          descriptor,
          vault: {
            vaultId: descriptor.vaultId,
            descriptorHash: descriptor.descriptorHash,
            registryRevision: caps.registry.body.revision,
          },
        },
        earnVaultAdmittedUntilMs: caps.registry.body.validUntilMs,
      });
    }
    return [...rows.values()];
  }

  async catalogChains() {
    const chains = new Map(this.chains.map((chain) => [chain.id, chain]));
    for (const row of await this.entries())
      if (row.earnVault && !chains.has(row.chainId))
        chains.set(row.chainId, {
          id: row.chainId,
          name: chainNames[row.earnVault.descriptor.chainId],
        });
    return [...chains.values()];
  }

  private chain(id: number, registered = false): CatalogChain {
    const chain =
      this.chains.find((chain) => chain.id === id) ??
      (registered ? { id, name: chainNames[id as EarnChainId] } : undefined);
    if (!chain)
      throw new DomainError(
        "CATALOG_CHAIN_DISABLED",
        "catalog chain is not enabled",
      );
    return chain;
  }

  async list(query: ListOpportunitiesQuery): Promise<OpportunityPage> {
    const entries = await this.entries();
    this.chain(
      query.chainId,
      entries.some((row) => row.chainId === query.chainId && row.earnVault),
    );
    const configured = entries.filter(
      (vault) =>
        vault.chainId === query.chainId &&
        (vault.featured === true ||
          vault.earnVault ||
          nativeCatalogProfile(vault.chainId, vault.address)),
    );
    const metadataSignal = AbortSignal.timeout(5_000);
    let details = await mapConcurrent(configured, (vault) =>
      this.configuredDetail(vault, metadataSignal),
    );
    if (details.some((row) => row.earnVault)) {
      const fresh = new Set(
        (await this.entries()).filter((row) => row.earnVault).map(configuredId),
      );
      details = details.filter((row) => !row.earnVault || fresh.has(row.id));
    }
    // Featured vaults lead each chain so clients can show them first.
    const listed = [
      ...details.filter((row) => row.featured === true),
      ...details.filter((row) => row.featured !== true && row.asset),
    ];
    const search = query.search.toLowerCase().trim();
    const searched = listed.filter(
      (row) =>
        !search ||
        `${row.name} ${row.vaultAddress ?? ""}`.toLowerCase().includes(search),
    );
    const filtered = searched.filter(
      (row) => query.protocol === "all" || row.protocol.id === query.protocol,
    );
    return {
      list: filtered.slice(
        query.page * query.items,
        (query.page + 1) * query.items,
      ),
      total: filtered.length,
      facets: { protocols: protocolFacets(searched) },
    };
  }

  private lookup(
    chainId: number,
    address: string,
    signal = AbortSignal.timeout(5_000),
  ): Promise<VaultMetadata | null> {
    const key = `${chainId}:${address.toLowerCase()}`;
    const cached = this.metadata.get(key);
    if (cached && cached.expires > Date.now()) return cached.promise;
    const promise = new Promise<VaultMetadata | null>((resolve) => {
      const abort = () => resolve(null);
      if (signal.aborted) {
        resolve(null);
        return;
      }
      signal.addEventListener("abort", abort, { once: true });
      Promise.resolve()
        .then(() => this.morpho.lookup(chainId, address, signal))
        .catch(() => null)
        .then((value) => {
          signal.removeEventListener("abort", abort);
          resolve(value);
        });
    });
    this.metadata.set(key, { expires: Date.now() + TTL_MS, promise });
    return promise;
  }

  private configuredDetail(
    vault: ListedEntry,
    signal?: AbortSignal,
  ): Promise<OpportunityDetail> {
    const id = configuredId(vault);
    const cached = !vault.earnVault && this.details.get(id);
    if (cached && cached.expires > Date.now()) return cached.promise;
    const promise = (async (): Promise<OpportunityDetail> => {
      const registered = vault.earnVault,
        descriptor = registered?.descriptor ?? vault.displayDescriptor;
      const metadata =
        descriptor?.family === "erc4626"
          ? null
          : await this.lookup(vault.chainId, vault.address, signal);
      const chain = this.chain(vault.chainId, !!registered);
      const underlying = metadata?.asset ?? vault.asset;
      const asset = descriptor
        ? {
            address: descriptor.asset.address,
            symbol: descriptor.asset.symbol,
            decimals: descriptor.asset.decimals,
            name:
              underlying?.address.toLowerCase() === descriptor.asset.address
                ? underlying.name
                : descriptor.asset.symbol,
          }
        : vault.featured === true
          ? underlying
          : nativeCatalogAsset(vault.chainId, vault.address, underlying);
      const rate =
        metadata?.netApy === undefined ? null : metadata.netApy * 100;
      const name =
        metadata?.name ??
        vault.name ??
        metadata?.symbol ??
        vault.symbol ??
        `${chain.name} vault ${vault.address.slice(0, 6)}…${vault.address.slice(-4)}`;
      return {
        id,
        name,
        ...(registered
          ? {
              earnVault: { ...registered, name },
              earnVaultAdmittedUntilMs: vault.earnVaultAdmittedUntilMs,
            }
          : {}),
        status: "LISTED",
        symbol: metadata?.symbol ?? vault.symbol,
        chainId: chain.id,
        chain,
        protocol:
          descriptor?.family === "erc4626"
            ? { id: "erc4626", name: "ERC-4626" }
            : { id: "morpho", name: "Morpho" },
        vaultAddress: vault.address,
        ...(vault.featured === true ? { featured: true } : {}),
        asset,
        rateType: "apy",
        apr: rate,
        totalApr: rate,
        tvl: metadata?.totalAssetsUsd ?? null,
        nativeApr: null,
        dailyRewards: null,
        liveCampaigns: 0,
        description: metadata?.description ?? vault.description ?? "",
        action: "LEND",
        type: "VAULT",
        explorerAddress: vault.address,
        identifier: vault.address,
        depositUrl: vault.depositUrl ?? "",
        howToSteps: vault.howToSteps ?? [],
        tags: vault.tags ?? [],
        tokens: asset ? [{ id: asset.address, ...asset, price: null }] : [],
        campaigns: [],
      };
    })();
    if (!vault.earnVault)
      this.details.set(id, { expires: Date.now() + TTL_MS, promise });
    return promise;
  }

  async getById(id: string): Promise<OpportunityDetail> {
    if (id.startsWith("configured:")) {
      const vault = (await this.entries()).find(
        (vault) => configuredId(vault) === id,
      );
      if (!vault) {
        const configured = this.vaults.find((row) => configuredId(row) === id);
        if (configured) this.chain(configured.chainId);
        throw new NotFoundError({ name: "opportunity" }, id);
      }
      this.chain(vault.chainId, !!vault.earnVault);
      if (
        vault.featured !== true &&
        !vault.earnVault &&
        !nativeCatalogProfile(vault.chainId, vault.address)
      )
        throw new NotFoundError({ name: "opportunity" }, id);
      const detail = await this.configuredDetail(vault);
      if (
        vault.earnVault &&
        !(await this.entries()).some(
          (row) => row.earnVault && configuredId(row) === id,
        )
      )
        throw new NotFoundError({ name: "opportunity" }, id);
      if (vault.featured !== true && !detail.asset)
        throw new NotFoundError({ name: "opportunity" }, id);
      return detail;
    }
    throw new NotFoundError({ name: "opportunity" }, id);
  }

  /** Configured vaults have no TVL history source yet; cards draw a flat line. */
  async tvlRecords(query: TvlRecordsQuery) {
    await this.getById(query.id); // Same enabled-chain / configured-contract boundary as detail.
    return [];
  }
}

/** Options come from listed rows, so unsupported protocols never appear as filters. */
export function protocolFacets(rows: Opportunity[]): ProtocolFacet[] {
  const facets = new Map<string, ProtocolFacet>();
  for (const { protocol } of rows) {
    const facet = facets.get(protocol.id);
    if (facet) facet.count += 1;
    else facets.set(protocol.id, { ...protocol, count: 1 });
  }
  return [...facets.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name),
  );
}
