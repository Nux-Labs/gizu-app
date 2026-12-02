import { createHmac } from "node:crypto";
import type { VaultReturnArchive } from "../postgres/pg-vault-return-archive.ts";
import { isDeepStrictEqual } from "node:util";
import { privateUsdcAssetId } from "../aurora/assets.ts";
import { EarnRecoveryEnvelope } from "./recovery-envelope.ts";
import type {
  EarnVaultRegistry,
  VaultRefV1,
} from "../../domain/earn-vaults.ts";
import type { VaultSettlementRequest } from "../../http/routes/earn-vaults.routes.ts";
import type { MinimumReturnVerifier } from "../aurora/minimum-return.ts";
import type { SettlementExpectation } from "../aurora/settlement.ts";
import { InfrastructureError } from "../../domain/errors/infrastructure-error.ts";

type ReturnBinding = {
  vault: VaultRefV1;
  sealedRegistryJson?: string;
  manifestDigest?: string;
  candidateKey?: string;
  exitTransactionHash: string;
  exitUserOperationHash?: string;
  expected: Omit<SettlementExpectation, "transactionHash"> & {
    transactionHash?: string;
  };
};
/** Only a server-side receipt verifier may issue this envelope, after binding
 * the transfer to the operation's canonical vault exit. Never accept a client
 * supplied settlement expectation at issuance. */
export class EarnVaultSettlement {
  private readonly envelope: EarnRecoveryEnvelope;
  constructor(
    private readonly key: string | undefined,
    private readonly signer: string | undefined,
    private readonly registry: EarnVaultRegistry,
    private readonly minimum: Pick<MinimumReturnVerifier, "minimumReturn">,
    private readonly archive?: Pick<
      VaultReturnArchive,
      "manifest" | "claimWinner"
    >,
  ) {
    this.envelope = new EarnRecoveryEnvelope(key);
  }
  sealVerifiedReturn(binding: ReturnBinding) {
    if (!/^0x[0-9a-f]{64}$/.test(binding.exitTransactionHash))
      throw new Error("Canonical exit hash required");
    return this.envelope.seal("vault-return-v3", binding);
  }
  async read(request: VaultSettlementRequest) {
    if (!this.signer || !this.envelope.configured)
      throw new InfrastructureError(
        503,
        "EARN_V3_SETTLEMENT_UNAVAILABLE",
        "Vault settlement unavailable.",
      );
    let binding: ReturnBinding;
    try {
      binding = this.envelope.open(
        "vault-return-v3",
        request.settlementEnvelope,
      ) as ReturnBinding;
      const manifest = binding.manifestDigest
        ? await this.archive?.manifest(binding.manifestDigest)
        : binding.sealedRegistryJson;
      if (!manifest) throw Error("Missing historical manifest");
      const { descriptor } = await this.registry.resolveSealedVault(
        manifest,
        this.signer,
        request.vault,
      );
      if (
        !/^0x[0-9a-f]{64}$/.test(binding.exitTransactionHash) ||
        binding.vault.vaultId !== request.vault.vaultId ||
        binding.vault.descriptorHash !== request.vault.descriptorHash ||
        binding.vault.registryRevision !== request.vault.registryRevision ||
        binding.expected.originAsset !== descriptor.asset.assetId ||
        binding.expected.operationId !== request.operationId ||
        binding.expected.revision !== request.revision ||
        binding.expected.sourceOwner.toLowerCase() !==
          request.owner.toLowerCase()
      )
        throw new Error("Binding mismatch");
    } catch {
      throw new InfrastructureError(
        409,
        "EARN_V3_SETTLEMENT_CONFLICT",
        "Vault return binding unavailable.",
      );
    }
    const expected = binding.expected;
    if (
      !!expected.sponsoredTransfer !== !!request.userOperationHash ||
      !!binding.exitUserOperationHash !== !!expected.sponsoredTransfer ||
      (expected.sponsoredTransfer && expected.transferNonce !== undefined)
    )
      throw new InfrastructureError(
        409,
        "EARN_V3_SETTLEMENT_CONFLICT",
        "Changed return transport",
      );
    if (
      (expected.transactionHash &&
        request.transactionHash &&
        expected.transactionHash !== request.transactionHash) ||
      (expected.baselineEnvelope &&
        request.baselineEnvelope &&
        expected.baselineEnvelope !== request.baselineEnvelope)
    ) {
      throw new InfrastructureError(
        409,
        "EARN_V3_SETTLEMENT_CONFLICT",
        "Return evidence changed.",
      );
    }
    const transactionHash = expected.transactionHash ?? request.transactionHash;
    if (!transactionHash)
      throw new InfrastructureError(
        400,
        "EARN_V3_TRANSFER_REQUIRED",
        "Return transaction hash required.",
      );
    const scope = {
      version: 3,
      vault: binding.vault,
      exitTransactionHash: binding.exitTransactionHash,
      ...(binding.exitUserOperationHash
        ? {
            exitUserOperationHash: binding.exitUserOperationHash,
            returnUserOperationHash: request.userOperationHash!,
          }
        : {}),
      operationId: expected.operationId,
      revision: expected.revision,
      sourceOwner: expected.sourceOwner.toLowerCase(),
      confidentialAccount: expected.confidentialAccount.toLowerCase(),
      depositAddress: expected.depositAddress.toLowerCase(),
      originAsset: expected.originAsset,
      privateAssetId: privateUsdcAssetId,
      amountAtoms: expected.amountAtoms,
      minimumCreditAtoms: expected.minimumCreditAtoms,
      returnTransactionHash: transactionHash.toLowerCase(),
    };
    if (scope.exitTransactionHash === scope.returnTransactionHash)
      throw new InfrastructureError(
        409,
        "EARN_V3_SETTLEMENT_CONFLICT",
        "The exit and return must have separate receipts.",
      );
    let archived:
      | { scope: unknown; observedAtMs: number; verifiedMinimumAtoms: string }
      | undefined;
    if (request.vaultMinimumReturnEnvelope) {
      try {
        archived = this.envelope.open(
          "vault-minimum-return-v3",
          request.vaultMinimumReturnEnvelope,
        ) as NonNullable<typeof archived>;
        if (
          !isDeepStrictEqual(archived.scope, scope) ||
          archived.verifiedMinimumAtoms !== scope.minimumCreditAtoms
        )
          throw new Error("Changed return scope");
      } catch {
        throw new InfrastructureError(
          409,
          "EARN_V3_SETTLEMENT_CONFLICT",
          "Saved minimum receipt changed.",
        );
      }
    }
    const evidence = await this.minimum.minimumReturn(
      request.signedData,
      {
        ...expected,
        transactionHash,
        ...(request.userOperationHash
          ? { userOperationHash: request.userOperationHash }
          : {}),
        ...(request.baselineEnvelope
          ? { baselineEnvelope: request.baselineEnvelope }
          : {}),
      },
      scope,
      binding.candidateKey
        ? async () => {
            if (!this.archive) throw Error("Missing durable candidate store");
            const digest = createHmac("sha256", Buffer.from(this.key!, "hex"))
              .update(
                "vault-return-winner\0" +
                  scope.returnTransactionHash +
                  "\0" +
                  (scope.returnUserOperationHash ?? ""),
              )
              .digest("hex");
            await this.archive.claimWinner(
              binding.candidateKey!,
              request.revision,
              digest,
            );
          }
        : undefined,
    );
    let vaultMinimumReturnEnvelope: string | undefined;
    if (evidence.status === "minimumReceived") {
      if (
        !evidence.minimumReturnEnvelope ||
        evidence.verifiedMinimumAtoms !== scope.minimumCreditAtoms ||
        evidence.operationId !== scope.operationId ||
        evidence.revision !== scope.revision ||
        evidence.assetId !== privateUsdcAssetId ||
        evidence.confidentialAddress.toLowerCase() !==
          scope.confidentialAccount ||
        evidence.depositAddress.toLowerCase() !== scope.depositAddress ||
        evidence.transactionHash.toLowerCase() !==
          scope.returnTransactionHash ||
        !evidence.authenticated ||
        !evidence.operationScoped ||
        evidence.spendingAuthorized ||
        evidence.exactAmountKnown ||
        (archived && archived.observedAtMs !== evidence.observedAtMs)
      ) {
        throw new InfrastructureError(
          409,
          "EARN_V3_SETTLEMENT_CONFLICT",
          "Minimum evidence changed.",
        );
      }
      vaultMinimumReturnEnvelope =
        request.vaultMinimumReturnEnvelope ??
        this.envelope.seal("vault-minimum-return-v3", {
          scope,
          observedAtMs: evidence.observedAtMs,
          verifiedMinimumAtoms: evidence.verifiedMinimumAtoms,
        });
    } else if (archived) {
      throw new InfrastructureError(
        409,
        "EARN_V3_SETTLEMENT_CONFLICT",
        "Archived minimum was not verified.",
      );
    }
    return {
      earnContractVersion: 3,
      vault: request.vault,
      operationId: request.operationId,
      revision: request.revision,
      evidence: {
        ...evidence,
        vault: binding.vault,
        exitTransactionHash: binding.exitTransactionHash,
        scope,
        vaultMinimumReturnEnvelope,
      },
    };
  }
}
