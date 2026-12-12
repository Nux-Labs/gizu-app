import { useEffect, useState, useSyncExternalStore } from "react";
import { useSession } from "@/application/SessionProvider";
import { demoStrategies } from "@/services/demo/strategies";
import { swapDemo } from "@/features/swap/demo/swapDemo";

export function useStrategies() {
  const { session } = useSession();
  const owner =
    session && session.kind !== "demo"
      ? (session.walletId ?? session.address)
      : (session?.accountId ?? "presentation");
  useSyncExternalStore(demoStrategies.subscribe, demoStrategies.version);
  useSyncExternalStore(swapDemo.subscribe, swapDemo.version);
  useEffect(() => {
    swapDemo.bindWallet(owner);
  }, [owner]);
  return { owner, service: demoStrategies, account: demoStrategies.account(owner) };
}
export function useStrategyAction() {
  const [error, setError] = useState("");
  return {
    error,
    clear: () => setError(""),
    run: (action: () => void) => {
      try {
        setError("");
        action();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Couldn’t complete this action.");
      }
    },
  };
}
