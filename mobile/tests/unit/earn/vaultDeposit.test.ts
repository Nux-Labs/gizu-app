import { parseVaultDescriptor } from "@/domain/earn/vaults";
import { parseDepositSnapshot } from "@/domain/earn/depositJourney";
import { gasVaultDepositSnapshot, vaultDepositSnapshot } from "../../support/vaultDeposit";
import type { EarnChainId } from "@/domain/earn/vaults";

test.each([1, 143, 4663, 8453, 42161, 43114] as EarnChainId[])(
  "registered deposit on %s separates native gas and underlying units",
  (chain) => {
    const raw = vaultDepositSnapshot(chain);
    const parsed = parseDepositSnapshot(raw, { walletId: raw.walletId });
    expect(parsed.version).toBe(3);
    expect(parsed.profileId).toBe(raw.descriptor.vaultId);
    expect(parsed.gasAsset).toEqual(raw.gasAsset);
    expect(parsed.review?.deposit.minimumAssetsAtoms).toBe(raw.review.deposit.minimumAssetsAtoms);
    expect(parsed.review?.deposit.assetCostAtoms).toBe("200000");
    expect(parsed.distribution?.weightsBps).toEqual([4300, 5700]);
  },
);
test("v3 identity mismatch and missing fee conversion budget cannot pass review", () => {
  const raw = vaultDepositSnapshot();
  const owner = { walletId: raw.walletId };
  expect(() =>
    parseDepositSnapshot(
      { ...raw, vault: { ...raw.vault, descriptorHash: `0x${"ff".repeat(32)}` } },
      owner,
    ),
  ).toThrow();
  expect(() => parseDepositSnapshot({ ...raw, version: 1 }, owner)).toThrow();
  expect(() =>
    parseDepositSnapshot(
      {
        ...raw,
        review: {
          ...raw.review,
          deposits: raw.review.deposits.map(({ assetCostAtoms: _cost, ...d }) => d),
        },
      },
      owner,
    ),
  ).toThrow();
});

test("NEP245 identifiers preserve the token ID case while validating the NEAR account", () => {
  const descriptor = vaultDepositSnapshot(143).descriptor;
  const assetId = "nep245:v2_1.omni.hot.tg:143_2dmLwYWkCQKyTjeUPAsGJuiVLbFx";
  expect(
    parseVaultDescriptor({ ...descriptor, asset: { ...descriptor.asset, assetId } }).asset.assetId,
  ).toBe(assetId);
  for (const invalid of [
    "nep245:V2_1.omni.hot.tg:143_2dmLw",
    "nep245:v2_1.omni.hot.tg:",
    "nep141:Token.near",
  ])
    expect(() =>
      parseVaultDescriptor({ ...descriptor, asset: { ...descriptor.asset, assetId: invalid } }),
    ).toThrow();
});

test("signed public runtime attestation survives parsing without a per-vault native identity", () => {
  const descriptor = vaultDepositSnapshot().descriptor;
  const runtime = {
    codeHash: `0x${"a".repeat(64)}`,
    implementation: {
      kind: "eip1967" as const,
      address: `0x${"5".repeat(40)}`,
      codeHash: `0x${"b".repeat(64)}`,
    },
  };
  expect(parseVaultDescriptor({ ...descriptor, runtime })).toMatchObject({ runtime });
  for (const invalid of [
    { codeHash: `0x${"0".repeat(64)}` },
    { ...runtime, implementation: { ...runtime.implementation, kind: "custom-code" } },
    { ...runtime, implementation: { ...runtime.implementation, address: descriptor.address } },
  ])
    expect(() => parseVaultDescriptor({ ...descriptor, runtime: invalid })).toThrow();
});

test("automatic gas suballocation preserves frozen weights across source partitions and units", () => {
  const raw = gasVaultDepositSnapshot();
  const result = parseDepositSnapshot(raw, { walletId: raw.walletId });
  expect(result.review).toMatchObject({ gasReserve: raw.review.gasReserve });
  expect(result.review?.sources[0]?.allocations?.[0]?.minimumOutputAtoms).toBe("0");
  expect(result.review?.sources[0]?.allocations?.[0]?.sublegs?.[0]?.minimumOutputAtoms).toBe(
    "1000000000000000",
  );
  expect(result.review?.deposit.minimumAssetsAtoms).toBe(raw.review.deposit.minimumAssetsAtoms);
});
test("gas-only slices need an exact saved split, no arbitrary zero underlying or gas-unit summing", () => {
  const raw = gasVaultDepositSnapshot();
  const owner = { walletId: raw.walletId };
  const changed = structuredClone(raw);
  changed.review.sources[0]!.allocations[0]!.sublegs[0]!.inputAtoms = "4301";
  expect(() => parseDepositSnapshot(changed, owner)).toThrow();
  const missing = { ...raw, review: { ...raw.review, gasReserve: undefined } };
  expect(() => parseDepositSnapshot(missing, owner)).toThrow();
});
