import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { validatorCompiler } from "@fastify/type-provider-zod";
import { registerVaultIndicativeRoutes } from "../../../src/http/routes/earn-vault-preview.routes.ts";
import { VaultIndicativePreview } from "../../../src/adapters/earn/vault-indicative-preview.ts";
import { parseAuroraFeeQualification } from "../../../src/adapters/earn/fee-policy.ts";
import { providerAsset } from "../../../src/adapters/earn/vault-provider-assets.ts";
import { privateUsdcAssetId } from "../../../src/adapters/aurora/assets.ts";
import { vault, owner, router } from "../../fixtures/earn-vaults.ts";
const now = 1800000000000;
function fixture(chain: 1 | 143 | 4663 | 8453 | 42161 | 43114) {
  const d = vault("erc4626", chain),
    route = providerAsset(chain);
  Object.assign(d.asset, {
    address: route.token.toLowerCase(),
    assetId: route.assetId,
    symbol: route.symbol,
  });
  const ref = {
    vaultId: d.vaultId,
    descriptorHash: d.descriptorHash,
    registryRevision: "7",
  };
  const common = {
    earnContractVersion: 3 as const,
    vault: ref,
    operationId: "source_1",
    revision: 1,
    walletGeneration: "gen",
    journeyId: "draft",
    intentId: `earn-v3:gen:${d.vaultId}:5`,
    cycleIndex: 5,
    investmentSlot: 1,
    owner,
    confidentialAccount: router,
    maxProviderFeeBps: 3,
  };
  const rule = {
    collectors: [{ recipient: "collector", maximumBps: 3 }],
    maximumTotalBps: 3,
    referral: null,
    integratorFeeBps: 0,
    applicationFeeAtoms: "0",
    qualificationReference: "fixture",
  };
  const fees = parseAuroraFeeQualification(
    JSON.stringify({
      version: "fixture",
      routes: { [route.payoutFeeRoute]: rule, [route.returnFeeRoute]: rule },
    }),
  );
  return { d, route, common, fees };
}
test("payout and pre-exit return preview never require private balance or an executable intent on any pinned route", async () => {
  for (const chain of [1, 143, 4663, 8453, 42161, 43114] as const) {
    const { d, common, fees, route } = fixture(chain);
    let direction = "";
    let calls = 0;
    const preview = new VaultIndicativePreview(
      "test",
      fees,
      async (url, init) => {
        assert.match(String(url), /quote/);
        calls++;
        const request = JSON.parse(String(init?.body));
        assert.equal(request.dry, true);
        const payout = direction === "payout";
        assert.equal(
          request.originAsset,
          payout ? privateUsdcAssetId : route.assetId,
        );
        assert.equal(
          request.destinationAsset,
          payout ? route.assetId : privateUsdcAssetId,
        );
        assert.equal(
          request.recipient,
          payout ? owner.toLowerCase() : router.toLowerCase(),
        );
        assert.equal(request.amount, payout ? "8" : "13");
        return Response.json({
          timestamp: new Date(now).toISOString(),
          quoteRequest: {
            ...request,
            appFees: [{ recipient: "collector", fee: 2 }],
          },
          quote: {
            amountIn: request.amount,
            minAmountIn: request.amount,
            amountOut: "30",
            minAmountOut: "28",
          },
        });
      },
      () => now,
    );
    const app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    registerVaultIndicativeRoutes(app, preview, async (ref) => {
      assert.deepEqual(ref, common.vault);
      return d;
    });
    for (direction of ["payout", "return"]) {
      const payload =
        direction === "payout"
          ? {
              ...common,
              leg: "invest:1",
              distribution: { version: 1, weightsBps: [3000, 7000] },
              splitOffsetAtoms: "2",
              grossUsdcAtoms: "11",
            }
          : { ...common, assetsAtoms: "13" };
      const response = await app.inject({
        method: "POST",
        url: `/v1/earn/v3/${direction}-preview`,
        payload,
      });
      assert.equal(response.statusCode, 200);
      const result = response.json();
      assert.equal(result.estimatedOutputAtoms, "30");
      assert.equal(result.minimumOutputAtoms, "28");
      assert.equal(result.kind, "preview");
      assert.equal(result.executionAvailable, false);
      assert.equal(result.readOnly, true);
      assert.equal(result.feePolicy.totalBps, 2);
      assert.ok(result.expiresAtMs > now);
      assert.equal(
        result.inputAssetId,
        direction === "payout" ? privateUsdcAssetId : route.assetId,
      );
      assert.equal(
        result.outputAssetId,
        direction === "payout" ? route.assetId : privateUsdcAssetId,
      );
      assert.equal(result.quoteId, undefined);
      assert.equal(result.intent, undefined);
      assert.equal(result.recoveryEnvelope, undefined);
    }
    assert.equal(calls, 2);
    await app.close();
  }
});
test("indicative preview rejects switched scope, understated fees, changed echo, stale quotes and nested surcharges", async () => {
  const { d, common, fees } = fixture(8453);
  const request = { ...common, assetsAtoms: "13" };
  for (const change of ["scope", "fee", "echo", "stale", "surcharge"]) {
    const preview = new VaultIndicativePreview(
      "test",
      fees,
      async (_url, init) => {
        const req = JSON.parse(String(init?.body));
        return Response.json({
          timestamp: new Date(
            change === "stale" ? now - 70000 : now,
          ).toISOString(),
          quoteRequest: {
            ...req,
            ...(change === "echo" ? { dry: false } : {}),
            appFees: [{ recipient: "collector", fee: 2 }],
          },
          quote: {
            amountIn: "13",
            minAmountIn: "13",
            amountOut: "13",
            minAmountOut: "12",
            ...(change === "surcharge" ? { applicationFeeAtoms: "1" } : {}),
          },
        });
      },
      () => now,
    );
    await assert.rejects(
      preview.preview(
        {
          ...request,
          ...(change === "scope"
            ? { cycleIndex: 9 }
            : change === "fee"
              ? { maxProviderFeeBps: 1 }
              : {}),
        },
        d,
      ),
      change,
    );
  }
});
