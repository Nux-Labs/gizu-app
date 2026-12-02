import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { registerEarnCapabilitiesRoutes } from "../../src/http/routes/earn-capabilities.routes.ts";
import { EarnVaultRegistry } from "../../src/domain/earn-vaults.ts";

test("unset-v3 capabilities do not grant execution or expose candidate configuration", async () => {
  const app = Fastify();
  const registry = await EarnVaultRegistry.load(undefined, undefined, [], 2000);
  registerEarnCapabilitiesRoutes(app, registry);
  const reply = await app.inject({ method: "GET", url: "/v1/earn/capabilities" });
  assert.equal(reply.statusCode, 200);
  assert.equal(reply.headers["cache-control"], "no-store");
  assert.deepEqual(reply.json(), { earnVaultContractVersion: 3, registry: null, entries: [], executionPolicies: [] });
  await app.close();
});
