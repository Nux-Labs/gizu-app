import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  BiconomySourceFunding,
  validatePreparedPermitFunding,
} from "../../../src/adapters/biconomy/source-funding.ts";
const fixture = JSON.parse(
  readFileSync(
    new URL("../../fixtures/avalanche-permit-unsigned.json", import.meta.url),
    "utf8",
  ),
);
const input = {
  owner: fixture.auroraRequest.refundTo,
  recipient: fixture.auroraQuote.quote.depositAddress,
  amount: "9000000",
  budget: "10000000",
};
function adapter(overrides: Record<string, unknown> = {}) {
  return new BiconomySourceFunding({
    apiKey: "own-server-key",
    now: () => 1796038242000,
    dependencies: {
      quote: async () => ({
        companion: fixture.companion,
        permitNonce: "0",
        ...structuredClone(fixture.quote),
      }),
      execute: async () => ({ hash: fixture.quote.quote.hash }),
      explorer: async () => ({ userOps: [] }),
      chainReceipt: async () => null,
      ...overrides,
    } as never,
  });
}
test("watch-only preparation preserves actual SDK fee inside gross budget and exact origin", async () => {
  const p = await adapter().prepare(input);
  assert.equal(p.version, 3);
  assert.equal(p.maximumSourceDebitAtoms, "9196626");
  assert.equal(p.maximumFeeAtoms, "196626");
  assert.equal(p.principalAtoms, "9000000");
  assert.equal(p.budgetAtoms, "10000000");
  assert.equal(p.quote.hash, fixture.quote.quote.hash);
  assert.doesNotThrow(() => validatePreparedPermitFunding(p));
  for (const change of [
    { principalAtoms: "9000001" },
    { budgetAtoms: "9196625" },
    { token: "0xA7D7079b0FEaD91F3e65f86E8915Cb59c1a4C664" },
    { meeVersion: "2.2.1" },
    { refundOwner: input.recipient },
  ])
    assert.throws(() => validatePreparedPermitFunding({ ...p, ...change }));
  await assert.rejects(() =>
    adapter().prepare({ ...input, budget: "9196625" }),
  );
});
test("missing own API credential fails before SDK/demo authentication", async () => {
  let calls = 0;
  const gateway = new BiconomySourceFunding({
    dependencies: {
      quote: async () => {
        calls++;
        throw Error("unexpected");
      },
    } as never,
  });
  assert.equal(gateway.configured, false);
  await assert.rejects(() => gateway.prepare(input), /configured/);
  assert.equal(calls, 0);
});
test("provider acceptance and unbound operations never count as source completion", async () => {
  const gateway = adapter({
    explorer: async () => ({
      userOps: fixture.quote.quote.userOps.map((o: unknown) => ({
        ...(o as object),
        executionStatus: "MINED_SUCCESS",
        executionData: "0x" + "11".repeat(32),
      })),
    }),
  });
  const p = await gateway.prepare(input);
  const receipt = await gateway.receipt({
    prepared: p,
    quoteHash: p.quote.hash,
  });
  assert.equal(receipt.success, false);
  assert.equal(receipt.cleanupComplete, false);
  assert.notEqual(receipt.status, "confirmed");
  await assert.rejects(() =>
    gateway.receipt({ prepared: p, quoteHash: "0x" + "11".repeat(32) }),
  );
});

import { SimpleMerkleTree } from "@openzeppelin/merkle-tree";
import {
  decodeAbiParameters,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  erc20Abi,
  keccak256,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import {
  entryPoint07Address,
  getUserOperationHash,
} from "viem/account-abstraction";
function quoteForAmount(amount: string) {
  const f = structuredClone(fixture.quote),
    op = f.quote.userOps[1];
  const callData = encodeAbiParameters(
    [
      {
        type: "tuple[]",
        components: [
          { name: "target", type: "address" },
          { name: "value", type: "uint256" },
          { name: "callData", type: "bytes" },
        ],
      },
    ],
    [
      [
        {
          target: f.trigger.tokenAddress,
          value: 0n,
          callData: encodeFunctionData({
            abi: erc20Abi,
            functionName: "transferFrom",
            args: [input.owner, fixture.companion, BigInt(amount)],
          }),
        },
        {
          target: f.trigger.tokenAddress,
          value: 0n,
          callData: encodeFunctionData({
            abi: erc20Abi,
            functionName: "transfer",
            args: [input.recipient, BigInt(amount)],
          }),
        },
      ],
    ],
  );
  op.userOp.callData =
    "0xe9ae5c53" +
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes" }],
      [("0x01" + "00".repeat(31)) as Hex, callData],
    ).slice(2);
  f.trigger.amount = (BigInt(amount) + 196626n).toString();
  reroot(f.quote);
  return { companion: fixture.companion, permitNonce: "0", ...f };
}
function reroot(q: any) {
  for (const o of q.userOps) {
    const u = o.userOp,
      p = u.paymasterAndData;
    o.userOpHash = getUserOperationHash({
      chainId: 43114,
      entryPointAddress: entryPoint07Address,
      entryPointVersion: "0.7",
      userOperation: {
        sender: u.sender,
        nonce: BigInt(u.nonce),
        factory: u.initCode.slice(0, 42),
        factoryData: ("0x" + u.initCode.slice(42)) as Hex,
        callData: u.callData,
        callGasLimit: BigInt(u.callGasLimit),
        verificationGasLimit: BigInt(u.verificationGasLimit),
        preVerificationGas: BigInt(u.preVerificationGas),
        maxFeePerGas: BigInt(u.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(u.maxPriorityFeePerGas),
        paymaster: p.slice(0, 42),
        paymasterVerificationGasLimit: BigInt("0x" + p.slice(42, 74)),
        paymasterPostOpGasLimit: BigInt("0x" + p.slice(74, 106)),
        paymasterData: ("0x" + p.slice(106)) as Hex,
        signature: "0x",
      },
    });
    o.meeUserOpHash = keccak256(
      keccak256(
        encodeAbiParameters(
          [{ type: "bytes32" }, { type: "uint256" }, { type: "uint256" }],
          [
            o.userOpHash,
            BigInt(o.lowerBoundTimestamp),
            BigInt(o.upperBoundTimestamp),
          ],
        ),
      ),
    );
  }
  q.hash = SimpleMerkleTree.of(
    q.userOps.map((o: any) => o.meeUserOpHash),
    { sortLeaves: true },
  ).root;
}
test("bounded planning fits actual added fee inside 5/10/15 USDC gross budgets", async () => {
  for (const budget of ["5000000", "10000000", "15000000"]) {
    let calls = 0;
    const gateway = adapter({
      quote: async (i: { amount: string }) => {
        calls++;
        return quoteForAmount(i.amount);
      },
    });
    const plan = await gateway.plan({ ...input, amount: budget, budget });
    assert.equal(
      BigInt(plan.amount) + BigInt(plan.feeCap) <= BigInt(budget),
      true,
    );
    assert.equal(plan.transport, "biconomy-permit");
    assert.equal(plan.sourceChainId, 43114);
    assert.equal(plan.preparedFunding.budgetAtoms, budget);
    assert.ok(calls <= 4);
    assert.doesNotThrow(() =>
      validatePreparedPermitFunding(plan.preparedFunding),
    );
  }
});
test("mutated raw root, operation windows, calldata and unsafe suite cannot authorize submission", async () => {
  const p = await adapter().prepare(input);
  for (const mutate of [
    (x: any) => {
      x.quote.hash = "0x" + "11".repeat(32);
    },
    (x: any) => {
      x.quote.userOps[1].upperBoundTimestamp++;
    },
    (x: any) => {
      x.quote.userOps[1].userOp.callData =
        x.quote.userOps[1].userOp.callData.replace(
          input.recipient.slice(2).toLowerCase(),
          input.owner.slice(2).toLowerCase(),
        );
    },
    (x: any) => {
      x.quote.paymentInfo.tokenWeiAmount = "196627";
    },
    (x: any) => {
      x.trigger.chainId = 8453;
    },
  ]) {
    const changed = structuredClone(p);
    mutate(changed);
    assert.throws(() => validatePreparedPermitFunding(changed));
  }
  const changed = structuredClone(p);
  changed.depositAddress = input.owner;
  await assert.rejects(() =>
    adapter().submit({
      prepared: changed,
      signedQuote: {
        ...changed.quote,
        signature: "0x177eee02" + "00".repeat(320),
      },
    }),
  );
});
const entryAbi = parseAbi([
  "event UserOperationEvent(bytes32 indexed userOpHash,address indexed sender,address indexed paymaster,uint256 nonce,bool success,uint256 actualGasCost,uint256 actualGasUsed)",
]);
function evidence(p: any, cleanupSuccess = true, transferDelta = 0n) {
  return p.quote.userOps.map((o: any, i: number) => {
    const tx = "0x" + String(i + 1).repeat(64),
      logs: any[] = [];
    const transfer = (from: string, to: string, value: bigint) =>
      logs.push({
        address: p.token,
        topics: encodeEventTopics({
          abi: erc20Abi,
          eventName: "Transfer",
          args: { from: from as Address, to: to as Address },
        }),
        data: encodeAbiParameters([{ type: "uint256" }], [value]),
        logIndex: logs.length,
      });
    if (i === 0) transfer(p.owner, p.quote.node, BigInt(p.maximumFeeAtoms));
    if (i === 1) {
      transfer(p.owner, p.companion, BigInt(p.principalAtoms) + transferDelta);
      transfer(p.companion, p.depositAddress, BigInt(p.principalAtoms));
    }
    logs.push({
      address: entryPoint07Address,
      topics: encodeEventTopics({
        abi: entryAbi,
        eventName: "UserOperationEvent",
        args: {
          userOpHash: o.userOpHash,
          sender: p.companion,
          paymaster: o.userOp.paymasterAndData.slice(0, 42).toLowerCase(),
        },
      }),
      data: encodeAbiParameters(
        [
          { type: "uint256" },
          { type: "bool" },
          { type: "uint256" },
          { type: "uint256" },
        ],
        [BigInt(o.userOp.nonce), i === 2 ? cleanupSuccess : true, 1n, 1n],
      ),
      logIndex: logs.length,
    });
    return {
      transactionHash: tx,
      blockHash: "0x" + "ff".repeat(32),
      blockNumber: "100",
      status: "success",
      logs,
    };
  });
}
test("canonical source receipts prove original owner fee/debit, exact Aurora principal and completed cleanup", async () => {
  const p = await adapter().prepare(input),
    receipts = evidence(p);
  const explorer = {
    userOps: p.quote.userOps.map((o, i) => ({
      ...o,
      executionData: receipts[i].transactionHash,
      executionStatus: "MINED_SUCCESS",
    })),
  };
  const gateway = adapter({
    explorer: async () => explorer,
    chainReceipt: async (hash: string) =>
      receipts.find((r: any) => r.transactionHash === hash) ?? null,
  });
  const result = await gateway.receipt({
    prepared: p,
    quoteHash: p.quote.hash,
  });
  assert.equal(result.status, "confirmed");
  assert.equal(result.success, true);
  assert.equal(result.cleanupComplete, true);
  assert.equal(result.sourceDebitAtoms, "9196626");
  assert.equal(result.principalAtoms, "9000000");
  assert.equal(result.transactionHash, receipts[1].transactionHash);
  for (const rs of [evidence(p, false), evidence(p, true, 1n)]) {
    const r = await adapter({
      explorer: async () => explorer,
      chainReceipt: async (hash: string) =>
        rs.find((r: any) => r.transactionHash === hash) ?? null,
    }).receipt({ prepared: p, quoteHash: p.quote.hash });
    assert.notEqual(r.status, "confirmed");
    assert.equal(r.success, false);
  }
});

test("even recomputed provider roots cannot change the pinned bootstrap or cleanup recipient", async () => {
  const p = await adapter().prepare(input);
  for (const index of [0, 2]) {
    const x = structuredClone(p);
    if (index === 0) {
      x.quote.userOps[0]!.userOp.initCode =
        x.quote.userOps[0]!.userOp.initCode.replace(
          /0000b1c0a80cb7dd166a15e7390b8a4ced4500c6/i,
          "0000000000000000000000000000000000000001",
        );
      x.quote.paymentInfo.initCode = x.quote.userOps[0]!.userOp.initCode;
    } else {
      x.quote.userOps[2]!.userOp.callData =
        x.quote.userOps[2]!.userOp.callData.replaceAll(
          input.owner.slice(2).toLowerCase(),
          input.recipient.slice(2).toLowerCase(),
        );
    }
    reroot(x.quote);
    assert.throws(() => validatePreparedPermitFunding(x));
  }
});

import { privateKeyToAccount } from "viem/accounts";
import { hashDomain, parseSignature } from "viem";
import { permitMessage } from "../../../src/adapters/biconomy/source-funding.ts";
import { OperationCoordinator } from "../../../src/adapters/earn/operation-coordinator.ts";
test("native signed bytes replay exactly across replicas; changed signature or quote never reaches execution", async () => {
  // Synthetic signer only. This is deliberately unrelated to the public unsigned fixture EOA.
  const signer = privateKeyToAccount(("0x" + "11".repeat(32)) as Hex),
    prepared = await adapter().prepare(input);
  const p = JSON.parse(
    JSON.stringify(prepared)
      .replaceAll(
        input.owner.slice(2).toLowerCase(),
        signer.address.slice(2).toLowerCase(),
      )
      .replaceAll(
        fixture.quote.quote.paymentInfo.eoa.slice(2),
        signer.address.slice(2),
      ),
  );
  p.owner = signer.address;
  p.refundOwner = signer.address;
  p.quote.paymentInfo.eoa = signer.address;
  reroot(p.quote);
  validatePreparedPermitFunding(p);
  const domain = {
      name: "USD Coin",
      version: "2",
      chainId: 43114,
      verifyingContract: p.token as Address,
    },
    types = {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    } as const;
  const sig = parseSignature(
    await signer.signTypedData({
      domain,
      types,
      primaryType: "Permit",
      message: permitMessage(p),
    }),
  );
  const encoded =
    "0x177eee02" +
    encodeAbiParameters(
      [
        { type: "address" },
        { type: "address" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "bytes32" },
        { type: "bytes32" },
      ],
      [
        p.token,
        p.companion,
        "0xbbea200329a938bc3438984a49cb0732e66d66d7bd59c127abacc1710e77f7b3",
        keccak256(
          new TextEncoder().encode(
            "Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)",
          ),
        ),
        BigInt(p.maximumSourceDebitAtoms),
        43114n,
        0n,
        sig.v!,
        sig.r,
        sig.s,
      ],
    ).slice(2);
  const signedQuote = { ...p.quote, signature: encoded },
    rows = new Map<string, string>();
  let executions = 0;
  const coordinator = new OperationCoordinator(
    {
      bind: async (key, binding, _expires, exclusive) => {
        const old = rows.get(key);
        if (old) return !exclusive && old === binding;
        rows.set(key, binding);
        return true;
      },
    },
    "ab".repeat(32),
  );
  const config = {
    apiKey: "own-key",
    coordination: coordinator,
    dependencies: {
      quote: async () => {
        throw Error("unexpected");
      },
      execute: async (signed: unknown) => {
        assert.deepEqual(signed, signedQuote);
        executions++;
        return { hash: p.quote.hash };
      },
      explorer: async () => ({}),
      chainReceipt: async () => null,
    },
  };
  const gateway = new BiconomySourceFunding(config);
  assert.equal(
    await gateway.submit({ prepared: p, signedQuote }),
    p.quote.hash,
  );
  assert.equal(
    await new BiconomySourceFunding(config).submit({
      prepared: p,
      signedQuote,
    }),
    p.quote.hash,
  );
  assert.equal(executions, 2);
  await assert.rejects(
    gateway.submit({
      prepared: p,
      signedQuote: { ...signedQuote, node: input.recipient },
    }),
  );
  await assert.rejects(
    gateway.submit({
      prepared: p,
      signedQuote: { ...signedQuote, signature: encoded.slice(0, -2) + "00" },
    }),
  );
  assert.equal(executions, 2);
  const persisted = JSON.stringify([...rows]);
  assert.ok(!persisted.includes(signer.address));
  assert.ok(!persisted.includes(encoded));
});

test("cleanup guards the full consumed execution nonce when a known lane is reused", async () => {
  const p = await adapter().prepare(input),
    op = p.quote.userOps[1]!,
    old = BigInt(op.userOp.nonce);
  op.userOp.nonce = (old + 1n).toString();
  p.quote.userOps[2]!.userOp.callData =
    p.quote.userOps[2]!.userOp.callData.replaceAll(
      (old + 1n).toString(16).padStart(64, "0"),
      (old + 2n).toString(16).padStart(64, "0"),
    );
  reroot(p.quote);
  assert.doesNotThrow(() => validatePreparedPermitFunding(p));
});

test("an uncertain transport does not strand the immutable signed permit: exact retry retransmits saved bytes", async () => {
  const signer = privateKeyToAccount(("0x" + "11".repeat(32)) as Hex),
    original = await adapter().prepare(input);
  const p = JSON.parse(
    JSON.stringify(original)
      .replaceAll(
        input.owner.slice(2).toLowerCase(),
        signer.address.slice(2).toLowerCase(),
      )
      .replaceAll(
        fixture.quote.quote.paymentInfo.eoa.slice(2),
        signer.address.slice(2),
      ),
  );
  p.owner = signer.address;
  p.refundOwner = signer.address;
  p.quote.paymentInfo.eoa = signer.address;
  reroot(p.quote);
  const domain = {
      name: "USD Coin",
      version: "2",
      chainId: 43114,
      verifyingContract: p.token as Address,
    },
    types = {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    } as const;
  const sig = parseSignature(
    await signer.signTypedData({
      domain,
      types,
      primaryType: "Permit",
      message: permitMessage(p),
    }),
  );
  const signature =
    "0x177eee02" +
    encodeAbiParameters(
      [
        { type: "address" },
        { type: "address" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "bytes32" },
        { type: "bytes32" },
      ],
      [
        p.token,
        p.companion,
        "0xbbea200329a938bc3438984a49cb0732e66d66d7bd59c127abacc1710e77f7b3",
        keccak256(
          new TextEncoder().encode(
            "Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)",
          ),
        ),
        BigInt(p.maximumSourceDebitAtoms),
        43114n,
        0n,
        sig.v!,
        sig.r,
        sig.s,
      ],
    ).slice(2);
  const signedQuote = { ...p.quote, signature },
    rows = new Map<string, string>();
  let attempts = 0;
  const gateway = new BiconomySourceFunding({
    apiKey: "own-key",
    coordination: new OperationCoordinator(
      {
        bind: async (key, binding, _expires, exclusive) => {
          const old = rows.get(key);
          if (old) return !exclusive && old === binding;
          rows.set(key, binding);
          return true;
        },
      },
      "ab".repeat(32),
    ),
    dependencies: {
      quote: async () => {
        throw Error("unexpected");
      },
      execute: async (payload) => {
        assert.deepEqual(payload, signedQuote);
        attempts++;
        if (attempts === 1)
          throw Error("Response lost before acceptance was known");
        return { hash: p.quote.hash };
      },
      explorer: async () => ({}),
      chainReceipt: async () => null,
    },
  });
  await assert.rejects(gateway.submit({ prepared: p, signedQuote }));
  assert.equal(
    await gateway.submit({ prepared: p, signedQuote }),
    p.quote.hash,
  );
  assert.equal(attempts, 2);
  // Even a valid permit signature over the same root cannot replace the first exact provider payload.
  const changed = structuredClone(p);
  changed.quote.commitment = "0x" + "22".repeat(65);
  await assert.rejects(
    gateway.submit({
      prepared: changed,
      signedQuote: { ...changed.quote, signature },
    }),
  );
  assert.equal(attempts, 2);
});

test("refund status requires a genuine bounded companion return to the original owner", async () => {
  const p = await adapter().prepare(input),
    receipts = evidence(p),
    main = receipts[1]!,
    cleanup = receipts[2]!;
  // Synthetic failed-execution receipt set: the observed source principal is returned,
  // and no Aurora transfer is claimed. A provider REFUNDED label alone is insufficient.
  main.logs.splice(1, 1);
  const event = main.logs.at(-1)!;
  event.data = encodeAbiParameters(
    [
      { type: "uint256" },
      { type: "bool" },
      { type: "uint256" },
      { type: "uint256" },
    ],
    [BigInt(p.quote.userOps[1]!.userOp.nonce), false, 1n, 1n],
  );
  cleanup.logs.unshift({
    address: p.token,
    topics: encodeEventTopics({
      abi: erc20Abi,
      eventName: "Transfer",
      args: { from: p.companion as Address, to: p.owner as Address },
    }),
    data: encodeAbiParameters(
      [{ type: "uint256" }],
      [BigInt(p.principalAtoms)],
    ),
    logIndex: 0,
  });
  const explorer = {
    userOps: p.quote.userOps.map((o, i) => ({
      ...o,
      executionData: receipts[i].transactionHash,
      executionStatus: "MINED_SUCCESS",
    })),
  };
  const gateway = adapter({
    explorer: async () => explorer,
    chainReceipt: async (hash: string) =>
      receipts.find((r: any) => r.transactionHash === hash) ?? null,
  });
  const result = await gateway.receipt({
    prepared: p,
    quoteHash: p.quote.hash,
  });
  assert.equal(result.status, "refunded");
  assert.equal(result.refundAtoms, p.principalAtoms);
  assert.equal(result.success, false);
  assert.equal(result.cleanupComplete, true);
  cleanup.logs.shift();
  const unproven = await gateway.receipt({
    prepared: p,
    quoteHash: p.quote.hash,
  });
  assert.notEqual(unproven.status, "refunded");
  assert.equal(unproven.success, false);
});
