import { useEffect, useState } from "react";
import { decodeEarnWalletState } from "@/services/wallet/earnWallets";
import type { EarnIntent } from "@/domain/earn/types";
import { Button } from "@/components/atoms/Button";
import { Typography } from "@/components/atoms/Typography";
import { formatUsdc, formatMon } from "@/domain/wallet/amounts";

export type FundedDeposit = { intent: EarnIntent; received: string };
type Props = {
  onContinue: (deposit: FundedDeposit) => void;
  walletId: string;
  budget: string | null;
  funding?: {
    load(walletId: string): Promise<unknown>;
    advance(walletId: string, budget: string, id: string, slot: number): Promise<unknown>;
  };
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

const legLabels = {
  unsigned: "Awaiting approval",
  submissionUnknown: "Submission unconfirmed",
  pending: "Awaiting settlement",
  confirmed: "Confirmed",
};
type SavedFunding = {
  fundedIntent?: EarnIntent;
  investmentReceivedAtoms?: string;
  id: string;
  budget: string;
  slot: number;
  hold: keyof typeof legLabels;
  invest: keyof typeof legLabels;
};
export function parseFunding(value: unknown, walletId: string): SavedFunding | null {
  if (value === null) return null;
  const row = value as SavedFunding;
  if (
    !row ||
    typeof row.id !== "string" ||
    !/^private_[a-zA-Z0-9-]+$/.test(row.id) ||
    ![0, 1, 2].includes(row.slot) ||
    !Object.hasOwn(legLabels, row.hold) ||
    !Object.hasOwn(legLabels, row.invest)
  ) {
    throw Error("Invalid saved funding");
  }
  formatUsdc(row.budget);
  const { fundedIntent, investmentReceivedAtoms, ...progress } = row;
  if (!fundedIntent) return progress;
  const intent = decodeEarnWalletState(fundedIntent, { walletId }, "ethereum-usdc");
  if (
    row.slot !== 2 ||
    row.hold !== "confirmed" ||
    row.invest !== "confirmed" ||
    intent.status !== "prepared" ||
    intent.distribution ||
    !investmentReceivedAtoms ||
    investmentReceivedAtoms === "0"
  )
    throw Error("Invalid funded wallet");
  formatUsdc(investmentReceivedAtoms);
  return { ...progress, fundedIntent: intent, investmentReceivedAtoms };
}

export function PrivateDepositReview({ walletId, budget, review, funding, onContinue }: Props) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [saved, setSaved] = useState<SavedFunding | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [ready, setReady] = useState(false);
  const [expires, setExpires] = useState(0);
  const [reviewedBudget, setReviewedBudget] = useState<string | null>(null);
  async function advance() {
    if (!funding || busy || !loaded) return;
    const input = saved?.budget ?? budget;
    if (!input || (!saved && (!ready || reviewedBudget !== budget || expires <= Date.now())))
      return;
    setBusy(true);
    setMessage("");
    setReady(false);
    setExpires(0);
    try {
      setSaved(
        parseFunding(
          await funding.advance(walletId, input, saved?.id ?? "", saved?.slot ?? 0),
          walletId,
        ),
      );
    } catch {
      setMessage("Funding stopped. Check the saved payout before continuing.");
      try {
        setSaved(parseFunding(await funding.load(walletId), walletId));
      } catch {
        setLoaded(false);
      }
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    let live = true;
    if (funding && walletId)
      void funding
        .load(walletId)
        .then((value) => parseFunding(value, walletId))
        .then((row) => {
          if (live) {
            setSaved(row);
            setLoaded(true);
          }
        })
        .catch(() => {
          if (live) setMessage("Could not read saved funding. Reopen Earn to retry.");
        });
    return () => {
      live = false;
    };
  }, [funding, walletId]);
  useEffect(() => {
    if (!expires) return;
    const timer = setTimeout(
      () => {
        setReady(false);
        setMessage("This estimate expired. Refresh the review.");
      },
      Math.max(0, expires - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [expires]);
  async function refresh() {
    if (!budget || busy) return;
    setReviewedBudget(budget);
    setBusy(true);
    setReady(false);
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
      setReady((result as { status?: string }).status === "ready" && expiry > Date.now());
      setExpires(expiry);
    } catch {
      setMessage("Could not verify the private funding estimate. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {!saved && (
        <Button
          label="Review private USDC funding"
          disabled={busy || !walletId || !budget}
          loading={busy}
          onPress={() => void refresh()}
        />
      )}
      {saved && (
        <Typography>{`Funding ${formatUsdc(saved.budget)} USDC. Hold payout: ${legLabels[saved.hold]}. Investment payout: ${legLabels[saved.invest]}.`}</Typography>
      )}
      {saved?.fundedIntent && (
        <>
          <Typography>
            Investment wallet received {formatUsdc(saved.investmentReceivedAtoms!)} USDC.
          </Typography>
          <Button
            label="Continue to vault deposit"
            onPress={() =>
              onContinue({ intent: saved.fundedIntent!, received: saved.investmentReceivedAtoms! })
            }
          />
        </>
      )}
      {funding && loaded && ((ready && reviewedBudget === budget) || (saved && saved.slot < 2)) && (
        <Button
          label={
            saved && saved[saved.slot === 0 ? "hold" : "invest"] !== "unsigned"
              ? "Resume saved payout"
              : saved?.slot === 1
                ? "Review and approve investment payout"
                : "Review and approve hold payout"
          }
          disabled={busy}
          onPress={() => void advance()}
        />
      )}
      {!!message && (saved || reviewedBudget === budget) && (
        <Typography accessibilityRole="alert">{message}</Typography>
      )}
    </>
  );
}
