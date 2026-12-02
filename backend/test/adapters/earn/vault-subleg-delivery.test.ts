import test from "node:test";
import assert from "node:assert/strict";
import { zeroAddress, type Hex, type PublicClient } from "viem";
import {
  deliveryTransaction,
  proveSublegDelivery,
} from "../../../src/adapters/earn/vault-subleg-delivery.ts";
import { loadGasAssets } from "../../../src/adapters/earn/vault-gas-asset.ts";
import { owner, router } from "../../fixtures/earn-vaults.ts";
const word = (n: number) => ("0x" + n.toString(16).padStart(64, "0")) as Hex;
const txHash = word(1),
  blockHash = word(2),
  referenceHash = word(3);
const gas = loadGasAssets(
  JSON.stringify([
    {
      chainId: 43114,
      kind: "native",
      delivery: "direct-native",
      address: zeroAddress,
      assetId: "nep141:test.near",
      symbol: "AVAX",
      decimals: 18,
      feeRoute: "gasReserve43114",
    },
  ]),
)[0]!;
const q = {
  destinationChainId: 43114 as const,
  destinationToken: zeroAddress,
  destinationRecipient: owner,
  referenceBlock: "1",
  referenceHash,
  minimumDestinationAtoms: "900000000000000",
  maximumDestinationAtoms: "1100000000000000",
  quoteCreatedAtMs: 1500,
};
function fixture() {
  const tx = {
    hash: txHash,
    from: router,
    to: owner,
    input: "0x",
    value: 1000000000000000n,
    blockNumber: 2n,
    blockHash,
  };
  const receipt = {
    transactionHash: txHash,
    from: router,
    to: owner,
    blockNumber: 2n,
    blockHash,
    status: "success",
  };
  const trace: {
    type: string;
    from: string;
    to: string;
    input: string;
    value: string;
    calls?: unknown[];
    error?: string;
  } = {
    type: "CALL",
    from: router,
    to: owner,
    input: "0x",
    value: "0x" + tx.value.toString(16),
  };
  const state = { reorg: false, reads: 0 };
  const client = {
    getCode: async () => "0x",
    getChainId: async () => 43114,
    getTransaction: async () => tx,
    getTransactionReceipt: async () => receipt,
    request: async () => trace,
    getBlock: async (o: any) =>
      o.blockTag
        ? { number: 3n }
        : o.blockNumber === 1n
          ? { number: 1n, hash: referenceHash }
          : {
              number: 2n,
              hash: state.reorg && state.reads++ > 0 ? word(7) : blockHash,
              transactions: [txHash],
              timestamp: 2n,
            },
  } as unknown as PublicClient;
  return { tx, receipt, trace, state, client };
}
test("native payout proves only the successful provider-linked leaf CALL at the finalized canonical block", async () => {
  assert.equal(deliveryTransaction({ status: "PROCESSING" }), null);
  assert.equal(
    deliveryTransaction({
      status: "SUCCESS",
      swapDetails: { destinationChainTxHashes: [{ hash: txHash }] },
    }),
    txHash,
  );
  for (const hashes of [
    [],
    [{ hash: txHash }, { hash: word(8) }],
    [{ hash: "bad" }],
  ])
    assert.throws(() =>
      deliveryTransaction({
        status: "SUCCESS",
        swapDetails: { destinationChainTxHashes: hashes },
      }),
    );
  assert.deepEqual(
    await proveSublegDelivery(fixture().client, q, txHash, gas, 3000),
    {
      kind: "direct-native",
      transactionHash: txHash,
      receivedAtoms: "1000000000000000",
      blockHash,
      blockNumber: "2",
    },
  );
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => {
      f.trace.error = "execution reverted";
    },
    (f: ReturnType<typeof fixture>) => {
      f.trace.calls = [{ type: "CALL", to: owner }];
    },
    (f: ReturnType<typeof fixture>) => {
      f.tx.to = router as typeof owner;
    },
    (f: ReturnType<typeof fixture>) => {
      f.state.reorg = true;
    },
    (f: ReturnType<typeof fixture>) => {
      f.tx.value = 1n;
    },
    (f: ReturnType<typeof fixture>) => {
      f.receipt.status = "reverted";
    },
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(proveSublegDelivery(f.client, q, txHash, gas, 3000));
  }
});
