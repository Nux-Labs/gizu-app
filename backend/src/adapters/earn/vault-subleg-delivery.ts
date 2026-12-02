import { type Address, type Hex, type PublicClient } from "viem";
import { confirmPayoutDestinationReceipt } from "./private-payout.ts";
import type { EarnChainId } from "../../domain/earn-vaults.ts";
import type { GasAsset } from "./vault-gas-asset.ts";

type Quote = {
  destinationChainId: EarnChainId;
  destinationToken: Address;
  destinationRecipient: Address;
  referenceBlock: string;
  referenceHash: Hex;
  minimumDestinationAtoms: string;
  maximumDestinationAtoms?: string;
  quoteCreatedAtMs: number;
};
const same = (a: unknown, b: unknown) =>
  typeof a === "string" &&
  typeof b === "string" &&
  a.toLowerCase() === b.toLowerCase();
export function deliveryTransaction(status: unknown): Hex | null {
  const r = status as {
    status?: string;
    swapDetails?: { destinationChainTxHashes?: Array<{ hash?: string }> };
  };
  if (
    r &&
    [
      "KNOWN_DEPOSIT_TX",
      "PENDING_DEPOSIT",
      "INCOMPLETE_DEPOSIT",
      "PROCESSING",
    ].includes(r.status ?? "")
  )
    return null;
  const txs = r?.swapDetails?.destinationChainTxHashes;
  if (
    r?.status !== "SUCCESS" ||
    !Array.isArray(txs) ||
    txs.length !== 1 ||
    !/^0x[0-9a-f]{64}$/i.test(txs[0]?.hash ?? "")
  )
    throw Error("Ambiguous provider delivery");
  return txs[0]!.hash!.toLowerCase() as Hex;
}
export async function proveSublegDelivery(
  client: PublicClient,
  q: Quote,
  hash: Hex,
  gas: GasAsset | undefined,
  now: number,
) {
  if (gas?.kind !== "native") {
    const v = await confirmPayoutDestinationReceipt(
      client,
      { ...q, maximumDestinationAtoms: q.maximumDestinationAtoms ?? "" },
      hash,
    );
    if (
      Number(v.block.timestamp) * 1000 > now + 5000 ||
      v.transfer.logIndex === null
    )
      throw Error("Invalid token delivery");
    return {
      kind: "erc20-transfer" as const,
      transactionHash: hash,
      blockNumber: v.receipt.blockNumber.toString(),
      blockHash: v.receipt.blockHash,
      logIndex: v.transfer.logIndex,
      receivedAtoms: v.received.toString(),
    };
  }
  if (
    gas.delivery !== "direct-native" ||
    gas.chainId !== q.destinationChainId ||
    !same(gas.address, q.destinationToken) ||
    (await client.getChainId()) !== q.destinationChainId
  )
    throw Error("Invalid gas delivery chain");
  const [tx, r, final, anchor] = await Promise.all([
    client.getTransaction({ hash }),
    client.getTransactionReceipt({ hash }),
    client.getBlock({ blockTag: "finalized" }),
    client.getBlock({ blockNumber: BigInt(q.referenceBlock) }),
  ]);
  if (
    tx.blockNumber === null ||
    r.status !== "success" ||
    !same(tx.hash, hash) ||
    !same(r.transactionHash, hash) ||
    !same(tx.from, r.from) ||
    !same(tx.to, r.to) ||
    !same(tx.to, q.destinationRecipient) ||
    tx.input !== "0x" ||
    tx.value <= 0n ||
    tx.value < BigInt(q.minimumDestinationAtoms) ||
    (q.maximumDestinationAtoms &&
      tx.value > BigInt(q.maximumDestinationAtoms)) ||
    tx.blockNumber !== r.blockNumber ||
    !same(tx.blockHash, r.blockHash) ||
    !same(anchor.hash, q.referenceHash) ||
    r.blockNumber <= BigInt(q.referenceBlock) ||
    final.number < r.blockNumber
  )
    throw Error("Unconfirmed direct native payout");
  const [block, preCode, postCode] = await Promise.all([
    client.getBlock({ blockNumber: r.blockNumber }),
    client.getCode({
      address: q.destinationRecipient,
      blockNumber: r.blockNumber - 1n,
    }),
    client.getCode({
      address: q.destinationRecipient,
      blockNumber: r.blockNumber,
    }),
  ]);
  if ((preCode && preCode !== "0x") || (postCode && postCode !== "0x"))
    throw Error("Native reserve recipient has code");
  if (
    !same(block.hash, r.blockHash) ||
    !block.transactions.some((t) => same(t, hash)) ||
    Number(block.timestamp) * 1000 < q.quoteCreatedAtMs - 1000 ||
    Number(block.timestamp) * 1000 > now + 5000
  )
    throw Error("Changed direct delivery block");
  // A direct payment must be a successful leaf CALL. Delegated recipients and internal forwarding cannot manufacture a native receipt.
  const trace = (await client.request({
    method: "debug_traceTransaction",
    params: [hash, { tracer: "callTracer", timeout: "5s" }],
  } as never)) as {
    type?: string;
    from?: string;
    to?: string;
    input?: string;
    error?: string;
    value?: string;
    calls?: unknown[];
  };
  if (
    trace.type !== "CALL" ||
    trace.error !== undefined ||
    !same(trace.from, tx.from) ||
    !same(trace.to, tx.to) ||
    trace.input !== "0x" ||
    !/^0x[0-9a-f]+$/i.test(trace.value ?? "") ||
    BigInt(trace.value!) !== tx.value ||
    (trace.calls !== undefined &&
      (!Array.isArray(trace.calls) || trace.calls.length !== 0))
  )
    throw Error("Ambiguous direct payout execution");
  if (
    !same(
      (await client.getBlock({ blockNumber: r.blockNumber })).hash,
      r.blockHash,
    ) ||
    !same(
      (await client.getBlock({ blockNumber: anchor.number })).hash,
      q.referenceHash,
    )
  )
    throw Error("Native delivery reorganized");
  return {
    kind: "direct-native" as const,
    transactionHash: hash,
    blockNumber: r.blockNumber.toString(),
    blockHash: r.blockHash,
    receivedAtoms: tx.value.toString(),
  };
}
