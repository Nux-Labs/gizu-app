import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "@fastify/type-provider-zod";
import type {
  VaultRefV1,
  VaultDescriptorV1,
} from "../../domain/earn-vaults.ts";
import {
  indicativePayout,
  indicativeReturn,
  type VaultIndicativePreview,
  type VaultIndicativeInput,
} from "../../adapters/earn/vault-indicative-preview.ts";
export function registerVaultIndicativeRoutes(
  app: FastifyInstance,
  preview: VaultIndicativePreview,
  resolve: (
    ref: VaultRefV1,
    payout: boolean,
    sealed?: string,
  ) => Promise<VaultDescriptorV1>,
) {
  const routes = app.withTypeProvider<ZodTypeProvider>();
  for (const [path, schema] of [
    ["payout-preview", indicativePayout],
    ["return-preview", indicativeReturn],
  ] as const) {
    routes.post(
      `/v1/earn/v3/${path}`,
      { logLevel: "silent", bodyLimit: 1280000, schema: { body: schema } },
      async (req, reply) => {
        reply.header("Cache-Control", "no-store");
        try {
          const input: VaultIndicativeInput = req.body;
          const descriptor = await resolve(
            input.vault,
            path === "payout-preview",
            "sealedRegistryJson" in input
              ? input.sealedRegistryJson
              : undefined,
          );
          return reply.send(await preview.preview(input, descriptor));
        } catch {
          return reply
            .code(409)
            .send({ code: "EARN_V3_INDICATIVE_QUOTE_UNAVAILABLE" });
        }
      },
    );
  }
}
