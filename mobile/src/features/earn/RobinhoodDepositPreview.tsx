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

type Funding = {
  id: string;
  slot: number;
  statuses: string[];
  depositSlot?: number;
  depositPending?: boolean;
  depositFailed?: boolean;
};
function fundingState(value: unknown): Funding | null {
  const row = value as { planId?: string; wallets?: unknown[]; funding?: Funding };
  if (!row.planId || !row.wallets?.length) return null;
  const state = row.funding ?? {
    id: row.planId,
    slot: 0,
    statuses: row.wallets.map(() => "unsigned"),
  };
  if (
    state.id !== row.planId ||
    !Array.isArray(state.statuses) ||
    state.statuses.length !== row.wallets.length ||
    state.statuses.some((status, i) =>
      i < state.slot
        ? status !== "confirmed"
        : i > state.slot
          ? status !== "unsigned"
          : !["unsigned", "submissionUnknown", "pending"].includes(status),
    ) ||
    (state.depositSlot !== undefined &&
      (!Number.isInteger(state.depositSlot) ||
        state.depositSlot < 0 ||
        state.depositSlot > state.statuses.length ||
        (state.slot < state.statuses.length && state.depositSlot !== 0))) ||
    !Number.isInteger(state.slot) ||
    state.slot < 0 ||
    state.slot > state.statuses.length
  )
    throw Error("Invalid funding state");
  return state;
}

function savedAllocationText(value: unknown) {
  const row = value as { budget?: string; wallets?: { address: string; amount: string }[] };
  if (!row.budget && !row.wallets) return "";
  if (!row.budget || !row.wallets?.length) throw Error("Invalid saved allocation");
  return [
    `Saved allocation · ${formatUsdc(row.budget)} USDC`,
    ...row.wallets.map((w, i) => `Wallet ${i + 1}: ${formatUsdc(w.amount)} USDC · ${w.address}`),
  ].join("\n");
}

export function RobinhoodDepositPreview({
  walletId,
  review,
  allocation,
}: {
  walletId: string;
  review: Review;
  allocation?: {
    load(id: string): Promise<unknown>;
    save(id: string, plan: string): Promise<unknown>;
    invest?(id: string, plan: string, slot: number): Promise<unknown>;
    advance?(id: string, plan: string, slot: number): Promise<unknown>;
  };
}) {
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [planId, setPlanId] = useState("");
  const [saved, setSaved] = useState<string | null>(null);
  const [funding, setFunding] = useState<Funding | null>(null);
  const [reload, setReload] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  useEffect(() => {
    if (!allocation || !walletId) return;
    let active = true;
    void allocation
      .load(walletId)
      .then((value) => {
        if (active) {
          setSaved(savedAllocationText(value));
          setFunding(fundingState(value));
          setLoadFailed(false);
        }
      })
      .catch(() => {
        if (active) setLoadFailed(true);
      });
    return () => {
      active = false;
    };
  }, [allocation, walletId, reload]);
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
    setPlanId("");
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
          if (generation.current === attempt) {
            setPlanId("");
            setMessage(expired);
          }
        }, delay);
      }
      if (result.status === "ready" && typeof result.planId === "string") setPlanId(result.planId);
      setMessage(text);
    } catch {
      if (generation.current === attempt) setMessage(unavailable);
    } finally {
      if (generation.current === attempt) setBusy(false);
    }
  }
  const delivered = funding && funding.slot === funding.statuses.length;
  const nextSlot = delivered ? (funding.depositSlot ?? 0) : (funding?.slot ?? 0);
  const nextAction = delivered ? allocation?.invest : allocation?.advance;
  const actionLabel = delivered
    ? nextSlot === funding.statuses.length
      ? "Finish confirmed deposit"
      : funding.depositPending
        ? `Check vault deposit for wallet ${nextSlot + 1}`
        : `Review vault deposit for wallet ${nextSlot + 1}`
    : funding?.statuses[nextSlot] === "unsigned"
      ? `Review funding for wallet ${nextSlot + 1}`
      : `Resume funding for wallet ${nextSlot + 1}`;
  async function advance() {
    if (!allocation || !nextAction || !funding) return;
    const attempt = ++generation.current;
    setBusy(true);
    try {
      const result = (await nextAction(walletId, funding.id, nextSlot)) as {
        invested?: boolean;
      } | null;
      const latest = await allocation.load(walletId);
      if (attempt === generation.current) {
        setFunding(fundingState(latest));
        setSaved(savedAllocationText(latest));
        setMessage(result?.invested ? "Vault deposits confirmed for all investment wallets." : "");
      }
    } catch {
      if (attempt === generation.current) {
        setMessage("Check saved progress before continuing.");
        setLoadFailed(true);
        setReload((n) => n + 1);
      }
    } finally {
      if (attempt === generation.current) setBusy(false);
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
          setPlanId("");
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
      {saved && <Typography selectable>{saved}</Typography>}
      {delivered && (
        <Typography>
          USDG delivery confirmed for every wallet. The vault deposit requires separate approval.
        </Typography>
      )}
      {funding?.depositFailed ? (
        <Typography accessibilityRole="alert">
          The vault transaction reverted. Check the wallet’s USDG balance.
        </Typography>
      ) : (
        funding &&
        nextAction && (
          <Button
            disabled={busy || loadFailed}
            label={actionLabel}
            onPress={() => void advance()}
          />
        )
      )}
      {loadFailed && (
        <Button label="Retry saved allocation" onPress={() => setReload((n) => n + 1)} />
      )}
      {allocation && planId && saved === "" && (
        <Button
          label="Save wallet allocation"
          disabled={busy}
          onPress={async () => {
            const attempt = ++generation.current;
            setBusy(true);
            try {
              const result = await allocation.save(walletId, planId);
              if (generation.current === attempt) {
                setSaved(savedAllocationText(result));
                setFunding(fundingState(result));
                setMessage(
                  allocation.advance
                    ? "Allocation saved."
                    : "Allocation saved. Funding this plan is not yet available on iOS.",
                );
              }
            } catch {
              if (generation.current === attempt) {
                setMessage("Check the saved allocation or request a fresh preview.");
                setReload((n) => n + 1);
              }
            } finally {
              if (generation.current === attempt) {
                setPlanId("");
                setBusy(false);
              }
            }
          }}
        />
      )}
      {message && <Typography accessibilityLiveRegion="polite">{message}</Typography>}
    </Screen>
  );
}
