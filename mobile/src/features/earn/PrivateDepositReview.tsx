import { useEffect, useState } from "react";
import { Button } from "@/components/atoms/Button";
import { Typography } from "@/components/atoms/Typography";
import { formatUsdc, formatMon } from "@/domain/wallet/amounts";

type Props = {
  walletId: string;
  budget: string | null;
  review: (walletId: string, budget: string) => Promise<unknown>;
};

export function privateDepositReviewText(value: unknown) {
  const result = value as Record<string, unknown>;
  const amount = (key: string) => formatUsdc(String(result[key]));
  const eth = (key: string) => formatMon(String(result[key]));
  const available =
    result.available == null ? "" : `Available private USDC: ${amount("available")}.\n`;
  switch (result.status) {
    case "ready":
    case "gasUnavailable": {
      const legs = `Estimated Ethereum payouts: ${amount("holdAtoms")} USDC to hold and ${amount("investAtoms")} USDC to invest.\nProvider fees included in those estimates: ${result.holdFeeBps} bps (hold), ${result.investFeeBps} bps (invest).`;
      return (
        available +
        legs +
        (result.status === "ready"
          ? `\nEstimated vault deposit: ${amount("vaultAtoms")} USDC after retaining 0.05 USDC.\nDeposit gas budget: ${eth("depositGasWei")} ETH. Withdrawal reserve: ${eth("reserveWei")} ETH. Additional ETH needed in the investment wallet: ${eth("additionalEthWei")}.`
          : "\nVault and ETH estimates unavailable. Gas estimation requires an unused investment wallet and a successful simulation.")
      );
    }
    case "insufficient":
      return available + "Enter a budget within your available balance.";
    case "tooSmall":
      return available + "This budget is too small for both payouts and the 0.05 USDC reserve.";
    case "routeUnavailable":
      return (
        available + "A verified quote for both Ethereum payouts is unavailable. Try again later."
      );
    case "expired":
      return "This estimate expired. Refresh the review.";
    case "recovery":
      return "Use the original wallet to review private funding.";
    case "cycleUnavailable":
      return "This review requires an available two-wallet Ethereum Earn cycle.";
    case "pending":
      return "Available funds cannot be confirmed while wallet activity is unresolved.";
    default:
      throw Error("Invalid review");
  }
}

export function PrivateDepositReview({ walletId, budget, review }: Props) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [expires, setExpires] = useState(0);
  useEffect(() => {
    if (!expires) return;
    const timer = setTimeout(
      () => setMessage("This estimate expired. Refresh the review."),
      Math.max(0, expires - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [expires]);
  async function refresh() {
    if (!budget || busy) return;
    setBusy(true);
    setMessage("");
    setExpires(0);
    try {
      const result = await review(walletId, budget);
      const expiry = Number((result as { expiresAtMs?: number }).expiresAtMs ?? 0);
      setMessage(
        expiry && expiry <= Date.now()
          ? "This estimate expired. Refresh the review."
          : privateDepositReviewText(result),
      );
      setExpires(expiry);
    } catch {
      setMessage("Could not verify the private funding estimate. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button
        label="Review private USDC funding"
        disabled={busy || !walletId || !budget}
        loading={busy}
        onPress={() => void refresh()}
      />
      {!!message && <Typography accessibilityRole="alert">{message}</Typography>}
    </>
  );
}
