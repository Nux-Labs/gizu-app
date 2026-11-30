import {
  createPublicClient,
  decodeAbiParameters,
  keccak256,
  erc20Abi,
  getAddress,
  http,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { toAccount } from "viem/accounts";
import { fundingChain } from "../pimlico/funding-chains.ts";
import { InfrastructureError } from "../../domain/errors/infrastructure-error.ts";
import { permitProtocol } from "./protocol.ts";
import type { BiconomyConfig, BiconomyDependencies } from "./source-funding.ts";
const source = fundingChain(43114);
const factory = "0x0000b1C08f1418dA76B5E99c1Bf5718486cf8c53";
const nonceAbi = parseAbi(["function nonces(address) view returns(uint256)"]);
/** SDK is used only for address-only instruction building and unsigned quotes.
 * Signing/fallback entry points are never called; execution sends native's exact bytes. */
export function biconomyRuntime(config: BiconomyConfig): BiconomyDependencies {
  const client = createPublicClient({
    chain: source.chain,
    transport: http(config.rpcUrl ?? source.rpcUrl, {
      timeout: 12000,
      retryCount: 0,
    }),
    cacheTime: 0,
  });
  const requireKey = () => {
    if (!config.apiKey?.trim())
      throw new InfrastructureError(
        503,
        "BICONOMY_UNCONFIGURED",
        "Avalanche source funding is not configured.",
      );
  };
  const provider = async (path: string, body?: object) => {
    requireKey();
    const response = await (config.fetcher ?? fetch)(
      `https://network.biconomy.io/v1/${path}`,
      {
        method: body ? "POST" : "GET",
        headers: {
          "content-type": "application/json",
          "x-api-key": config.apiKey!,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(20000),
        redirect: "error",
      },
    );
    if (!response.ok)
      throw new InfrastructureError(
        502,
        "BICONOMY_UNAVAILABLE",
        "The source provider is unavailable.",
      );
    const text = await response.text();
    if (text.length > 262144) throw Error("Source response too large");
    return JSON.parse(text);
  };
  return {
    quote: async (input) => {
      requireKey();
      if ((await client.getChainId()) !== 43114)
        throw Error("Source chain changed");
      const {
        toMultichainNexusAccount,
        createMeeClient,
        getMEEVersion,
        MEEVersion,
      } = await import("@biconomy/abstractjs");
      const refuse = async (): Promise<never> => {
        throw Error("The source gateway cannot sign for a wallet");
      };
      const owner = getAddress(input.owner),
        signer = toAccount({
          address: owner,
          sign: refuse,
          signMessage: refuse,
          signTransaction: refuse,
          signTypedData: refuse,
          signAuthorization: refuse,
        });
      const [held, code, nonce, decimals] = await Promise.all([
        client.readContract({
          address: source.token,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [owner],
        }),
        client.getCode({ address: owner }),
        client.readContract({
          address: source.token,
          abi: nonceAbi,
          functionName: "nonces",
          args: [owner],
        }),
        client.readContract({
          address: source.token,
          abi: erc20Abi,
          functionName: "decimals",
        }),
      ]);
      if (
        held < BigInt(input.amount) ||
        (code && code !== "0x") ||
        decimals !== 6
      )
        throw Error("Unsupported source state");
      const implementation =
        "0x0000B1c01cB3b5770D8806f0D214d50131a08a5B" as Address;
      const pins = [
        [
          implementation,
          "0x8c25e21a32de06cf23ab073c84a1cb7092d833bea0db39a6dbe6f6d2c4ac874f",
        ],
        [
          factory,
          "0x5c1339629ecfbfe0a927d53c43c1cfe9fae7dd5b72c9f1e37138ad6725fa8163",
        ],
        [
          "0x0000B1c0A80cb7DD166a15e7390b8A4Ced4500C6",
          "0x0f14a2afec4272695a2535ab79520d0acb6b2c3397a1e8e0cb0efd735a571f64",
        ],
        [
          "0x0000B1C0790E5a28293276C320d2B95D651dBaD6",
          "0x79891eb24093b0bee926418d046fd7c374efd968c471936e279d852050367dc4",
        ],
        [
          "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
          "0x8db5ff695839d655407cc8490bb7a5d82337a86a6b39c3f0258aa6c3b582fc58",
        ],
        [
          "0x00e13d60ac6d8DBC9786f77ef9F6696e8E2a075F",
          "0x54376d1426484eddd2c60a073bc098624f5be26cd68114064b94cd10c7949c75",
        ],
      ] as const;
      await Promise.all(
        pins.map(async ([address, digest]) => {
          const deployed = await client.getCode({ address });
          if (!deployed || keccak256(deployed) !== digest)
            throw Error("Source contract suite changed");
        }),
      );
      const initCode = permitProtocol.initCode
        .toLowerCase()
        .replaceAll(
          permitProtocol.owner.slice(2).toLowerCase(),
          owner.slice(2).toLowerCase(),
        );
      const [initData, salt] = decodeAbiParameters(
        [{ type: "bytes" }, { type: "bytes32" }],
        ("0x" + initCode.slice(50)) as Hex,
      );
      const [derived, actualImplementation, separator] = await Promise.all([
        client.readContract({
          address: factory,
          abi: parseAbi([
            "function computeAccountAddress(bytes,bytes32) view returns(address)",
          ]),
          functionName: "computeAccountAddress",
          args: [initData, salt],
        }),
        client.readContract({
          address: factory,
          abi: parseAbi([
            "function ACCOUNT_IMPLEMENTATION() view returns(address)",
          ]),
          functionName: "ACCOUNT_IMPLEMENTATION",
        }),
        client.readContract({
          address: source.token,
          abi: parseAbi(["function DOMAIN_SEPARATOR() view returns(bytes32)"]),
          functionName: "DOMAIN_SEPARATOR",
        }),
      ]);
      if (
        actualImplementation.toLowerCase() !== implementation.toLowerCase() ||
        separator !==
          "0xbbea200329a938bc3438984a49cb0732e66d66d7bd59c127abacc1710e77f7b3"
      )
        throw Error("Source permit domain or implementation changed");
      const companionCode = await client.getCode({ address: derived });
      if (companionCode && companionCode !== "0x") {
        const [storage, validatorOwner] = await Promise.all([
          client.getStorageAt({
            address: derived,
            slot: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
          }),
          client.readContract({
            address: "0x0000B1C0790E5a28293276C320d2B95D651dBaD6",
            abi: parseAbi(["function getOwner(address) view returns(address)"]),
            functionName: "getOwner",
            args: [derived],
          }),
        ]);
        if (
          keccak256(companionCode) !==
            "0x4469da6e1039b94adeb21375c3e56f552910d36f6603bab9199d3e052a9b492f" ||
          storage?.slice(-40).toLowerCase() !==
            implementation.slice(2).toLowerCase() ||
          validatorOwner.toLowerCase() !== owner.toLowerCase()
        )
          throw Error("Unsupported deployed source companion");
      }
      const account = await toMultichainNexusAccount({
        signer,
        chainConfigurations: [
          {
            chain: source.chain,
            transport: http(config.rpcUrl ?? source.rpcUrl, {
              timeout: 12000,
              retryCount: 0,
            }),
            version: getMEEVersion(MEEVersion.V2_2_3),
          },
        ],
      });
      if (
        account.deploymentOn(43114, true).address.toLowerCase() !==
        derived.toLowerCase()
      )
        throw Error("Source companion derivation changed");
      // Explicit own credential is mandatory: never use createMeeClient's demo default.
      const mee = await createMeeClient({
        account,
        apiKey: config.apiKey!,
        isDebugMode: false,
      });
      const instructions = await account.build({
        type: "transfer",
        data: {
          chainId: 43114,
          tokenAddress: source.token,
          amount: BigInt(input.amount),
          recipient: input.recipient,
          gasLimit: 100000n,
        },
      });
      const raw = await mee.getFusionQuote({
        trigger: {
          chainId: 43114,
          tokenAddress: source.token,
          amount: BigInt(input.amount),
        },
        instructions,
        feeToken: { chainId: 43114, address: source.token },
        cleanUps: [
          {
            chainId: 43114,
            tokenAddress: source.token,
            recipientAddress: owner,
          },
        ],
        upperBoundTimestamp:
          Math.floor((config.now ?? Date.now)() / 1000) + 600,
        simulation: { simulate: false },
      });
      const normalized = JSON.parse(
        JSON.stringify(raw, (_k, v) =>
          typeof v === "bigint" ? v.toString() : v,
        ),
      );
      if (BigInt(normalized.trigger.amount) > held)
        throw Error("Source debit exceeds held USDC");
      const latestNonce = await client.readContract({
        address: source.token,
        abi: nonceAbi,
        functionName: "nonces",
        args: [owner],
      });
      if (latestNonce !== nonce) throw Error("Permit nonce changed");
      return {
        companion: account.deploymentOn(43114, true).address,
        permitNonce: nonce.toString(),
        ...normalized,
      };
    },
    execute: (signed) => provider("exec", signed),
    explorer: (hash) => provider(`explorer/${hash}`),
    chainReceipt: async (hash) => {
      try {
        const receipt = await client.getTransactionReceipt({
          hash: hash as Hex,
        });
        const [canonical, finalized] = await Promise.all([
          client.getBlock({ blockNumber: receipt.blockNumber }),
          client.getBlock({ blockTag: "finalized" }),
        ]);
        if (
          canonical.hash.toLowerCase() !== receipt.blockHash.toLowerCase() ||
          finalized.number < receipt.blockNumber ||
          receipt.transactionHash.toLowerCase() !== hash.toLowerCase()
        )
          return null;
        return {
          transactionHash: receipt.transactionHash,
          blockHash: receipt.blockHash,
          blockNumber: receipt.blockNumber.toString(),
          status: receipt.status,
          logs: receipt.logs.map((l) => ({
            address: l.address,
            topics: [...l.topics],
            data: l.data,
            logIndex: l.logIndex,
          })),
        };
      } catch {
        return null;
      }
    },
  };
}
