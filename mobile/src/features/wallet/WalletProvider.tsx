import { useMainnetWallet } from "./MainnetWalletProvider";
import { formatUsdc } from "@/domain/wallet/amounts";
import { portfolioUsdcBalance, portfolioPublicUsdcAtoms } from "@/domain/wallet/portfolioValue";
/** Shared funding view; mainnet balances have the native portfolio provider as their owner. */
export function useFundingWallet() {
  const mainnet = useMainnetWallet();
  const observed = mainnet.snapshot ? portfolioUsdcBalance(mainnet.snapshot) : null;
  const publicAtoms =
    mainnet.snapshot && !mainnet.error ? portfolioPublicUsdcAtoms(mainnet.snapshot) : null;
  const reviewPublic = mainnet.snapshot?.fundingSources
    ? publicAtoms
    : (observed?.publicAtoms ?? null);
  const reviewAtoms =
    observed && reviewPublic !== null
      ? (BigInt(reviewPublic) + BigInt(observed.privateAtoms)).toString()
      : null;
  return {
    session: mainnet.session,
    balance: publicAtoms !== null ? formatUsdc(publicAtoms) : null,
    depositBalance: observed
      ? {
          balance: reviewAtoms === null ? null : formatUsdc(reviewAtoms),
          breakdown:
            reviewPublic !== null
              ? {
                  privateBalance: formatUsdc(observed.privateAtoms),
                  publicBalance: formatUsdc(reviewPublic),
                }
              : null,
        }
      : null,
    loading: mainnet.loading && mainnet.snapshot === null,
    refreshing: mainnet.loading,
    error: Boolean(mainnet.error) && mainnet.snapshot === null,
    refresh: mainnet.refresh,
    refreshAfterAction: mainnet.refreshAfterAction,
  };
}
