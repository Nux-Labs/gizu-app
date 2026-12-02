import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import { getAddress, type PublicClient } from "viem";
import {
  distributionSchema,
  payoutSuballocationSchema,
} from "../../adapters/earn/distribution.ts";
import {
  vaultRefSchema,
  type VaultDescriptorV1,
  type VaultRefV1,
} from "../../domain/earn-vaults.ts";
import { payoutGroupProofSchema } from "../../adapters/earn/earn-payout-group.ts";
import type { ConfidentialPrivateFundingGateway } from "../../adapters/earn/confidential-cashout.ts";
import type { PrivatePayoutGateway } from "../../adapters/earn/private-payout.ts";
import type { OperationCoordinator } from "../../adapters/earn/operation-coordinator.ts";
import {
  qualifiedGasAsset,
  type GasAsset,
} from "../../adapters/earn/vault-gas-asset.ts";
import {
  deliveryTransaction,
  proveSublegDelivery,
} from "../../adapters/earn/vault-subleg-delivery.ts";

const id = z.string().regex(/^[-a-zA-Z0-9_]{1,128}$/);
const input = z.strictObject({
  earnContractVersion: z.literal(3),
  vault: vaultRefSchema,
  sealedRegistryJson: z.string().min(1).max(1048576).optional(),
  journeyId: id,
  cycleIndex: z.number().int().min(1).max(1000000),
  distribution: distributionSchema,
  member: z.strictObject({
    operationId: id,
    leg: z.string().regex(/^invest:[0-4]$/),
    kind: z.enum(["private", "funded"]),
    recipient: z.string().regex(/^0x[0-9a-f]{40}$/i),
    suballocation: payoutSuballocationSchema,
  }),
  child: payoutGroupProofSchema.shape.children.element.unwrap(),
});
export interface SublegDeps {
  privateGateway: Pick<
    ConfidentialPrivateFundingGateway,
    "restoreVaultMember" | "earnGroupRouteStatus"
  >;
  fundedGateway: Pick<
    PrivatePayoutGateway,
    "restoreEarnGroupMember" | "earnGroupRouteStatus"
  >;
  resolve(ref: VaultRefV1, sealed?: string): Promise<VaultDescriptorV1>;
  client(chain: number): PublicClient;
  gasAssets: readonly GasAsset[];
  coordination: Pick<OperationCoordinator, "bindMany">;
}
export async function settleVaultSubleg(
  body: z.infer<typeof input>,
  deps: SublegDeps,
) {
  const { vault, member, child } = body,
    d = await deps.resolve(vault, body.sealedRegistryJson),
    chain = d.chainId;
  const q =
    member.kind === "private"
      ? await deps.privateGateway.restoreVaultMember(
          chain,
          vault,
          member,
          child,
          { ...body, registeredAssetId: d.asset.assetId },
        )
      : await deps.fundedGateway.restoreEarnGroupMember(
          member,
          child,
          body.distribution,
          body.cycleIndex,
          {
            vault,
            chainId: chain,
            journeyId: body.journeyId,
            registeredAssetId: d.asset.assetId,
          },
        );
  const gas =
    member.suballocation.purpose === "gas-reserve"
      ? qualifiedGasAsset(deps.gasAssets, chain)
      : undefined;
  const target = gas ?? d.asset;
  if (
    (q.destinationAssetId ?? q.destinationAsset) !== target.assetId ||
    getAddress(q.destinationToken) !== getAddress(target.address) ||
    getAddress(q.destinationRecipient) !== getAddress(member.recipient) ||
    q.destinationChainId !== chain
  )
    throw Error("Changed subleg destination");
  const route = await (
    member.kind === "private" ? deps.privateGateway : deps.fundedGateway
  ).earnGroupRouteStatus(q.depositId);
  const tx = deliveryTransaction(route);
  const base = {
    earnContractVersion: 3,
    vault,
    suballocation: member.suballocation,
    chainId: chain,
    recipient: member.recipient,
    assetId: target.assetId,
    minimumDestinationAtoms: q.minimumDestinationAtoms,
  };
  if (!tx) return { ...base, status: "pending" as const };
  const receipt = await proveSublegDelivery(
    deps.client(chain),
    {
      ...q,
      maximumDestinationAtoms:
        q.maximumDestinationAtoms ?? q.quoteResponse?.quote?.amountOut,
    },
    tx,
    gas,
    Date.now(),
  );
  const binding = {
    vault,
    journeyId: body.journeyId,
    cycleIndex: body.cycleIndex,
    member,
    depositId: q.depositId,
    payload: q.intent.payload,
  };
  const receiptClaims =
    receipt.kind === "direct-native"
      ? [
          {
            scope: "earn-native-payout-receipt",
            identity: { chainId: chain, transactionHash: tx, traceAddress: [] },
            binding,
          },
        ]
      : [
          ...new Set([
            getAddress(target.address),
            target.address.toLowerCase(),
            q.destinationToken,
          ]),
        ].flatMap((token) =>
          [
            "confidential-cashout-receipt",
            "confidential-cashout-receipt-group",
          ].map((scope) => ({
            scope,
            identity: {
              chainId: chain,
              token,
              transactionHash: tx,
              logIndex: receipt.logIndex,
            },
            binding,
          })),
        );
  await deps.coordination.bindMany(
    [
      ...receiptClaims,
      {
        scope: "earn-payout-group-deposit",
        identity: { depositId: q.depositId },
        binding,
      },
      {
        scope: "earn-payout-group-nonce",
        identity: {
          source: q.confidentialAccount.toLowerCase(),
          nonce: q.nonce,
        },
        binding,
      },
      { scope: "earn-v3-subleg-delivery", identity: binding, binding: receipt },
    ],
    253402300799000,
  );
  return {
    ...base,
    status: "confirmed" as const,
    receivedAtoms: receipt.receivedAtoms,
    provider: {
      depositId: q.depositId,
      status: "SUCCESS",
      destinationTransactionHash: tx,
    },
    receipt,
  };
}
export function registerVaultSublegSettlement(
  app: FastifyInstance,
  deps: SublegDeps,
) {
  app
    .withTypeProvider<ZodTypeProvider>()
    .post(
      "/v1/earn/v3/payout-subleg-settlement",
      { logLevel: "silent", bodyLimit: 1280000, schema: { body: input } },
      async (req, reply) => {
        reply.header("Cache-Control", "no-store");
        try {
          return reply.send(await settleVaultSubleg(req.body, deps));
        } catch {
          return reply
            .code(409)
            .send({ code: "EARN_SUBLEG_SETTLEMENT_UNAVAILABLE" });
        }
      },
    );
}
