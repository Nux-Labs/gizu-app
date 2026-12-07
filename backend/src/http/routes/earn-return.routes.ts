import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import { z } from "zod";
import { EthReturnBelowGas, type EthereumReturnPlanner } from "../../adapters/earn/ethereum-return-planner.ts";

export function registerEarnReturnRoutes(app: FastifyInstance, planner: Pick<EthereumReturnPlanner, "plan">) {
  const address = z.string().regex(/^0x[0-9a-f]{40}$/i);
  app.withTypeProvider<ZodTypeProvider>().post("/v1/earn/ethereum/return-plan", {
    logLevel: "silent",
    bodyLimit: 2048,
    schema: {
      body: z.object({
        owner: address,
        confidentialAccount: address,
        operationId: z.string().regex(/^[-a-zA-Z0-9_]{1,128}$/),
        revision: z.number().int().positive().max(2147483647),
        returnAsset: z.enum(["usdc", "native"]),
        settlementMode: z.literal("balance-delta-v1").optional(),
      }).strict(),
    },
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      return reply.send(await planner.plan(request.body));
    } catch (error) {
      if (error instanceof EthReturnBelowGas) {
        return reply.code(422).send({
          code: "ETH_RETURN_BELOW_GAS",
          balanceWei: error.balanceWei,
          feeWei: error.feeWei,
        });
      }
      return reply.code(502).send({
        code: "EARN_RETURN_PLAN_UNAVAILABLE",
        message: "No verified current return quote and gas budget is available. Funds remain in the investment wallet.",
      });
    }
  });
}
