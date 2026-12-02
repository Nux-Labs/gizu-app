import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { registerEarnCapabilitiesRoutes } from "../../src/http/routes/earn-capabilities.routes.ts";
import { EarnVaultRegistry } from "../../src/domain/earn-vaults.ts";
import { buildApp } from "../../src/app.ts";
import { parseApiEnv } from "../../src/env.schema.ts";

test("unset-v3 capabilities do not grant execution or expose candidate configuration", async () => {
  const app = Fastify();
  const registry = await EarnVaultRegistry.load(undefined, undefined, [], 2000);
  registerEarnCapabilitiesRoutes(app, registry);
  const reply = await app.inject({
    method: "GET",
    url: "/v1/earn/capabilities",
  });
  assert.equal(reply.statusCode, 200);
  assert.equal(reply.headers["cache-control"], "no-store");
  assert.deepEqual(reply.json(), {
    earnVaultContractVersion: 3,
    registry: null,
    entries: [],
    executionPolicies: [],
  });
  await app.close();
});

test("invalid optional v3 manifest leaves legacy endpoints available", async () => {
  const env = parseApiEnv({
    NODE_ENV: "test",
    PORT: 3000,
    DATABASE_URL: "postgresql://test:test@localhost/test",
    ONEINCH_API_KEY: "test",
    AURORA_API_KEY: "test",
    PIMLICO_API_KEY: "test",
    EARN_REGISTRY_MANIFEST_JSON: "not-json",
  });
  const app = await buildApp(env);
  try {
    for (const profileId of ["ethereum-usdc", "robinhood-usdg"]) {
      const reply = await app.inject({
        method: "POST",
        url: "/v1/earn/preflight",
        payload: { profileId, owner: "invalid" },
      });
      assert.equal(reply.statusCode, 400);
      assert.equal(reply.json().code, "VALIDATION_ERROR");
    }
    const capabilities = await app.inject("/v1/earn/capabilities");
    assert.deepEqual(capabilities.json().entries, []);
  } finally {
    await app.close();
  }
});
