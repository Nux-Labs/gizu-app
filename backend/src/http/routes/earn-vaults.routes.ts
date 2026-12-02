import { payoutSuballocationSchema } from "../../adapters/earn/distribution.ts";
import { nativeQuoteInput } from "../../adapters/earn/native-gateway.ts";
import { payoutGroupProofSchema } from "../../adapters/earn/earn-payout-group.ts";
import {
  distributionSchema,
  payoutLegSchema,
  validDistributionLeg,
} from "../../adapters/earn/distribution.ts";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import type { Address } from "viem";
import { z } from "zod";
import {
  vaultRefSchema,
  type EarnAction,
  type VaultDescriptorV1,
  type VaultRefV1,
} from "../../domain/earn-vaults.ts";
import {
  payoutPrepareInput,
  vaultPayoutPrepareInput,
} from "../../adapters/earn/private-payout.ts";
import type { VaultActionV3 } from "../../adapters/earn/vault-adapter.ts";
import type { VaultAdapter } from "../../adapters/earn/vault-adapter.ts";

const version = { earnContractVersion: z.literal(3), vault: vaultRefSchema };
const address = z
  .templateLiteral(["0x", z.string()])
  .refine((s) => /^0x[0-9a-fA-F]{40}$/.test(s) && !/^0x0{40}$/.test(s));
const sourceQuoteRequest = z.strictObject({
  ...version,
  walletGeneration: z.string().min(1).max(128),
  intentId: z.string().min(1).max(512),
  journeyId: z.string().regex(/^[-a-zA-Z0-9_]{1,128}$/),
  cycleIndex: z.number().int().min(1).max(1000000),
  sourceAccountIndex: z.literal(1),
  quote: nativeQuoteInput
    .omit({ profileChainId: true, returnAsset: true })
    .extend({
      sourceChainId: z.union([
        z.literal(143),
        z.literal(8453),
        z.literal(42161),
        z.literal(43114),
      ]),
      settlementMode: z.literal("balance-delta-v1"),
    }),
});
export type VaultSourceQuoteRequest = z.infer<typeof sourceQuoteRequest>;
const quantity = z
  .string()
  .regex(/^[1-9][0-9]{0,77}$/)
  .refine((s) => BigInt(s) < 1n << 256n);
const operation = {
  ...version,
  owner: address,
  operationId: z.string().regex(/^[-a-zA-Z0-9_]{1,128}$/),
  revision: z.number().int().positive().max(2147483647),
};
const common = { ...operation, deadline: quantity };
const historical = {
  sealedRegistryJson: z.string().min(1).max(1048576).optional(),
};
const privateBalanceFunding = z
  .strictObject({
    kind: z.literal("private-balance"),
    cycleIndex: z.number().int().min(0).max(715827881),
    journeyId: z.string().regex(/^[-a-zA-Z0-9_]{1,128}$/),
    sourceOperationId: z.string().regex(/^[-a-zA-Z0-9_]{1,110}$/),
    distribution: distributionSchema,
    leg: payoutLegSchema,
    splitOffsetAtoms: z.string().regex(/^(0|[1-9][0-9]{0,77})$/),
    signedData: z.strictObject({
      standard: z.literal("erc191"),
      payload: z.string().min(1).max(8000),
      signature: z.string().regex(/^secp256k1:[1-9A-HJ-NP-Za-km-z]{86,90}$/),
    }),
  })
  .refine(validDistributionLeg);
const spendPlan = z.discriminatedUnion("action", [
  z.strictObject({
    ...common,
    action: z.literal("deposit"),
    assetsAtoms: quantity,
    minSharesAtoms: quantity,
  }),
  z.strictObject({
    ...common,
    ...historical,
    action: z.literal("withdraw"),
    assetsAtoms: quantity,
    maxSharesAtoms: quantity,
  }),
  z.strictObject({
    ...common,
    ...historical,
    action: z.literal("redeem"),
    sharesAtoms: quantity,
    minAssetsAtoms: quantity,
  }),
  z.strictObject({
    ...common,
    action: z.literal("private-payout"),
    suballocation: payoutSuballocationSchema.optional(),
    grossUsdcAtoms: quantity,
    minAssetsAtoms: quantity,
    maxProviderFeeBps: z.number().int().min(0).max(100),
    funding: z.union([
      payoutPrepareInput,
      vaultPayoutPrepareInput,
      privateBalanceFunding,
    ]),
  }),
  z
    .strictObject({
      ...common,
      ...historical,
      action: z.literal("private-return"),
      assetsAtoms: quantity,
      minCreditUsdcAtoms: quantity,
      maxProviderFeeBps: z.number().int().min(0).max(100),
      maxGasCostAtoms: quantity,
      ownerSignature: z.string().regex(/^0x[0-9a-f]{130}$/i),
      receiptEnvelope: z.string().min(1).max(180000),
      exitTransactionHash: z
        .templateLiteral(["0x", z.string()])
        .refine((h) => /^0x[0-9a-f]{64}$/.test(h)),
      confidentialAccount: address,
      exitUserOperationHash: z
        .string()
        .regex(/^0x[0-9a-f]{64}$/)
        .optional(),
      exitSponsorEnvelope: z.string().min(1).max(180000).optional(),
      returnTransport: z
        .strictObject({
          kind: z.literal("entrypoint-v0.8"),
          maximumFeeTokenAtoms: quantity,
        })
        .optional(),
    })
    .refine(
      (v) =>
        [
          v.exitUserOperationHash,
          v.exitSponsorEnvelope,
          v.returnTransport,
        ].every((x) => x === undefined) ||
        [
          v.exitUserOperationHash,
          v.exitSponsorEnvelope,
          v.returnTransport,
        ].every((x) => x !== undefined),
      "Incomplete sponsored return",
    ),
  z.strictObject({
    ...common,
    action: z.literal("gas-bootstrap"),
    maxGasFeeAtoms: quantity,
    maxUsdcAtoms: quantity,
    inputUsdcAtoms: quantity,
    minimumNativeAtoms: quantity,
    resolverGasPriceWei: quantity,
    confidentialAccount: address,
    permitData: z
      .string()
      .regex(/^0x[0-9a-f]{448}$/i)
      .optional(),
  }),
]);
const plan = z.union([
  spendPlan,
  z.strictObject({
    ...common,
    action: z.literal("gas-bootstrap"),
    gasMode: z.literal("existing-native-balance"),
    minimumNativeAtoms: quantity,
  }),
  z.strictObject({
    ...common,
    action: z.literal("gas-bootstrap"),
    gasMode: z.literal("base-usdc-sponsored-vault"),
    ...historical,
    vaultCallEnvelope: z.string().min(1).max(180000),
    maxFeeUsdcAtoms: quantity,
  }),
  z.strictObject({
    ...common,
    action: z.literal("gas-bootstrap"),
    gasMode: z.literal("usdg-sponsorship-preview"),
    vaultCallEnvelope: z.string().min(1).max(180000),
    maxFeeUsdgAtoms: quantity,
  }),
]);
const settlement = z.strictObject({
  ...operation,
  transactionHash: z
    .string()
    .regex(/^0x[0-9a-f]{64}$/)
    .optional(),
  userOperationHash: z
    .string()
    .regex(/^0x[0-9a-f]{64}$/)
    .optional(),
  baselineEnvelope: z.string().min(1).max(16384).optional(),
  settlementEnvelope: z.string().min(1).max(180000),
  vaultMinimumReturnEnvelope: z.string().min(1).max(180000).optional(),
  signedData: z.strictObject({
    standard: z.literal("erc191"),
    payload: z.string().min(1).max(2048),
    signature: z.string().min(1).max(128),
  }),
});
const payoutSettlement = z.strictObject({
  ...version,
  ...historical,
  action: z.literal("payout-group"),
  proof: payoutGroupProofSchema,
});
export type VaultPayoutSettlement = z.infer<typeof payoutSettlement>;
export type VaultSettlementRequest = z.infer<typeof settlement>;
export type ProviderPlanRequest = Extract<
  z.infer<typeof plan>,
  { action: "gas-bootstrap" | "private-payout" | "private-return" }
>;
export interface QualifiedProviderPlanner {
  plan(
    input: ProviderPlanRequest,
    vault: VaultDescriptorV1,
  ): Promise<{
    recoveryEnvelope: string;
    deadline: string;
    proposal?: object;
    recoveryOnly?: boolean;
  }>;
}
interface Dependencies {
  resolve(
    vault: VaultRefV1,
    action: EarnAction | "read",
    sealedRegistryJson?: string,
    sponsoredAction?: "deposit" | "withdraw" | "redeem",
  ): Promise<VaultDescriptorV1>;
  sponsoredVaultAction?(
    request: Extract<
      ProviderPlanRequest,
      { gasMode: "base-usdc-sponsored-vault" }
    >,
  ): "deposit" | "withdraw" | "redeem";
  read(vault: VaultDescriptorV1): VaultAdapter;
  execution(
    vault: VaultDescriptorV1,
    action: EarnAction,
  ):
    | {
        router: Address;
        adapter: VaultAdapter;
        slippageBps: number;
        zeroReset: boolean;
        providerPlanner?: QualifiedProviderPlanner;
      }
    | undefined;
  sealGasCalls?(
    request: { vault: VaultRefV1; operationId: string; revision: number },
    action: VaultActionV3,
  ): string;
  sealExit?(
    request: { vault: VaultRefV1; operationId: string; revision: number },
    plan: VaultActionV3,
  ): Promise<string> | string;
  providerPlanner?: QualifiedProviderPlanner;
  sourceQuote?(
    request: VaultSourceQuoteRequest,
    descriptor: VaultDescriptorV1,
    preview: boolean,
    client: string,
  ): Promise<unknown>;
  payoutSettlement?(
    request: VaultPayoutSettlement,
    descriptor: VaultDescriptorV1,
  ): Promise<unknown>;
  settle?(request: VaultSettlementRequest): Promise<unknown>;
}
export function registerEarnVaultRoutes(
  app: FastifyInstance,
  deps: Dependencies,
) {
  const routes = app.withTypeProvider<ZodTypeProvider>();
  const options = { logLevel: "silent", bodyLimit: 1280000 } as const;
  for (const mode of ["quote", "preview"] as const)
    routes.post(
      `/v1/earn/v3/source-${mode}`,
      { ...options, schema: { body: sourceQuoteRequest } },
      async (req, reply) => {
        reply.header("Cache-Control", "no-store");
        try {
          const { quote, ...scope } = req.body;
          const descriptor = await deps.resolve(scope.vault, "private-payout");
          if (
            !deps.sourceQuote ||
            !deps.execution(descriptor, "private-payout") ||
            !deps.execution(descriptor, "deposit")
          )
            return reply.code(503).send({ code: "EARN_V3_ACTION_UNAVAILABLE" });
          if (
            scope.intentId !==
            `earn-v3:${scope.walletGeneration}:${scope.vault.vaultId}:${scope.cycleIndex}`
          )
            throw new Error("Changed cycle scope");
          return reply.send({
            ...scope,
            profileChainId: descriptor.chainId,
            quote: await deps.sourceQuote(
              req.body,
              descriptor,
              mode === "preview",
              req.ip,
            ),
          });
        } catch {
          return reply.code(409).send({ code: "EARN_V3_SOURCE_UNAVAILABLE" });
        }
      },
    );
  routes.post(
    "/v1/earn/v3/plan",
    { ...options, schema: { body: plan } },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const body = request.body;
      try {
        let sponsoredAction: "deposit" | "withdraw" | "redeem" | undefined;
        if (
          body.action === "gas-bootstrap" &&
          "gasMode" in body &&
          body.gasMode === "base-usdc-sponsored-vault"
        ) {
          if (!deps.sponsoredVaultAction)
            throw Error("Missing authenticated sponsor intent");
          sponsoredAction = deps.sponsoredVaultAction(body);
        }
        const descriptor = await deps.resolve(
          body.vault,
          body.action,
          "sealedRegistryJson" in body ? body.sealedRegistryJson : undefined,
          sponsoredAction,
        );
        const policy = deps.execution(descriptor, body.action);
        if (!policy)
          return reply.code(503).send({ code: "EARN_V3_ACTION_UNAVAILABLE" });
        if (
          body.action === "gas-bootstrap" ||
          body.action === "private-payout" ||
          body.action === "private-return"
        ) {
          const planner = policy.providerPlanner ?? deps.providerPlanner;
          if (!planner)
            return reply.code(503).send({ code: "EARN_V3_ACTION_UNAVAILABLE" });
          const proposal = await planner.plan(body, descriptor);
          if (
            !proposal.recoveryEnvelope ||
            !quantity.safeParse(proposal.deadline).success ||
            BigInt(proposal.deadline) > BigInt(body.deadline) ||
            (BigInt(proposal.deadline) <=
              BigInt(Math.floor(Date.now() / 1000)) &&
              !(body.action === "private-return" && proposal.recoveryOnly))
          ) {
            return reply.code(409).send({ code: "EARN_V3_PLAN_UNAVAILABLE" });
          }
          return reply.send({
            earnContractVersion: 3,
            action: body.action,
            operationId: body.operationId,
            revision: body.revision,
            owner: body.owner,
            vault: body.vault,
            descriptor,
            deadline: proposal.deadline,
            recoveryEnvelope: proposal.recoveryEnvelope,
            proposal: proposal.proposal,
            ...(proposal.recoveryOnly ? { recoveryOnly: true } : {}),
          });
        }
        const base = {
          ...policy,
          descriptor,
          owner: body.owner,
          deadline: body.deadline,
        };
        const action =
          body.action === "deposit"
            ? await policy.adapter.planDeposit({
                ...base,
                assetsAtoms: body.assetsAtoms,
                minSharesAtoms: body.minSharesAtoms,
              })
            : await policy.adapter.planWithdraw({
                ...base,
                ...(body.action === "withdraw"
                  ? { maxSharesAtoms: body.maxSharesAtoms }
                  : { minAssetsAtoms: body.minAssetsAtoms }),
                amount:
                  body.action === "withdraw"
                    ? { kind: "assets", atoms: body.assetsAtoms }
                    : { kind: "max", sharesAtoms: body.sharesAtoms },
              });
        if (
          (body.action === "deposit" &&
            BigInt(action.minSharesAtoms!) < BigInt(body.minSharesAtoms)) ||
          (body.action === "withdraw" &&
            BigInt(action.maxSharesAtoms!) > BigInt(body.maxSharesAtoms)) ||
          (body.action === "redeem" &&
            (action.sharesAtoms !== body.sharesAtoms ||
              BigInt(action.minAssetsAtoms!) < BigInt(body.minAssetsAtoms)))
        ) {
          return reply
            .code(409)
            .send({ code: "EARN_V3_APPROVED_BOUND_EXCEEDED" });
        }
        return reply.send({
          ...action,
          vault: body.vault,
          operationId: body.operationId,
          revision: body.revision,
          ...([4663, 8453].includes(descriptor.chainId) && deps.sealGasCalls
            ? { vaultCallEnvelope: deps.sealGasCalls(body, action) }
            : {}),
          ...(action.action !== "deposit" && deps.sealExit
            ? { receiptEnvelope: await deps.sealExit(body, action) }
            : {}),
          calls: action.calls.map((call) => ({
            ...call,
            value: (call.value ?? 0n).toString(),
          })),
        });
      } catch {
        return reply.code(409).send({ code: "EARN_V3_PLAN_UNAVAILABLE" });
      }
    },
  );
  routes.post(
    "/v1/earn/v3/withdrawal-balances",
    {
      ...options,
      schema: {
        body: z.strictObject({
          ...version,
          ...historical,
          block: z
            .strictObject({
              number: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
              hash: z.string().regex(/^0x[0-9a-f]{64}$/),
            })
            .optional(),
          owners: z
            .array(address)
            .min(1)
            .max(32)
            .refine(
              (a) => new Set(a.map((s) => s.toLowerCase())).size === a.length,
            ),
        }),
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        const { vault, owners } = request.body;
        const descriptor = await deps.resolve(
          vault,
          "read",
          request.body.sealedRegistryJson,
        );
        const adapter = deps.read(descriptor),
          execution = deps.execution(descriptor, "withdraw");
        if (descriptor.family === "morpho-v2" && !execution)
          return reply.code(503).send({ code: "EARN_V3_ROUTER_UNAVAILABLE" });
        const router = execution?.router ?? owners[0]!;
        const anchor = request.body.block;
        const first = await adapter.snapshot(
          descriptor,
          owners[0]!,
          router,
          anchor ? BigInt(anchor.number) : undefined,
        );
        if (
          anchor &&
          (first.blockNumber !== anchor.number ||
            first.blockHash !== anchor.hash)
        )
          throw Error("Changed requested capacity block");
        const rest = await Promise.all(
          owners
            .slice(1)
            .map((owner) =>
              adapter.snapshot(
                descriptor,
                owner,
                router,
                BigInt(first.blockNumber),
              ),
            ),
        );
        if (rest.some((snapshot) => snapshot.blockHash !== first.blockHash))
          throw new Error("Vault snapshot reorganized");
        return reply.send({
          earnContractVersion: 3,
          vault,
          router,
          positions: [first, ...rest],
        });
      } catch {
        return reply.code(503).send({ code: "EARN_V3_BALANCES_UNAVAILABLE" });
      }
    },
  );
  routes.post(
    "/v1/earn/v3/settlement",
    {
      ...options,
      bodyLimit: 8 * 1024 * 1024,
      schema: { body: z.union([settlement, payoutSettlement]) },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      if ("action" in request.body) {
        if (!deps.payoutSettlement)
          return reply
            .code(503)
            .send({ code: "EARN_V3_SETTLEMENT_UNAVAILABLE" });
        const body = request.body;
        try {
          return reply.send(
            await deps.payoutSettlement(
              body,
              await deps.resolve(body.vault, "read", body.sealedRegistryJson),
            ),
          );
        } catch {
          return reply
            .code(409)
            .send({ code: "EARN_V3_PAYOUT_PROOF_UNAVAILABLE" });
        }
      }
      if (!deps.settle)
        return reply.code(503).send({ code: "EARN_V3_SETTLEMENT_UNAVAILABLE" });
      return reply.send(await deps.settle(request.body));
    },
  );
}
