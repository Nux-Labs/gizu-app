import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createPublicClient, http, parseAbi, type Address } from "viem";
import { earnExecutionChain } from "../src/adapters/earn/execution-policy.ts";
import {
  executionQualificationInputSchema,
  qualifyExecutionPolicy,
  implementationSlot,
} from "../src/adapters/earn/qualification.ts";

/** Read-only provider/provenance preflight. Passing RPC/code checks is not a
 * release qualification: controlled fork + gas acceptance are mandatory too. */
export async function inspectExecutionCandidate(
  candidate: unknown,
  rpcUrl?: string,
) {
  const input = executionQualificationInputSchema.parse(candidate);
  const client = createPublicClient({
    chain: earnExecutionChain(input.chainId),
    transport: http(rpcUrl, { timeout: 10000, retryCount: 0 }),
  });
  return qualifyExecutionPolicy(input, {
    chainId: () => client.getChainId(),
    factoryContains: (address, functionName, vault, blockNumber) =>
      client.readContract({
        address: address as Address,
        abi: parseAbi([
          "function isMetaMorpho(address) view returns(bool)",
          "function isVaultV2(address) view returns(bool)",
        ]),
        functionName,
        args: [vault as Address],
        blockNumber,
      }),
    vaultRuntime: {
      block: async (number) => {
        const b = await client.getBlock(
          number === undefined
            ? { blockTag: "finalized" }
            : { blockNumber: number },
        );
        return { number: b.number, hash: b.hash };
      },
      code: async (address, blockNumber) =>
        (await client.getCode({ address: address as Address, blockNumber })) ??
        "0x",
      slot: async (address, blockNumber) => {
        const result = await client.getStorageAt({
          address: address as Address,
          slot: implementationSlot,
          blockNumber,
        });
        if (!result) throw new Error("Storage proof unavailable");
        return result;
      },
    },
    runtimeCode: async (address) =>
      (await client.getCode({ address: address as Address })) ?? "0x",
  });
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [, , inputPath, outputPath] = process.argv;
  try {
    if (!inputPath || !outputPath || process.argv.length !== 4)
      throw new Error("Arguments");
    const text = await readFile(inputPath, "utf8");
    if (Buffer.byteLength(text) > 262144) throw new Error("Input too large");
    const inputs: unknown = JSON.parse(text);
    if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > 18)
      throw new Error("Input count");
    const reports = [];
    for (const input of inputs)
      reports.push(await inspectExecutionCandidate(input));
    await writeFile(
      outputPath,
      `${JSON.stringify({ version: 1, reports }, null, 2)}\n`,
      { flag: "wx" },
    );
    if (reports.some((report) => !report.qualified)) process.exitCode = 2;
  } catch {
    console.error("EARN_QUALIFICATION_FAILED");
    process.exitCode = 1;
  }
}
