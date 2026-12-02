import type { FastifyInstance } from "fastify";
import type { EarnVaultRegistry } from "../../domain/earn-vaults.ts";

export function registerEarnCapabilitiesRoutes(
  app: FastifyInstance,
  registry: EarnVaultRegistry,
) {
  app.get("/v1/earn/capabilities", async (_request, reply) => {
    await registry.refreshAdmission();
    return reply
      .header("Cache-Control", "no-store")
      .send(registry.capabilities());
  });
}
