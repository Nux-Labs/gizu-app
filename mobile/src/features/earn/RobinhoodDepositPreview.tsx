import { useEffect, useRef, useState } from "react";
import { TextInput } from "react-native";
import { Button } from "@/components/atoms/Button";
import { Typography } from "@/components/atoms/Typography";
import { Screen } from "@/components/templates/Screen";
import { formatUsdc } from "@/domain/wallet/amounts";
import { BackAction } from "@/navigation/BackAction";
import { depositBudgetAtoms } from "./useDepositJourney";
import { privateDepositReviewText } from "./PrivateDepositReview";

type Review = (walletId: string, budget: string) => Promise<unknown>;
const unavailable = "A fresh Robinhood estimate is unavailable. Try again.";
const expired = "This estimate expired. Request a new preview.";

function describe(value: unknown) {
  const result = value as Record<string, unknown>;
  switch (result.status) {
    case "expired":
      return expired;
    case "tooSmall":
      return "At least one wallet allocation is below the bridge minimum. Try a larger budget.";
    case "insufficient":
    case "pending":
    case "recovery":
      return privateDepositReviewText(result);
    case "ready": {
      const rows = result.rows as Record<string, unknown>[];
      if (!Array.isArray(rows) || !rows.length || rows.length > 5) throw Error("Invalid split");
      const details = rows.map((row, i) => {
        const amount = (key: string) => formatUsdc(String(row[key]));
        // Match the per-wallet rounding in Android vaultApprovalBounds.
        const assets = BigInt(String(row.deposit)),
          fee = BigInt(String(row.fee)),
          reserve = BigInt(String(row.reserve));
        const minimum = assets - (fee + reserve + 3n) / 4n;
        const shares = (assets * 10n ** 27n) / BigInt(String(row.price));
        if (minimum <= 0n || shares <= 0n || shares > BigInt(String(row.shares)))
          throw Error("Invalid vault estimate");
        const feeCap = fee + (fee + 3n) / 4n;
        const reserveBound = (reserve * 3n) / 4n;
        return `Wallet ${i + 1}: ${amount("input")} USDC → estimated ${amount("estimated")} USDG after routing fees (${row.bps} bps). Vault deposit ${amount("deposit")} USDG, minimum ${formatUsdc(minimum.toString())} USDG. Vault gas cap ${formatUsdc(feeCap.toString())} USDG, withdrawal reserve ${formatUsdc(reserveBound.toString())} USDG.`;
      });
      return [
        `Estimated vault deposit: ${formatUsdc(String(result.totalDeposit))} USDG.`,
        ...details,
      ].join("\n\n");
    }
    default:
      return unavailable;
  }
}

export function RobinhoodDepositPreview({
  walletId,
  review,
}: {
  walletId: string;
  review: Review;
}) {
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const generation = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      generation.current++;
      clearTimeout(timer.current);
    },
    [],
  );
  const budget = depositBudgetAtoms(amount);
  async function preview() {
    if (!budget || !walletId) return;
    const attempt = ++generation.current;
    clearTimeout(timer.current);
    setBusy(true);
    setMessage("");
    try {
      const result = (await review(walletId, budget)) as Record<string, unknown>;
      if (generation.current !== attempt) return;
      const text = describe(result);
      if (result.status === "ready" || result.status === "insufficient") {
        const delay = Number(result.expiresAtMs) - Date.now();
        if (!Number.isFinite(delay) || delay <= 0) {
          setMessage(expired);
          return;
        }
        timer.current = setTimeout(() => {
          if (generation.current === attempt) setMessage(expired);
        }, delay);
      }
      setMessage(text);
    } catch {
      if (generation.current === attempt) setMessage(unavailable);
    } finally {
      if (generation.current === attempt) setBusy(false);
    }
  }
  return (
    <Screen>
      <BackAction fallback="Vaults" />
      <Typography variant="title">Steakhouse USDG deposit preview</Typography>
      <Typography>
        Enter a private USDC budget to see how much each investment wallet could deposit on
        Robinhood. This preview moves no funds.
      </Typography>
      <TextInput
        accessibilityLabel="USDC deposit amount"
        value={amount}
        onChangeText={(value) => {
          generation.current++;
          clearTimeout(timer.current);
          setMessage("");
          setBusy(false);
          setAmount(value);
        }}
        editable={!busy}
        keyboardType="decimal-pad"
        placeholder="USDC amount"
        className="min-h-14 rounded-xl bg-well px-4 py-3 text-text"
      />
      <Button
        label="Preview deposit"
        disabled={!budget || !walletId || busy}
        loading={busy}
        onPress={() => void preview()}
      />
      {message && <Typography accessibilityLiveRegion="polite">{message}</Typography>}
    </Screen>
  );
}
