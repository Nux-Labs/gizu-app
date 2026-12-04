import { useCallback, useEffect, useRef, useState } from "react";
import { useOptionalMainnetWallet } from "@/features/wallet/MainnetWalletProvider";
import { View } from "react-native";
import { Button } from "@/components/atoms/Button";
import { Typography } from "@/components/atoms/Typography";
import { formatMon, formatUsdc } from "@/domain/wallet/amounts";
import type { StoredSignerContract } from "@/domain/wallet/storedSigner";

type ReturnMethod = NonNullable<StoredSignerContract["returnRedeemedUSDC"]>;
type ReturnStage =
  "ready" | "signed" | "pending" | "conflict" | "awaitingSettlement" | "credited" | "reverted";
type Progress = { stage: ReturnStage; eth?: string; credit?: string; retryable: boolean };

function parse(value: unknown): Progress {
  if (!value || typeof value !== "object" || !("stage" in value))
    throw new Error("Invalid saved return.");
  const stage = value.stage;
  if (
    stage !== "ready" &&
    stage !== "signed" &&
    stage !== "pending" &&
    stage !== "conflict" &&
    stage !== "awaitingSettlement" &&
    stage !== "credited" &&
    stage !== "reverted"
  )
    throw new Error("Unknown return status.");
  function atoms(amount: unknown): string {
    if (typeof amount !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(amount))
      throw new Error("Invalid saved return amount.");
    return amount;
  }
  return {
    stage,
    retryable: "retryable" in value && value.retryable === true,
    eth: "ethWei" in value ? atoms(value.ethWei) : undefined,
    credit: stage === "credited" ? atoms("creditAtoms" in value && value.creditAtoms) : undefined,
  };
}

export function RedeemedUsdcReturn({
  walletId,
  redemption,
  method,
}: {
  walletId: string;
  redemption: string;
  method: ReturnMethod;
}) {
  const [progress, setProgress] = useState<Progress | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const refreshPortfolio = useOptionalMainnetWallet()?.refreshAfterAction;
  const live = useRef(false),
    occupied = useRef(false);
  const perform = useCallback(
    async (action: Parameters<ReturnMethod>[2]) => {
      if (occupied.current) return;
      occupied.current = true;
      setBusy(true);
      setError("");
      try {
        const result = parse(await method(walletId, redemption, action));
        if (live.current) {
          setProgress(result);
          if (action !== "load" && result.stage === "credited") void refreshPortfolio?.();
        }
      } catch {
        // Submission may already have reached Ethereum. Re-read the journal before offering an action.
        let recovered: Progress | null = null;
        if (action !== "load") {
          try {
            recovered = parse(await method(walletId, redemption, "load"));
          } catch {}
        }
        if (live.current) {
          setProgress(recovered);
          if (
            action === "start" &&
            (recovered?.stage === "ready" || recovered?.stage === "reverted")
          ) {
            setError(
              "A fresh return quote and approval are required. Your USDC is still in the investment wallet.",
            );
          } else if (recovered?.stage === "awaitingSettlement") {
            setError("Private credit is still unverified. Check again using the saved return.");
          } else {
            setError(
              "Could not finish the return check. Review the saved progress before continuing.",
            );
          }
        }
      } finally {
        occupied.current = false;
        if (live.current) setBusy(false);
      }
    },
    [walletId, redemption, method, refreshPortfolio],
  );
  useEffect(() => {
    live.current = true;
    let active = true;
    void Promise.resolve().then(() => {
      if (active) return perform("load");
    });
    return () => {
      active = false;
      live.current = false;
    };
  }, [perform]);
  const stage = progress?.stage;
  return (
    <View className="gap-2">
      <Typography variant="row">Return to private balance</Typography>
      {(stage === "ready" || stage === "reverted") && (
        <>
          {stage === "reverted" && (
            <Typography>
              The Ethereum transfer reverted. Review a fresh quote to try again.
            </Typography>
          )}
          <Button
            label="Return USDC to private balance"
            disabled={busy}
            onPress={() => void perform("start")}
          />
        </>
      )}
      {stage === "signed" && (
        <Typography>
          {progress?.retryable
            ? "A signed USDC return is saved on this iPhone."
            : "The return quote expired. Check the saved transfer for confirmation."}
        </Typography>
      )}
      {stage === "pending" && <Typography>USDC return pending on Ethereum.</Typography>}
      {stage === "conflict" && (
        <Typography>
          The wallet nonce has changed. Check the saved transaction for confirmation.
        </Typography>
      )}
      {stage === "awaitingSettlement" && <Typography>Waiting for private credit</Typography>}
      {stage === "credited" && progress?.credit && (
        <Typography>Private balance credited · {formatUsdc(progress.credit)} USDC</Typography>
      )}
      {progress?.eth && (
        <Typography>ETH remaining after the return · {formatMon(progress.eth)} ETH</Typography>
      )}
      {stage === "signed" && progress?.retryable && (
        <Button label="Retry saved return" disabled={busy} onPress={() => void perform("retry")} />
      )}
      {stage !== "credited" && stage !== "ready" && stage !== "reverted" && (
        <Button
          label={stage === "awaitingSettlement" ? "Check private credit" : "Check saved return"}
          disabled={busy}
          onPress={() => void perform(stage ? "check" : "load")}
        />
      )}
      {!!error && <Typography accessibilityRole="alert">{error}</Typography>}
    </View>
  );
}
