import type { ConfiguredAsset } from "./vault-provider-assets.ts";
import { qualifiedGasAsset, type GasAsset } from "./vault-gas-asset.ts";
import { verifySponsoredVaultOrigin } from "./sponsored-vault-origin.ts";
import {
  baseSponsorPinsSchema,
  sponsoredExpectation,
  type BaseSponsorPins,
  type SponsoredReturnBinding,
} from "./vault-sponsored-transport.ts";
import type { RobinhoodPrepared } from "./robinhood-paymaster.ts";
import type { ExactCall } from "./vault.ts";
import { selectedVaultAllocation, payoutChildSuffix } from "./distribution.ts";
import { validatePrivatePayoutIntent } from "./private-payout.ts";
import type { ConfidentialPrivateFundingGateway } from "./confidential-cashout.ts";
import {
  descriptorProviderAsset,
  providerAsset,
} from "./vault-provider-assets.ts";
import { createHmac } from "node:crypto";
import type {
  VaultReturnArchive,
  ReturnCandidate,
} from "../postgres/pg-vault-return-archive.ts";
import {
  erc20Abi,
  encodeFunctionData,
  verifyMessage,
  parseAbi,
  parseEventLogs,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import type {
  ProviderPlanRequest,
  QualifiedProviderPlanner,
} from "../../http/routes/earn-vaults.routes.ts";
import {
  canonicalJson,
  type VaultDescriptorV1,
  type VaultRefV1,
} from "../../domain/earn-vaults.ts";
import { privateUsdcAssetId } from "../aurora/assets.ts";
import { mulDiv, nativeGasCost } from "../evm/gas-policy.ts";
import type { PrivatePayoutGateway } from "./private-payout.ts";
import type { FusionNativeGateway } from "./fusion-native.ts";
import type { NativeEarnGateway } from "./native-gateway.ts";
import { EarnRecoveryEnvelope } from "./recovery-envelope.ts";
import type { EarnVaultSettlement } from "./vault-settlement.ts";
import type { VaultActionV3 } from "./vault-adapter.ts";

const withdrawAbi = parseAbi([
  "event Withdraw(address indexed sender,address indexed receiver,address indexed owner,uint256 assets,uint256 shares)",
]);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
type ExitBounds = Pick<
  VaultActionV3,
  "action" | "sharesAtoms" | "minAssetsAtoms" | "assetsAtoms" | "maxSharesAtoms"
>;
export function verifyExitEvents(
  plan: ExitBounds,
  owner: string,
  burns: readonly {
    owner: string;
    receiver: string;
    shares: bigint;
    assets: bigint;
  }[],
  transfers: readonly { from: string; to: string; value: bigint }[],
  descriptor: VaultDescriptorV1,
) {
  const event = burns[0],
    transfer = transfers[0];
  if (
    burns.length !== 1 ||
    transfers.length !== 1 ||
    !event ||
    !transfer ||
    !same(event.owner, owner) ||
    !same(event.receiver, owner) ||
    !same(transfer.to, owner) ||
    !same(transfer.from, descriptor.address) ||
    transfer.value !== event.assets ||
    event.assets <= 0n ||
    event.shares <= 0n
  ) {
    throw new Error("Ambiguous exit receipt");
  }
  if (
    plan.action === "redeem"
      ? event.shares !== BigInt(plan.sharesAtoms!) ||
        event.assets < BigInt(plan.minAssetsAtoms!)
      : plan.action !== "withdraw" ||
        event.assets !== BigInt(plan.assetsAtoms!) ||
        event.shares > BigInt(plan.maxSharesAtoms!)
  )
    throw new Error("Exit bounds changed");
  return event.assets;
}
type Binding = {
  vault: VaultRefV1;
  operationId: string;
  revision: number;
  owner: Address;
};
type SavedExit = Binding &
  ExitBounds & {
    deadline: string;
    to: string;
    data: string;
    referenceBlock: string;
    manifestDigest?: string;
  };
type Providers = {
  gasAssets?: readonly GasAsset[];
  providerAssets?: readonly ConfiguredAsset[];
  privateFunding?: Pick<ConfidentialPrivateFundingGateway, "prepareVault">;
  payout: Pick<PrivatePayoutGateway, "prepare" | "prepareVault">;
  fusion: Pick<FusionNativeGateway, "quote">;
  gateway: Pick<NativeEarnGateway, "vaultReturnQuote">;
  baseSponsorPins?: BaseSponsorPins;
  baseVaultSponsor?(
    owner: Address,
    calls: ExactCall[],
    maximumFee: bigint,
  ): Promise<RobinhoodPrepared>;
  sponsorPreview?(
    owner: Address,
    calls: ExactCall[],
  ): Promise<RobinhoodPrepared>;
  client(chainId: number): PublicClient;
  settlement: Pick<EarnVaultSettlement, "sealVerifiedReturn">;
  registryJson(): string | undefined;
  archive?: VaultReturnArchive;
};
export function vaultReturnAuthorization(
  input: Extract<ProviderPlanRequest, { action: "private-return" }>,
) {
  return (
    "Gizu Earn vault return v3\n" +
    canonicalJson({
      vault: input.vault,
      operationId: input.operationId,
      revision: input.revision,
      owner: input.owner.toLowerCase(),
      confidentialAccount: input.confidentialAccount.toLowerCase(),
      exitTransactionHash: input.exitTransactionHash,
      ...(input.returnTransport
        ? {
            exitUserOperationHash: input.exitUserOperationHash,
            returnTransport: input.returnTransport,
          }
        : {}),
      assetsAtoms: input.assetsAtoms,
      minCreditUsdcAtoms: input.minCreditUsdcAtoms,
      maxProviderFeeBps: input.maxProviderFeeBps,
      maxGasCostAtoms: input.maxGasCostAtoms,
      deadline: input.deadline,
    })
  );
}
export class VaultProviderPlanner implements QualifiedProviderPlanner {
  private readonly recovery: EarnRecoveryEnvelope;
  constructor(
    private readonly key: string | undefined,
    private readonly providers: Providers,
    private readonly now: () => number = Date.now,
  ) {
    this.recovery = new EarnRecoveryEnvelope(key);
  }
  sealGasCalls(
    input: Pick<Binding, "vault" | "operationId" | "revision">,
    plan: VaultActionV3,
  ) {
    if (
      ![4663, 8453].includes(plan.descriptor.chainId) ||
      plan.descriptor.descriptorHash !== input.vault.descriptorHash ||
      plan.calls.some((c) => (c.value ?? 0n) !== 0n)
    )
      throw Error("Invalid sponsored vault calls");
    return this.recovery.seal("vault-gas-calls-v3", {
      vault: input.vault,
      operationId: input.operationId,
      revision: input.revision,
      owner: plan.owner,
      deadline: plan.deadline,
      vaultAction: plan.action,
      calls: plan.calls.map((c) => ({ to: c.to, data: c.data ?? "0x" })),
    });
  }
  private gasCallScope(
    input: Extract<ProviderPlanRequest, { vaultCallEnvelope: string }>,
  ) {
    const saved = this.recovery.open(
      "vault-gas-calls-v3",
      input.vaultCallEnvelope,
    ) as Binding & {
      deadline: string;
      calls: ExactCall[];
      vaultAction: "deposit" | "withdraw" | "redeem";
    };
    if (
      canonicalJson(saved.vault) !== canonicalJson(input.vault) ||
      saved.operationId !== input.operationId ||
      saved.revision !== input.revision ||
      !same(saved.owner, input.owner) ||
      BigInt(saved.deadline) <= BigInt(Math.floor(this.now() / 1000)) ||
      !["deposit", "withdraw", "redeem"].includes(saved.vaultAction)
    )
      throw Error("Changed sponsored vault calls");
    return saved;
  }
  sponsoredVaultAction(
    input: Extract<
      ProviderPlanRequest,
      { gasMode: "base-usdc-sponsored-vault" }
    >,
  ) {
    return this.gasCallScope(input).vaultAction;
  }
  async sealExit(
    input: Pick<Binding, "vault" | "operationId" | "revision"> & {
      sealedRegistryJson?: string;
    },
    plan: VaultActionV3,
  ) {
    const call = plan.calls.at(-1);
    if (!call || plan.action === "deposit" || (call.value ?? 0n) !== 0n)
      throw new Error("Missing bounded exit");
    const manifest = input.sealedRegistryJson ?? this.providers.registryJson();
    if (!manifest || !this.providers.archive)
      throw Error("Original vault registry archive required");
    const manifestDigest = await this.providers.archive.putManifest(
      manifest,
      input.vault,
    );
    return this.recovery.seal("vault-exit-v3", {
      manifestDigest,
      vault: input.vault,
      operationId: input.operationId,
      revision: input.revision,
      owner: plan.owner,
      action: plan.action,
      sharesAtoms: plan.sharesAtoms,
      assetsAtoms: plan.assetsAtoms,
      minAssetsAtoms: plan.minAssetsAtoms,
      maxSharesAtoms: plan.maxSharesAtoms,
      deadline: plan.deadline,
      to: call.to,
      data: call.data,
      referenceBlock: plan.snapshot.blockNumber,
    });
  }
  private async exit(
    input: Extract<ProviderPlanRequest, { action: "private-return" }>,
    descriptor: VaultDescriptorV1,
  ) {
    const saved = this.recovery.open(
      "vault-exit-v3",
      input.receiptEnvelope,
    ) as SavedExit;
    if (
      saved.vault.vaultId !== input.vault.vaultId ||
      saved.vault.descriptorHash !== input.vault.descriptorHash ||
      saved.vault.registryRevision !== input.vault.registryRevision ||
      saved.operationId !== input.operationId ||
      saved.revision > input.revision ||
      !same(saved.owner, input.owner)
    )
      throw new Error("Changed exit identity");
    const client = this.providers.client(descriptor.chainId),
      hash = input.exitTransactionHash as Hex;
    if (input.returnTransport) {
      if (
        descriptor.chainId !== 8453 ||
        !input.exitSponsorEnvelope ||
        !input.exitUserOperationHash
      )
        throw Error("Unsupported sponsored exit");
      const approved = this.recovery.open(
        "vault-provider-v3",
        input.exitSponsorEnvelope,
      ) as Binding & {
        action: string;
        proposal: {
          kind: string;
          vaultAction: string;
          chainId: number;
          owner: string;
          gasToken: string;
          maxFeeUsdcAtoms: string;
          pins: BaseSponsorPins;
          guardedCalls: ExactCall[];
          operation: { sender: string; callData: Hex; nonce: Hex };
        };
      };
      const p = approved.proposal,
        last = p.guardedCalls?.at(-1);
      if (
        approved.action !== "gas-bootstrap" ||
        canonicalJson(approved.vault) !== canonicalJson(saved.vault) ||
        !same(approved.owner, saved.owner) ||
        approved.operationId !== saved.operationId ||
        approved.revision !== saved.revision ||
        p.kind !== "base-usdc-sponsored-vault" ||
        p.vaultAction !== saved.action ||
        p.chainId !== 8453 ||
        !same(p.owner, saved.owner) ||
        !same(p.operation.sender, saved.owner) ||
        !last ||
        !same(last.to, saved.to) ||
        last.data !== saved.data
      )
        throw Error("Changed sealed sponsored exit");
      const pins = baseSponsorPinsSchema.parse(p.pins);
      if (!same(p.gasToken, pins.gasToken))
        throw Error("Changed sponsored exit gas token");
      const binding: SponsoredReturnBinding = {
        ...pins,
        kind: "entrypoint-v0.8",
        chainId: 8453,
        originalEntryPointNonce: BigInt(p.operation.nonce).toString(),
        callData: p.operation.callData,
        maximumFeeTokenAtoms: p.maxFeeUsdcAtoms,
      };
      const verified = await verifySponsoredVaultOrigin(
        (method, params) => client.request({ method, params } as never),
        sponsoredExpectation(
          binding,
          input.owner,
          input.exitTransactionHash,
          input.exitUserOperationHash,
        ),
      );
      if (verified.blockNumber < BigInt(saved.referenceBlock))
        throw Error("Sponsored exit before approval");
      const typedLogs = verified.logs.map((l) => ({
        ...l,
        address: l.address as Address,
        data: l.data as Hex,
        topics: l.topics as [Hex, ...Hex[]],
      }));
      const burns = parseEventLogs({
        abi: withdrawAbi,
        eventName: "Withdraw",
        logs: typedLogs.filter((l) => same(l.address, descriptor.address)),
      }).map((l) => l.args);
      const receives = parseEventLogs({
        abi: erc20Abi,
        eventName: "Transfer",
        logs: typedLogs.filter((l) =>
          same(l.address, descriptor.asset.address),
        ),
      })
        .map((l) => l.args)
        .filter(
          (transfer) =>
            same(transfer.from, descriptor.address) ||
            same(transfer.to, input.owner),
        );
      const assets = verifyExitEvents(
        saved,
        input.owner,
        burns,
        receives,
        descriptor,
      );
      if (assets !== BigInt(input.assetsAtoms))
        throw Error("Changed sponsored exit proceeds");
      return { assets, manifestDigest: saved.manifestDigest };
    }
    const [chain, tx, receipt, finalized] = await Promise.all([
      client.getChainId(),
      client.getTransaction({ hash }),
      client.getTransactionReceipt({ hash }),
      client.getBlock({ blockTag: "finalized" }),
    ]);
    const canonical = await client.getBlock({
      blockNumber: receipt.blockNumber,
    });
    if (
      chain !== descriptor.chainId ||
      receipt.status !== "success" ||
      receipt.blockNumber < BigInt(saved.referenceBlock) ||
      canonical.hash !== receipt.blockHash ||
      finalized.number < receipt.blockNumber ||
      receipt.transactionHash !== hash ||
      tx.hash !== hash ||
      !canonical.transactions.includes(hash) ||
      receipt.logs.length > 512 ||
      tx.blockHash !== receipt.blockHash ||
      !same(tx.from, input.owner) ||
      !tx.to ||
      !same(tx.to, saved.to) ||
      tx.input !== saved.data ||
      tx.value !== 0n
    )
      throw new Error("Noncanonical vault exit");
    const burns = parseEventLogs({
      abi: withdrawAbi,
      eventName: "Withdraw",
      logs: receipt.logs.filter((l) => same(l.address, descriptor.address)),
    }).map((l) => l.args);
    const transfers = parseEventLogs({
      abi: erc20Abi,
      eventName: "Transfer",
      logs: receipt.logs.filter((l) =>
        same(l.address, descriptor.asset.address),
      ),
    }).map((l) => l.args);
    const assets = verifyExitEvents(
      saved,
      input.owner,
      burns,
      transfers,
      descriptor,
    );
    if (assets !== BigInt(input.assetsAtoms))
      throw new Error("Return exceeds selected proceeds");
    return { assets, manifestDigest: saved.manifestDigest };
  }
  private digest(label: string, data: unknown) {
    return createHmac("sha256", Buffer.from(this.key!, "hex"))
      .update(label + "\0" + canonicalJson(data))
      .digest("hex");
  }
  private restore(key: string, row: ReturnCandidate) {
    const saved = this.recovery.open("vault-provider-v3", row.envelope) as {
      exitKey: string;
      terms: string;
      scope: string;
      revision: number;
      deadline: string;
      proposal: {
        transfer: {
          nonce?: number;
          originalEntryPointNonce?: string;
          kind?: string;
        };
      };
    };
    if (
      saved.exitKey !== key ||
      saved.terms !== row.terms ||
      saved.scope !== row.scope ||
      saved.revision !== row.revision
    )
      throw Error("Corrupt return archive");
    return {
      deadline: saved.deadline,
      proposal: saved.proposal,
      recoveryEnvelope: row.envelope,
      recoveryOnly: Number(saved.deadline) <= Math.floor(this.now() / 1000),
    };
  }
  async plan(input: ProviderPlanRequest, descriptor: VaultDescriptorV1) {
    const chain =
        input.action === "gas-bootstrap" &&
        "gasMode" in input &&
        input.gasMode === "existing-native-balance"
          ? descriptor.chainId
          : descriptorProviderAsset(descriptor, this.providers.providerAssets)
              .chainId,
      seconds = Math.floor(this.now() / 1000);
    if (
      !this.recovery.configured ||
      (input.action !== "private-return" &&
        BigInt(input.deadline) <= BigInt(seconds)) ||
      BigInt(input.deadline) > BigInt(seconds + 3600)
    )
      throw new Error("Inactive provider operation");
    let proposal: object, expires: number;
    let candidate:
      | { key: string; scope: string; terms: string; previous: number }
      | undefined;
    if (input.action === "private-payout") {
      const funding = input.funding;
      const gas =
        input.suballocation?.purpose === "gas-reserve"
          ? qualifiedGasAsset(this.providers.gasAssets, descriptor.chainId)
          : undefined;
      const target = gas ?? descriptor.asset;
      if ("kind" in funding) {
        if (
          !this.providers.privateFunding ||
          input.operationId !==
            funding.sourceOperationId +
              "_" +
              funding.leg.slice(7) +
              payoutChildSuffix(input.suballocation) ||
          input.revision !== 1
        )
          throw Error("Invalid private source child");
        const amount = selectedVaultAllocation(
          input.suballocation,
          funding.distribution,
          funding.leg,
          BigInt(funding.splitOffsetAtoms),
          BigInt(input.grossUsdcAtoms),
        );
        const prepared = await this.providers.privateFunding.prepareVault(
          chain,
          input.vault,
          {
            operationId: input.operationId,
            recipient: input.owner,
            amountAtoms: amount.toString(),
            registeredAssetId: descriptor.asset.assetId,
            signedData: funding.signedData,
            allocation: {
              journeyId: funding.journeyId,
              cycleIndex: funding.cycleIndex,
              distribution: funding.distribution,
              leg: funding.leg,
              ...(input.suballocation
                ? { suballocation: input.suballocation }
                : {}),
            },
          },
        );
        const { deadlineMs } = validatePrivatePayoutIntent(
          prepared.intent.payload,
          {
            signer: prepared.confidentialAccount,
            depositId: prepared.depositId,
            amountAtoms: amount.toString(),
          },
        );
        if (
          prepared.assetId !== privateUsdcAssetId ||
          !same(prepared.destinationRecipient, input.owner) ||
          !same(prepared.destinationToken, target.address) ||
          prepared.destinationAssetId !== target.assetId ||
          prepared.destinationChainId !== chain ||
          prepared.amountAtoms !== amount.toString() ||
          BigInt(prepared.minimumDestinationAtoms) <
            BigInt(input.minAssetsAtoms) ||
          !prepared.feePolicy ||
          prepared.providerFeeBps > input.maxProviderFeeBps ||
          deadlineMs > Number(input.deadline) * 1000
        )
          throw Error("Changed private balance payout");
        proposal = prepared;
        expires = Math.floor(prepared.expiresAtMs / 1000);
      } else {
        if (
          "suballocation" in funding &&
          funding.suballocation &&
          canonicalJson(funding.suballocation) !==
            canonicalJson(input.suballocation ?? null)
        )
          throw Error("Changed funded suballocation");
        if (
          funding.operationId !== input.operationId ||
          funding.revision !== input.revision ||
          funding.profileChainId !== chain ||
          !same(funding.recipient, input.owner) ||
          funding.leg === "hold"
        )
          throw new Error("Changed investment distribution");
        if (
          "earnContractVersion" in funding &&
          canonicalJson(funding.vault) !== canonicalJson(input.vault)
        )
          throw Error("Changed funding vault reference");
        if (input.suballocation && !("earnContractVersion" in funding))
          throw Error("V3 suballocation funding required");
        const prepared =
          "earnContractVersion" in funding
            ? await this.providers.payout.prepareVault({
                ...funding,
                registeredAssetId:
                  descriptor.asset.assetId === providerAsset(chain).assetId
                    ? undefined
                    : descriptor.asset.assetId,
                ...(input.suballocation
                  ? { suballocation: input.suballocation }
                  : {}),
              })
            : await this.providers.payout.prepare(funding);
        const q = prepared.quote;
        if (input.suballocation) {
          if (
            !("earnContractVersion" in funding) ||
            prepared.sourceCredit.creditedAtoms !== input.grossUsdcAtoms ||
            q.amountAtoms !==
              selectedVaultAllocation(
                input.suballocation,
                funding.distribution,
                funding.leg,
                BigInt(funding.splitOffsetAtoms ?? "0"),
                BigInt(prepared.sourceCredit.creditedAtoms),
              ).toString()
          )
            throw Error("Changed funded source tranche");
        }
        if (
          q.operationId !== input.operationId ||
          q.revision !== input.revision ||
          q.destinationChainId !== chain ||
          !q.privateTokenId.endsWith(":" + privateUsdcAssetId) ||
          !same(q.destinationRecipient, input.owner) ||
          !same(q.destinationToken, target.address) ||
          q.destinationAsset !== target.assetId ||
          BigInt(q.amountAtoms) > BigInt(input.grossUsdcAtoms) ||
          BigInt(q.minimumDestinationAtoms) < BigInt(input.minAssetsAtoms) ||
          q.feeBps > input.maxProviderFeeBps ||
          q.deadlineMs > Number(input.deadline) * 1000
        )
          throw new Error("Payout exceeds approved bounds");
        proposal = prepared;
        expires = Math.floor(q.expiresAtMs / 1000);
      }
    } else if (
      input.action === "gas-bootstrap" &&
      "gasMode" in input &&
      (input.gasMode === "usdg-sponsorship-preview" ||
        input.gasMode === "base-usdc-sponsored-vault")
    ) {
      const base = input.gasMode === "base-usdc-sponsored-vault";
      if (
        base
          ? chain !== 8453 ||
            !this.providers.baseSponsorPins ||
            !this.providers.baseVaultSponsor
          : chain !== 4663 || !this.providers.sponsorPreview
      )
        throw Error("Investment USDG sponsorship unavailable");
      const saved = this.gasCallScope(input);
      const maximum = BigInt(
        base ? input.maxFeeUsdcAtoms : input.maxFeeUsdgAtoms,
      );
      const prepared = base
        ? await this.providers.baseVaultSponsor!(
            input.owner,
            saved.calls,
            maximum,
          )
        : await this.providers.sponsorPreview!(input.owner, saved.calls);
      if (prepared.feeCap <= 0n || prepared.feeCap > maximum)
        throw Error("Investment gas token fee cap exceeded");
      if (
        base &&
        (!prepared.operation.sender ||
          !same(prepared.operation.sender, input.owner) ||
          !prepared.operation.callData ||
          prepared.operation.nonce === undefined ||
          BigInt(prepared.operation.nonce) >= 1n << 64n ||
          !same(
            prepared.delegation,
            this.providers.baseSponsorPins!.implementation,
          ))
      )
        throw Error("Changed Base investment sponsorship");
      proposal = base
        ? {
            kind: "base-usdc-sponsored-vault",
            pins: baseSponsorPinsSchema.parse(this.providers.baseSponsorPins),
            chainId: chain,
            owner: input.owner,
            guardedCalls: saved.calls,
            vaultAction: saved.vaultAction,
            gasToken: providerAsset(8453).token,
            maxFeeUsdcAtoms: maximum.toString(),
            estimatedFeeUsdcAtoms: prepared.feeCap.toString(),
            operation: prepared.operation,
            delegation: prepared.delegation,
            authorizationRequired: prepared.authorizationRequired,
            authorizationNonce: prepared.authorizationNonce,
            paymasterDataStatus: "stub",
          }
        : {
            kind: "usdg-sponsorship-preview",
            readOnly: true,
            executionAvailable: false,
            chainId: chain,
            owner: input.owner,
            feeCapUsdgAtoms: prepared.feeCap.toString(),
            maxFeePerGasWei: prepared.fees.maxFeePerGas.toString(),
            priorityFeePerGasWei: prepared.fees.maxPriorityFeePerGas.toString(),
            paymasterDataStatus: "stub",
          };
      expires = Math.min(
        seconds + 45,
        Number(saved.deadline),
        Number(input.deadline),
        Math.floor((prepared.expiresAtMs ?? Infinity) / 1000),
      );
    } else if (input.action === "gas-bootstrap" && "gasMode" in input) {
      const client = this.providers.client(chain);
      if ((await client.getChainId()) !== chain)
        throw Error("Gas reserve chain mismatch");
      const block = await client.getBlock({ blockTag: "latest" });
      if (
        block.number === null ||
        !block.hash ||
        block.timestamp > BigInt(seconds + 5) ||
        block.timestamp < BigInt(seconds - 60)
      )
        throw Error("Stale gas observation");
      const available = await client.getBalance({
        address: input.owner,
        blockNumber: block.number,
      });
      if (
        available < BigInt(input.minimumNativeAtoms) ||
        (await client.getBlock({ blockNumber: block.number })).hash !==
          block.hash
      )
        throw Error("Native gas reserve unavailable");
      expires = Math.min(
        seconds + 45,
        Number(input.deadline),
        Number(block.timestamp) + 60,
      );
      proposal = {
        kind: "existing-native-balance",
        chainId: chain,
        owner: input.owner,
        nativeAtoms: available.toString(),
        minimumNativeAtoms: input.minimumNativeAtoms,
        referenceBlock: block.number.toString(),
        referenceHash: block.hash,
        calls: [],
        spendingAuthorized: false,
      };
    } else if (input.action === "gas-bootstrap") {
      if (
        chain !== 1 ||
        BigInt(input.inputUsdcAtoms) > BigInt(input.maxUsdcAtoms)
      )
        throw new Error("Unsupported gas route or amount");
      const q = await this.providers.fusion.quote({
        operationId: input.operationId,
        revision: input.revision,
        owner: input.owner,
        confidentialAccount: input.confidentialAccount,
        inputAtoms: input.inputUsdcAtoms,
        minimumEthWei: input.minimumNativeAtoms,
        resolverGasPriceWei: input.resolverGasPriceWei,
        maximumResolverOverheadWei: input.maxGasFeeAtoms,
        originalDeadline: input.deadline,
        executionRequested: true,
        permitData: input.permitData,
      });
      if (
        !q.executable ||
        !q.recoveryEnvelope ||
        !same(q.owner, input.owner) ||
        q.inputAtoms !== input.inputUsdcAtoms ||
        BigInt(q.minimumEthWei) < BigInt(input.minimumNativeAtoms) ||
        BigInt(q.deadline) > BigInt(input.deadline) ||
        BigInt(q.resolverGasCostWei) + BigInt(q.resolverProfitWei) >
          BigInt(input.maxGasFeeAtoms)
      )
        throw new Error("Changed gas quote");
      proposal = q;
      expires = q.expiresAt;
    } else {
      if (
        !(await verifyMessage({
          address: input.owner,
          message: vaultReturnAuthorization(input),
          signature: input.ownerSignature as Hex,
        }))
      ) {
        throw new Error("Investment return authorization required");
      }
      const archive = this.providers.archive;
      if (!archive) throw Error("Durable return archive required");
      const key = this.digest("exit", [
        chain,
        input.exitTransactionHash,
        ...(input.exitUserOperationHash ? [input.exitUserOperationHash] : []),
      ]);
      const terms = this.digest("terms", vaultReturnAuthorization(input));
      const scope = this.digest("scope", [
        input.vault.vaultId,
        input.vault.descriptorHash,
        input.vault.registryRevision,
        input.owner.toLowerCase(),
        input.operationId,
        input.confidentialAccount.toLowerCase(),
        input.assetsAtoms,
        ...(input.returnTransport
          ? [input.returnTransport.kind, input.exitUserOperationHash]
          : []),
      ]);
      const existing = await archive.candidate(key, input.revision);
      if (existing) {
        if (existing.terms !== terms || existing.scope !== scope)
          throw Error("Changed saved approval");
        return this.restore(key, existing);
      }
      if (BigInt(input.deadline) <= BigInt(seconds))
        throw Error("Expired return approval");
      const head = await archive.candidate(key);
      let originalNonce: number | undefined;
      let originalEntryPointNonce: string | undefined;
      if (head) {
        if (head.scope !== scope || head.revision >= input.revision)
          throw Error("Changed exit scope or stale revision");
        const prior = this.restore(key, head);
        if (!prior.recoveryOnly)
          throw Error("Previous return quote remains active");
        if (input.returnTransport) {
          if (
            prior.proposal.transfer.kind !== "entrypoint-v0.8" ||
            prior.proposal.transfer.originalEntryPointNonce === undefined
          )
            throw Error("Changed return transport");
          originalEntryPointNonce =
            prior.proposal.transfer.originalEntryPointNonce;
        } else {
          originalNonce = prior.proposal.transfer.nonce;
          if (originalNonce === undefined)
            throw Error("Missing original transfer nonce");
        }
      }
      candidate = { key, terms, scope, previous: head?.revision ?? 0 };
      const exit = await this.exit(input, descriptor);
      const gross = exit.assets;
      const sponsored = input.returnTransport;
      const fee = sponsored ? BigInt(sponsored.maximumFeeTokenAtoms) : 0n;
      const sameFeeAsset =
        !!sponsored &&
        !!this.providers.baseSponsorPins &&
        same(descriptor.asset.address, this.providers.baseSponsorPins.gasToken);
      if (
        sponsored &&
        (chain !== 8453 ||
          !this.providers.baseSponsorPins ||
          !this.providers.baseVaultSponsor ||
          fee <= 0n ||
          (sameFeeAsset && fee >= gross))
      )
        throw Error("Unsupported sponsored return fee");
      const assets = sameFeeAsset ? gross - fee : gross;
      const manifest =
        input.sealedRegistryJson ?? this.providers.registryJson();
      if (!exit.manifestDigest && !manifest)
        throw new Error("Signed registry unavailable");
      const manifestDigest =
        exit.manifestDigest ??
        (await archive.putManifest(manifest!, input.vault));
      const q = await this.providers.gateway.vaultReturnQuote(
        descriptor,
        {
          operationId: input.operationId,
          revision: input.revision,
          sourceOwner: input.owner,
          confidentialAccount: input.confidentialAccount,
          amountAtoms: assets.toString(),
          settlementMode: "balance-delta-v1",
        },
        input.exitTransactionHash,
        input.exitUserOperationHash,
      );
      if (
        !q.recoveryEnvelope ||
        q.operationId !== input.operationId ||
        q.revision !== input.revision ||
        q.chainId !== chain ||
        !same(q.token, descriptor.asset.address) ||
        q.originAsset !== descriptor.asset.assetId ||
        !same(q.refundOwner, input.owner) ||
        !same(q.confidentialAccount, input.confidentialAccount) ||
        q.amountAtoms !== assets.toString() ||
        BigInt(q.minimumCreditAtoms) < BigInt(input.minCreditUsdcAtoms) ||
        q.providerFeeBps > input.maxProviderFeeBps ||
        q.expiresAt > Number(input.deadline)
      )
        throw new Error("Changed return quote");
      const client = this.providers.client(chain);
      const data = encodeFunctionData({
        abi: erc20Abi,
        functionName: "transfer",
        args: [q.recipient, assets],
      });
      const to = descriptor.asset.address as Address;
      if (sponsored) {
        const pins = baseSponsorPinsSchema.parse(
          this.providers.baseSponsorPins,
        );
        const [lane, balance, code, held, gasBalance] = await Promise.all([
          client.readContract({
            address: pins.entryPoint as Address,
            abi: parseAbi([
              "function getNonce(address,uint192) view returns(uint256)",
            ]),
            functionName: "getNonce",
            args: [input.owner, 0n],
          }),
          client.readContract({
            address: to,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [input.owner],
          }),
          client.getCode({ address: q.recipient }),
          client.readContract({
            address: to,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [q.recipient],
          }),
          sameFeeAsset
            ? Promise.resolve(fee)
            : client.readContract({
                address: pins.gasToken as Address,
                abi: erc20Abi,
                functionName: "balanceOf",
                args: [input.owner],
              }),
        ]);
        const nonce = originalEntryPointNonce ?? lane.toString();
        if (
          BigInt(nonce) !== lane ||
          lane >= 1n << 64n ||
          balance < gross ||
          gasBalance < fee ||
          held !== 0n ||
          (code && code !== "0x") ||
          same(q.recipient, input.owner) ||
          same(q.recipient, input.confidentialAccount)
        )
          throw Error(
            "Changed sponsored return nonce or balance; reconcile archived candidates",
          );
        const prepared = await this.providers.baseVaultSponsor!(
          input.owner,
          [{ to, data, value: 0n }],
          fee,
        );
        const op = prepared.operation;
        if (
          !op.callData ||
          !op.sender ||
          !same(op.sender, input.owner) ||
          op.nonce === undefined ||
          BigInt(op.nonce) !== lane ||
          prepared.feeCap <= 0n ||
          prepared.feeCap > fee ||
          !same(prepared.delegation, pins.implementation)
        )
          throw Error("Changed sponsored return operation");
        const binding: SponsoredReturnBinding = {
          ...pins,
          kind: "entrypoint-v0.8",
          chainId: 8453,
          originalEntryPointNonce: nonce,
          callData: op.callData,
          maximumFeeTokenAtoms: fee.toString(),
        };
        const settlementEnvelope = this.providers.settlement.sealVerifiedReturn(
          {
            vault: input.vault,
            exitTransactionHash: input.exitTransactionHash,
            exitUserOperationHash: input.exitUserOperationHash!,
            manifestDigest,
            candidateKey: key,
            expected: {
              operationId: input.operationId,
              revision: input.revision,
              vaultQuoteVersion: 3,
              sponsoredTransfer: binding,
              sourceOwner: input.owner,
              confidentialAccount: input.confidentialAccount,
              depositAddress: q.recipient,
              originAsset: q.originAsset,
              amountAtoms: q.amountAtoms,
              minimumCreditAtoms: q.minimumCreditAtoms,
              maximumCreditAtoms: q.maximumCreditAtoms,
              quoteEnvelope: q.recoveryEnvelope,
            },
          },
        );
        proposal = {
          quote: q,
          transfer: {
            kind: binding.kind,
            chainId: 8453,
            from: input.owner,
            to,
            data,
            value: "0",
            originalEntryPointNonce: nonce,
            maximumFeeUsdcAtoms: fee.toString(),
            receivedAssetsAtoms: gross.toString(),
            transferAtoms: assets.toString(),
            operation: op,
            delegation: prepared.delegation,
            authorizationRequired: prepared.authorizationRequired,
            authorizationNonce: prepared.authorizationNonce,
            paymasterDataStatus: "stub",
          },
          settlementEnvelope,
        };
        expires = Math.min(
          q.expiresAt,
          Math.floor((prepared.expiresAtMs ?? Infinity) / 1000),
        );
      } else {
        const [
          estimated,
          fees,
          balance,
          pendingNonce,
          minedNonce,
          tokenBalance,
          recipientCode,
          recipientTokens,
        ] = await Promise.all([
          client.estimateGas({ account: input.owner, to, data, value: 0n }),
          client.estimateFeesPerGas({ chain: null, type: "eip1559" }),
          client.getBalance({ address: input.owner }),
          client.getTransactionCount({
            address: input.owner,
            blockTag: "pending",
          }),
          client.getTransactionCount({
            address: input.owner,
            blockTag: "latest",
          }),
          client.readContract({
            address: to,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [input.owner],
          }),
          client.getCode({ address: q.recipient }),
          client.readContract({
            address: to,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [q.recipient],
          }),
        ]);
        const gasLimit = mulDiv(estimated, 110n, 100n, "ceil"),
          maxGasCost = nativeGasCost(gasLimit, fees.maxFeePerGas);
        if (
          (recipientCode !== undefined && recipientCode !== "0x") ||
          recipientTokens !== 0n ||
          same(q.recipient, input.owner) ||
          same(q.recipient, input.confidentialAccount) ||
          estimated < 21000n ||
          gasLimit > 3000000n ||
          fees.maxFeePerGas <= 0n ||
          fees.maxPriorityFeePerGas > fees.maxFeePerGas ||
          maxGasCost > BigInt(input.maxGasCostAtoms) ||
          balance < maxGasCost ||
          tokenBalance < assets
        )
          throw new Error("Return exceeds approved gas or asset balance");
        const nonce = originalNonce ?? pendingNonce;
        if (minedNonce > nonce)
          throw Error(
            "Return nonce already mined; reconcile archived candidates",
          );
        const transfer = {
          chainId: chain,
          from: input.owner,
          to,
          data,
          value: "0",
          nonce,
          gasLimit: gasLimit.toString(),
          maxFeePerGasWei: fees.maxFeePerGas.toString(),
          priorityFeePerGasWei: fees.maxPriorityFeePerGas.toString(),
          maximumGasCostWei: maxGasCost.toString(),
        };
        const settlementEnvelope = this.providers.settlement.sealVerifiedReturn(
          {
            vault: input.vault,
            exitTransactionHash: input.exitTransactionHash,
            manifestDigest,
            candidateKey: key,
            expected: {
              operationId: input.operationId,
              revision: input.revision,
              vaultQuoteVersion: 3,
              transferNonce: nonce,
              sourceOwner: input.owner,
              confidentialAccount: input.confidentialAccount,
              depositAddress: q.recipient,
              originAsset: q.originAsset,
              amountAtoms: q.amountAtoms,
              minimumCreditAtoms: q.minimumCreditAtoms,
              maximumCreditAtoms: q.maximumCreditAtoms,
              quoteEnvelope: q.recoveryEnvelope,
            },
          },
        );
        proposal = { quote: q, transfer, settlementEnvelope };
        expires = q.expiresAt;
      }
    }
    if (!Number.isSafeInteger(expires) || expires <= seconds)
      throw new Error("Expired proposal");
    const deadline = Math.min(expires, Number(input.deadline)).toString();
    const recoveryEnvelope = this.recovery.seal("vault-provider-v3", {
      ...(candidate
        ? {
            exitKey: candidate.key,
            terms: candidate.terms,
            scope: candidate.scope,
          }
        : {}),
      vault: input.vault,
      action: input.action,
      operationId: input.operationId,
      revision: input.revision,
      owner: input.owner,
      deadline,
      proposal,
    });
    if (candidate) {
      const saved = await this.providers.archive!.append(candidate.key, {
        revision: input.revision,
        previous: candidate.previous,
        scope: candidate.scope,
        terms: candidate.terms,
        envelope: recoveryEnvelope,
      });
      return this.restore(candidate.key, saved);
    }
    return { deadline, proposal, recoveryEnvelope };
  }
}
