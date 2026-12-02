import { useEffect, useState } from "react";
import type { Opportunity } from "@/domain/opportunities";
import { catalogEarnVault, catalogRegistration } from "@/domain/earn/catalog";
import type { RegisteredEarnVault } from "@/domain/earn/vaults";
import { getSignerCapabilities } from "@/services/wallet/nativeBridge";

export function useCatalogEarnVault(row?: Opportunity, openedJourney = false) {
  const [checked, setChecked] = useState<{
    row: Opportunity;
    vault: RegisteredEarnVault | null;
  } | null>(null);
  useEffect(() => {
    if (!row || !catalogRegistration(row)) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    function expire() {
      const remaining = row!.earnVaultAdmittedUntilMs! - Date.now();
      if (remaining <= 0) {
        if (live) setChecked({ row: row!, vault: null });
      } else timer = setTimeout(expire, Math.min(remaining, 2147483647));
    }
    void getSignerCapabilities()
      .then(
        (caps) => catalogEarnVault(row, caps),
        () => null,
      )
      .then((vault) => {
        if (!live) return;
        setChecked({ row, vault });
        // Foreground display eligibility expires. A journey already opened keeps its native journal.
        if (vault && !openedJourney) expire();
      });
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [row, openedJourney]);
  return {
    vault: checked && checked.row === row ? checked.vault : null,
    checking: !!row && !!catalogRegistration(row) && checked?.row !== row,
  };
}
