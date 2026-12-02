import assert from "node:assert/strict";
import { test } from "node:test";
import { earnChainIds } from "../../../src/domain/earn-vaults.ts";
import {
  earnExecutionChain,
  assertEarnInvestmentRole,
  approvalCalls,
} from "../../../src/adapters/earn/execution-policy.ts";
import { decodeFunctionData, erc20Abi } from "viem";

for (const chain of earnChainIds) {
  test(`funding_role_cannot_authorize_vault_calls on ${chain}`, () => {
    assert.throws(
      () =>
        assertEarnInvestmentRole({
          purpose: "funding",
          role: "source",
          chainId: chain,
        }),
      /Earn investment/i,
    );
    assert.doesNotThrow(() =>
      assertEarnInvestmentRole({
        purpose: "earn-vault-v3",
        role: "investment",
        chainId: chain,
      }),
    );
    assert.equal(earnExecutionChain(chain).id, chain);
  });
  test(`usdt_does_not_require_permit on ${chain}`, () => {
    const token = `0x${"11".repeat(20)}` as const;
    const spender = `0x${"22".repeat(20)}` as const;
    const calls = approvalCalls(token, spender, 7n, 3n, true);
    assert.equal(calls.length, 2);
    assert.deepEqual(
      calls.map(
        (call) => decodeFunctionData({ abi: erc20Abi, data: call.data }).args,
      ),
      [
        [spender, 0n],
        [spender, 7n],
      ],
    );
    assert.deepEqual(approvalCalls(token, spender, 7n, 7n, true), []);
    // Remove an older unlimited allowance rather than preserving extra authority.
    assert.equal(approvalCalls(token, spender, 7n, 99n, false).length, 1);
  });
}
test("gas_asset_differs_from_underlying without changing funding chains", () => {
  assert.equal(earnExecutionChain(43114).nativeCurrency.symbol, "AVAX");
  assert.equal(earnExecutionChain(143).nativeCurrency.symbol, "MON");
  for (const id of [1, 4663, 8453, 42161] as const)
    assert.equal(earnExecutionChain(id).nativeCurrency.symbol, "ETH");
  assert.throws(() => earnExecutionChain(10), /Unsupported/);
});
