import { privateDepositReviewText } from "@/features/earn/PrivateDepositReview";

test("the review separates the two wallets, vault deposit and ETH shortfall", () => {
  const row = {
    status: "ready",
    available: "12345678",
    holdAtoms: "990000",
    investAtoms: "8990000",
    vaultAtoms: "8940000",
    depositGasWei: "100000000000000",
    reserveWei: "200000000000000",
    additionalEthWei: "1",
    holdFeeBps: 2,
    investFeeBps: 3,
  };
  const text = privateDepositReviewText(row);
  for (const part of [
    "12.345678",
    "0.99 USDC to hold",
    "8.99 USDC to invest",
    "8.94 USDC",
    "0.0001 ETH",
    "0.0002 ETH",
    "0.000000000000000001",
    "2 bps",
    "3 bps",
  ])
    expect(text).toContain(part);
  const unavailable = privateDepositReviewText({ ...row, status: "gasUnavailable" });
  expect(unavailable).toContain("8.99 USDC to invest");
  expect(unavailable).not.toContain("8.94");
  expect(privateDepositReviewText({ status: "pending" })).toContain("unresolved");
  expect(privateDepositReviewText({ status: "expired" })).not.toContain("USDC");
});
