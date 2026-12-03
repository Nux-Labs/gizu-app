import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withPinnedFork } from "../../../src/adapters/earn/fork-simulation.ts";

test("spawned forks leave RPC capacity for live nonce reads instead of requesting 1000CU/s each", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "gizu-fork-budget-"));
  const executable = join(scratch, "record-anvil.sh");
  const recorded = join(scratch, "arguments.bin");
  await writeFile(
    executable,
    // Record argv without a second JS runtime. This test checks spawn arguments,
    // not startup latency, so it uses the normal production timeout below.
    `#!/bin/sh\nprintf '%s\\0' "$@" > '${recorded.replaceAll("'", "'\\''")}'\n`,
    { mode: 0o700 },
  );
  try {
    await assert.rejects(
      withPinnedFork(
        {
          rpcUrl: "http://127.0.0.1:1",
          anvilPath: executable,
          block: {
            number: 10n,
            hash: "0x" + "a".repeat(64),
            timestamp: 1000n,
            baseFeePerGas: 1n,
            gasUsed: 1n,
            gasLimit: 2n,
          },
        },
        async () => {
          throw new Error("Recorder cannot simulate or submit");
        },
      ),
    );
    const args = (await readFile(recorded, "utf8")).split("\0").slice(0, -1);
    assert.equal(args[args.indexOf("--compute-units-per-second") + 1], "150");
    assert.equal(args[args.indexOf("--host") + 1], "127.0.0.1");
    assert.equal(args[args.indexOf("--accounts") + 1], "0");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
