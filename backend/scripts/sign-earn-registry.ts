import { constants } from "node:fs";
import { open, readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { privateKeyToAccount } from "viem/accounts";
import {
  canonicalJson,
  canonicalRegistryBody,
  earnRegistryBodySchema,
  registryMessage,
  type EarnRegistryBodyV1,
} from "../src/domain/earn-vaults.ts";

/** Operator-only: the API never imports a signing key or invokes this function. */
export async function signEarnRegistry(
  candidate: EarnRegistryBodyV1,
  keyFile: string,
) {
  const body = canonicalRegistryBody(earnRegistryBodySchema.parse(candidate));
  const handle = await open(keyFile, constants.O_RDONLY | constants.O_NOFOLLOW);
  let key: string;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 128 || (stat.mode & 0o077) !== 0)
      throw new Error("Registry key file must be private (0600)");
    key = (await handle.readFile("utf8")).trim();
  } finally {
    await handle.close();
  }
  if (!/^0x[0-9a-f]{64}$/i.test(key))
    throw new Error("Invalid registry key file");
  const account = privateKeyToAccount(key as `0x${string}`);
  const signature = await account.signMessage({
    message: registryMessage(body),
  });
  return { body, signature };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [, , candidateFile, keyFile, outputFile] = process.argv;
  if (!candidateFile || !keyFile || !outputFile || process.argv.length !== 5) {
    console.error(
      "Usage: node --experimental-transform-types scripts/sign-earn-registry.ts candidate.json private-key-file output.json",
    );
    process.exitCode = 1;
  } else {
    try {
      const text = await readFile(candidateFile, "utf8");
      if (Buffer.byteLength(text) > 1048576)
        throw new Error("Candidate too large");
      const signed = await signEarnRegistry(
        earnRegistryBodySchema.parse(JSON.parse(text)),
        keyFile,
      );
      await writeFile(outputFile, `${canonicalJson(signed)}\n`, {
        flag: "wx",
        mode: 0o644,
      });
    } catch {
      console.error("EARN_REGISTRY_SIGN_FAILED");
      process.exitCode = 1;
    }
  }
}
