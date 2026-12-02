// EntryPoint v0.8 handleOps emits BeforeExecution once after validation and
// UserOperationEvent after each operation's postOp. Only that interval belongs
// to the account. The bundler's transaction nonce never identifies its owner.
import {
  decodeFunctionData,
  encodeFunctionData,
  keccak256,
  numberToHex,
  padHex,
  size,
  slice,
  toEventSelector,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import {
  entryPoint08Abi,
  getUserOperationHash,
  type UserOperation,
  toUserOperation,
} from "viem/account-abstraction";
import { recoverAuthorizationAddress } from "viem/utils";

export type SponsoredVaultRpc = (
  method: string,
  params: unknown[],
) => Promise<unknown>;
type Contracts = "entryPoint" | "implementation" | "paymaster" | "gasToken";
export type SponsoredVaultOriginExpectation = Record<Contracts, string> & {
  chainId: number;
  owner: string;
  transactionHash: string;
  userOperationHash: string;
  originalEntryPointNonce: string;
  callData: string;
  maximumFeeTokenAtoms: string;
  codeHashes: Record<Contracts, string>;
};
type ReceiptLog = {
  address: Address;
  topics: Hex[];
  data: Hex;
  logIndex: Hex;
  blockNumber: Hex;
  blockHash: Hex;
  transactionIndex: Hex;
  transactionHash: Hex;
  removed: false;
};
export type SponsoredVaultOriginResult = {
  blockNumber: bigint;
  blockHash: Hex;
  timestamp: bigint;
  owner: Address;
  entryPointNonce: string;
  logs: ReceiptLog[];
  actualGasFeeTokenAtoms: string;
};

const beforeExecution = toEventSelector("BeforeExecution()");
const operationEvent = toEventSelector(
  "UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)",
);
const sponsoredEvent = toEventSelector(
  "UserOperationSponsored(bytes32,address,uint8,address,uint256,uint256)",
);
const transferEvent = toEventSelector("Transfer(address,address,uint256)");
const marker = "0x7702000000000000000000000000000000000000";

function check(ok: unknown, field: string): asserts ok {
  if (!ok) throw Error(`Invalid sponsored vault origin: ${field}`);
}
function obj(v: unknown): Record<string, unknown> {
  check(v && typeof v === "object" && !Array.isArray(v), "RPC object");
  return v as Record<string, unknown>;
}
function array(v: unknown, max: number): unknown[] {
  check(Array.isArray(v) && v.length <= max, "RPC array");
  return v;
}
function bytes(v: unknown, max: number, exact?: number): Hex {
  check(
    typeof v === "string" &&
      v.length <= max * 2 + 2 &&
      (exact === undefined || v.length === 2 * exact + 2) &&
      /^0x(?:[\da-fA-F]{2})*$/.test(v),
    "hex bytes",
  );
  return v.toLowerCase() as Hex;
}
function hash(v: unknown) {
  return bytes(v, 32, 32);
}
function address(v: unknown) {
  return bytes(v, 20, 20) as Address;
}
function quantity(v: unknown): Hex {
  check(
    typeof v === "string" &&
      v.length <= 66 &&
      /^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(v),
    "RPC quantity",
  );
  return v as Hex;
}
function scalar(v: unknown): Hex {
  check(
    typeof v === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(v),
    "signature scalar",
  );
  return numberToHex(BigInt(v), { size: 32 });
}
function decimal(v: string) {
  check(
    typeof v === "string" &&
      v.length <= 78 &&
      /^(?:0|[1-9]\d*)$/.test(v) &&
      BigInt(v) < 1n << 256n,
    "uint256",
  );
  return BigInt(v);
}
function topicAddress(v: Hex | undefined) {
  check(v && /^0x0{24}[a-f0-9]{40}$/.test(v), "indexed address");
  return address("0x" + v.slice(-40));
}
function headerPin(blockHash: Hex) {
  return { blockHash, requireCanonical: true };
}

async function checkDelegation(
  rpc: SponsoredVaultRpc,
  chainId: number,
  owner: Address,
  impl: Address,
  parentHash: Hex,
  transactions: unknown[],
  target: number,
  block: Hex,
  height: Hex,
) {
  const prior = bytes(
    await rpc("eth_getCode", [owner, headerPin(parentHash)]),
    25,
  );
  const designation = "0xef0100" + impl.slice(2);
  check(prior === "0x" || prior === designation, "previous designation");
  let active = prior === designation;
  let ownerNonce = BigInt(
    quantity(
      await rpc("eth_getTransactionCount", [owner, headerPin(parentHash)]),
    ),
  );
  let authCount = 0;
  for (let index = 0; index <= target; index++) {
    const tx = obj(transactions[index]);
    check(
      hash(tx.blockHash) === block &&
        quantity(tx.blockNumber) === height &&
        BigInt(quantity(tx.transactionIndex)) === BigInt(index),
      "block transaction order",
    );
    if (address(tx.from) === owner) {
      // 7702 increments the transaction sender nonce before processing its list.
      check(
        active || BigInt(quantity(tx.nonce)) === ownerNonce,
        "account transaction nonce",
      );
      ownerNonce++;
    }
    const type = BigInt(quantity(tx.type));
    if (type !== 4n) {
      check(
        tx.authorizationList == null ||
          array(tx.authorizationList, 0).length === 0,
        "unexpected authorizations",
      );
      continue;
    }
    const authorizations = array(tx.authorizationList, 256);
    check(
      authorizations.length > 0 && (authCount += authorizations.length) <= 2048,
      "authorization count",
    );
    for (const value of authorizations) {
      const a = obj(value),
        chain = BigInt(quantity(a.chainId)),
        nonce = BigInt(quantity(a.nonce)),
        parity = BigInt(quantity(a.yParity));
      // Unrepresentable quantities cannot be verified using this native-number viem API.
      check(
        chain <= BigInt(Number.MAX_SAFE_INTEGER) &&
          nonce <= BigInt(Number.MAX_SAFE_INTEGER) &&
          parity <= 1n,
        "authorization bounds",
      );
      const s = scalar(a.s);
      check(
        BigInt(s) > 0n &&
          BigInt(s) <=
            0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n,
        "canonical authorization signature",
      );
      const authorization = {
        chainId: Number(chain),
        nonce: Number(nonce),
        address: address(a.address),
        r: scalar(a.r),
        s,
        yParity: Number(parity),
      };
      const authority = await recoverAuthorizationAddress({ authorization });
      if (address(authority) !== owner) continue;
      check(
        (chain === 0n || chain === BigInt(chainId)) &&
          authorization.address === impl,
        "account authorization",
      );
      if (!active) check(nonce === ownerNonce, "initial authorization nonce");
      active = true;
      ownerNonce++;
    }
  }
  check(active, "missing designation");
}

function receiptLogs(
  raw: unknown,
  blockHash: Hex,
  height: Hex,
  txHash: Hex,
  index: Hex,
): ReceiptLog[] {
  let previous: bigint | undefined;
  return array(raw, 8192).map((entry) => {
    const l = obj(entry),
      logIndex = quantity(l.logIndex),
      n = BigInt(logIndex);
    check(
      l.removed === false &&
        hash(l.blockHash) === blockHash &&
        quantity(l.blockNumber) === height &&
        hash(l.transactionHash) === txHash &&
        quantity(l.transactionIndex) === index &&
        (previous === undefined || n === previous + 1n),
      "receipt log identity or order",
    );
    previous = n;
    return {
      address: address(l.address),
      topics: array(l.topics, 4).map(hash),
      data: bytes(l.data, 131072),
      logIndex,
      blockHash,
      blockNumber: height,
      transactionHash: txHash,
      transactionIndex: index,
      removed: false,
    };
  });
}

function feeProof(
  logs: ReceiptLog[],
  pmData: Hex,
  e: SponsoredVaultOriginExpectation,
) {
  check(
    [234, 235].includes(size(pmData)) &&
      address(slice(pmData, 0, 20)) === address(e.paymaster),
    "paymaster layout",
  );
  const data = slice(pmData, 52);
  check(
    ["0x02", "0x03"].includes(slice(data, 0, 1)) &&
      slice(data, 1, 2) === "0x00" &&
      address(slice(data, 14, 34)) === address(e.gasToken),
    "direct token mode",
  );
  const treasury = address(slice(data, 98, 118)),
    rate = BigInt(slice(data, 50, 82));
  check(
    treasury !== zeroAddress && treasury !== address(e.owner) && rate > 0n,
    "fee terms",
  );
  let sum = 0n,
    paid: bigint | undefined;
  for (const l of logs) {
    if (l.address === address(e.gasToken) && l.topics[0] === transferEvent) {
      check(l.topics.length === 3 && size(l.data) === 32, "transfer layout");
      if (
        topicAddress(l.topics[1]) === address(e.owner) &&
        topicAddress(l.topics[2]) === treasury
      ) {
        check(paid === undefined, "fee transfer order");
        sum += BigInt(l.data);
      }
    }
    if (l.address === address(e.paymaster) && l.topics[0] === sponsoredEvent) {
      check(
        paid === undefined &&
          l.topics.length === 3 &&
          l.topics[1] === hash(e.userOperationHash) &&
          topicAddress(l.topics[2]) === address(e.owner) &&
          size(l.data) === 128,
        "paymaster event",
      );
      check(
        BigInt(slice(l.data, 0, 32)) === 1n &&
          slice(l.data, 32, 64) === padHex(address(e.gasToken)) &&
          BigInt(slice(l.data, 96, 128)) === rate,
        "paymaster charge",
      );
      paid = BigInt(slice(l.data, 64, 96));
    }
  }
  check(
    paid !== undefined &&
      paid > 0n &&
      paid === sum &&
      paid <= decimal(e.maximumFeeTokenAtoms),
    "fee transfer or cap",
  );
  return paid.toString();
}

export async function verifySponsoredVaultOrigin(
  rpc: SponsoredVaultRpc,
  e: SponsoredVaultOriginExpectation,
): Promise<SponsoredVaultOriginResult> {
  const txHash = hash(e.transactionHash),
    targetHash = hash(e.userOperationHash),
    owner = address(e.owner),
    ep = address(e.entryPoint);
  const nonce = decimal(e.originalEntryPointNonce),
    call = bytes(e.callData, 131072);
  check(
    Number.isSafeInteger(e.chainId) &&
      e.chainId > 0 &&
      owner !== zeroAddress &&
      call !== "0x",
    "expected identity",
  );
  const [chain, rawReceipt, rawFinal] = await Promise.all([
    rpc("eth_chainId", []),
    rpc("eth_getTransactionReceipt", [txHash]),
    rpc("eth_getBlockByNumber", ["finalized", false]),
  ]);
  const r = obj(rawReceipt),
    final = obj(rawFinal),
    height = quantity(r.blockNumber),
    blockHash = hash(r.blockHash),
    index = quantity(r.transactionIndex);
  const blockNumber = BigInt(height),
    txIndex = BigInt(index);
  check(
    BigInt(quantity(chain)) === BigInt(e.chainId) &&
      blockNumber > 0n &&
      BigInt(quantity(final.number)) >= blockNumber &&
      (BigInt(quantity(final.number)) !== blockNumber ||
        hash(final.hash) === blockHash) &&
      quantity(r.status) === "0x1" &&
      hash(r.transactionHash) === txHash &&
      address(r.to) === ep,
    "finalized receipt",
  );
  const b = obj(await rpc("eth_getBlockByNumber", [height, true]));
  const txs = array(b.transactions, 8192);
  check(
    hash(b.hash) === blockHash &&
      quantity(b.number) === height &&
      txIndex < BigInt(txs.length),
    "canonical bundle",
  );
  const tx = obj(txs[Number(txIndex)]),
    parentHash = hash(b.parentHash);
  check(
    hash(tx.hash) === txHash &&
      address(tx.to) === ep &&
      address(tx.from) === address(r.from) &&
      quantity(tx.value) === "0x0",
    "bundle target",
  );
  const input = bytes(tx.input, 1024 * 1024);
  const decoded = decodeFunctionData({ abi: entryPoint08Abi, data: input });
  check(decoded.functionName === "handleOps", "entrypoint call");
  const [ops, beneficiary] = decoded.args;
  check(
    ops.length > 0 &&
      ops.length <= 256 &&
      encodeFunctionData({
        abi: entryPoint08Abi,
        functionName: "handleOps",
        args: [ops, beneficiary],
      }).toLowerCase() === input,
    "handleOps encoding",
  );
  const candidates = ops
    .map((op, i) =>
      address(op.sender) === owner && op.nonce === nonce ? i : -1,
    )
    .filter((i) => i !== -1);
  check(candidates.length === 1, "single owner operation");
  const target = candidates[0]!,
    op = ops[target]!;
  check(
    op.callData.toLowerCase() === call &&
      (op.initCode === "0x" || op.initCode.toLowerCase() === marker),
    "sealed account call",
  );
  const userOperation =
    toUserOperation<Omit<UserOperation<"0.8">, "authorization">>(op);
  // viem reads only authorization.address when hashing a 7702 marker. Its type also
  // requires signature fields. Actual authorization signatures are recovered separately below.
  const opHash = getUserOperationHash({
    entryPointVersion: "0.8",
    entryPointAddress: ep,
    chainId: e.chainId,
    userOperation: {
      ...userOperation,
      authorization: {
        address: address(e.implementation),
        nonce: 0,
        chainId: e.chainId,
        r: "0x",
        s: "0x",
        yParity: 0,
      },
    },
  });
  check(opHash === targetHash, "user operation hash");

  await Promise.all(
    (["entryPoint", "implementation", "paymaster", "gasToken"] as const).map(
      async (name) => {
        const addr = address(e[name]),
          pin = hash(e.codeHashes[name]);
        const [prior, at] = await Promise.all(
          [parentHash, blockHash].map((h) =>
            rpc("eth_getCode", [addr, headerPin(h)]),
          ),
        );
        check(
          bytes(prior, 49152) !== "0x" &&
            bytes(prior, 49152) === bytes(at, 49152) &&
            keccak256(bytes(at, 49152)) === pin,
          "runtime " + name,
        );
      },
    ),
  );
  await checkDelegation(
    rpc,
    e.chainId,
    owner,
    address(e.implementation),
    parentHash,
    txs,
    Number(txIndex),
    blockHash,
    height,
  );
  const logs = receiptLogs(r.logs, blockHash, height, txHash, index),
    seen = new Set<string>();
  let start = -1,
    ends = 0,
    isolated: ReceiptLog[] | undefined;
  for (const [i, l] of logs.entries()) {
    if (l.address !== ep) continue;
    if (l.topics[0] === beforeExecution) {
      check(
        start === -1 && l.topics.length === 1 && l.data === "0x",
        "BeforeExecution boundary",
      );
      start = i + 1;
    }
    if (l.topics[0] === operationEvent) {
      check(
        start >= 0 &&
          l.topics.length === 4 &&
          size(l.data) === 128 &&
          !seen.has(l.topics[1]!),
        "operation boundary",
      );
      const included = ops[ends],
        success = BigInt(slice(l.data, 32, 64));
      check(
        included &&
          topicAddress(l.topics[2]) === address(included.sender) &&
          BigInt(slice(l.data, 0, 32)) === included.nonce &&
          topicAddress(l.topics[3]) ===
            (included.paymasterAndData === "0x"
              ? zeroAddress
              : address(slice(included.paymasterAndData, 0, 20))) &&
          success <= 1n,
        "ordered operations",
      );
      if (ends === target) {
        check(
          l.topics[1] === targetHash && success === 1n,
          "target operation success",
        );
        isolated = logs.slice(start, i);
      }
      seen.add(l.topics[1]!);
      ends++;
      start = i + 1;
    }
  }
  check(ends === ops.length && isolated, "complete bundle events");
  const actualGasFeeTokenAtoms = feeProof(isolated, op.paymasterAndData, e);
  const head = obj(await rpc("eth_getBlockByNumber", [height, false]));
  check(
    quantity(head.number) === height && hash(head.hash) === blockHash,
    "changed canonical block",
  );
  return {
    blockNumber,
    blockHash,
    timestamp: BigInt(quantity(b.timestamp)),
    owner,
    entryPointNonce: nonce.toString(),
    logs: isolated,
    actualGasFeeTokenAtoms,
  };
}
