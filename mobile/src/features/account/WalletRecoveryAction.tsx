import { earnChainNames } from "@/domain/earn/vaults";
import { TextInput, View } from "react-native";
import { recoveryScanBound, type WalletRecoveryService } from "@/domain/wallet/recovery";
import { Surface } from "@/components/molecules/Surface";
import { Typography } from "@/components/atoms/Typography";
import { Button } from "@/components/atoms/Button";
import { useWalletRecovery } from "./useWalletRecovery";
import { HoldingDetails } from "@/components/molecules/HoldingDetails";
import { ShieldCheck } from "lucide-react-native";
import colors from "@/theme/colors.json";

export function WalletRecoveryAction({
  walletId,
  service,
}: {
  walletId: string;
  service?: WalletRecoveryService;
}) {
  const v = useWalletRecovery(walletId, service),
    row = v.status,
    bound = recoveryScanBound(v.bound),
    disabled = v.running || v.cancelling;
  const discoveryOnly = v.capabilities.discovery && !v.capabilities.recovery;
  const scanTarget = Math.min(
    1_000_000,
    Math.max(row?.scanTargetCycle ?? -1, (row?.scannedThroughCycle ?? -1) + 3),
  );
  const resumeScan = row != null && row.scanTargetCycle > row.scannedThroughCycle;
  const canScan = discoveryOnly && row?.recoveryRequired === true;
  return (
    <Surface>
      <View className="gap-4 p-5">
        <View className="flex-row items-center gap-3">
          <View className="h-11 w-11 items-center justify-center rounded-2xl bg-neon/10">
            <ShieldCheck size={22} color={colors.accent} />
          </View>
          <View className="flex-1 gap-1">
            <Typography variant="cardTitle" accessibilityRole="header">
              Wallet recovery
            </Typography>
            <Typography variant="micro">
              Keep your encrypted backup file and original passkey.
            </Typography>
          </View>
        </View>
        {v.loading ? (
          <Typography>Checking wallet recovery…</Typography>
        ) : (
          <>
            {!v.capabilities.recovery && !v.capabilities.discovery && (
              <Typography>
                Wallet recovery requires an updated native app with recovery support.
              </Typography>
            )}
            {row?.canSyncCatalogue && (
              <>
                {row.revision > 0 && !row.synced && (
                  <Typography variant="micro">
                    Last uploaded catalogue revision {row.revision}
                  </Typography>
                )}
                <Button
                  label="Sync encrypted wallet activity"
                  disabled={disabled}
                  onPress={() => void v.sync()}
                />
              </>
            )}
            {row?.synced && (
              <Typography variant="micro">
                Recovery metadata synced · revision {row.revision}
              </Typography>
            )}
            {row && v.capabilities.recovery && !row.catalogueReadOnly && !row.synced && (
              <Typography>Recovery metadata needs syncing.</Typography>
            )}
            {row?.catalogueReadOnly && (
              <Typography>
                This wallet was restored read-only. Spending is unavailable on this device.
              </Typography>
            )}
            {row?.catalogueReadOnly && row.savedSwapPhase && (
              <Typography>
                {row.savedSwapPhase === "PROGRESS_UNAVAILABLE"
                  ? "Saved Swap found. Its last step is unavailable."
                  : `Swap at last sync · ${row.savedSwapPhase.toLowerCase().replace(/_/g, " ")}`}
              </Typography>
            )}
            {row?.catalogueReadOnly && row.savedSwapPhase && v.capabilities.recovery && (
              <Typography variant="micro">
                Use the original iPhone to manage this Swap. Restore the catalogue again to see its
                latest saved progress.
              </Typography>
            )}
            {row?.recoveryRequired && !row.catalogueReadOnly && (
              <Typography>
                Saved activity requires verified reconciliation before spending. Discovery never
                submits a transaction.
              </Typography>
            )}
            {row?.phase === "error" && !v.message && (
              <Typography accessibilityRole="alert">
                Recovery could not finish. Check saved progress and try again.
              </Typography>
            )}
            {v.message !== "" && <Typography accessibilityRole="alert">{v.message}</Typography>}
            {!discoveryOnly && (
              <>
                <Button
                  label="Restore saved wallet catalogue"
                  disabled={disabled || !v.capabilities.recovery}
                  onPress={() => void v.restore()}
                />
                {!row?.catalogueReadOnly && (
                  <Button
                    label="Sync encrypted recovery"
                    variant="secondary"
                    disabled={disabled || !v.capabilities.recovery}
                    onPress={() => void v.sync()}
                  />
                )}
                <HoldingDetails
                  label="Find missing wallets"
                  accessibilityLabel="Wallet discovery options"
                >
                  <Typography variant="caption">
                    Read-only discovery · Last deposit cycle to check
                  </Typography>
                  <TextInput
                    accessibilityLabel="Last deposit cycle to scan"
                    keyboardType="number-pad"
                    value={v.bound}
                    onChangeText={v.setBound}
                    editable={!v.running && !v.cancelling}
                    className="min-h-14 rounded-xl bg-well px-4 py-3 text-text"
                  />
                  {row && row.scanTargetCycle >= 0 && (
                    <Typography>
                      Scanned through cycle {row.scannedThroughCycle} of {row.scanTargetCycle} ·{" "}
                      {row.discoveredWallets} wallets with activity
                    </Typography>
                  )}
                  {!v.capabilities.discovery && v.capabilities.recovery && (
                    <Typography>This native build does not support wallet discovery.</Typography>
                  )}
                  <Button
                    label="Scan for wallets"
                    disabled={
                      disabled ||
                      !v.capabilities.recovery ||
                      !v.capabilities.discovery ||
                      bound === null ||
                      (row !== null && bound !== null && bound < row.scannedThroughCycle)
                    }
                    onPress={() => {
                      if (bound !== null) void v.discover(bound);
                    }}
                  />
                  <Typography variant="micro">
                    Reaching this bound does not prove that no later wallets exist. Empty wallets do
                    not prove an unused index.
                  </Typography>
                </HoldingDetails>
              </>
            )}
            {discoveryOnly && row && !row.recoveryRequired && (
              <Typography>Wallet discovery is available after restoring a backup.</Typography>
            )}
            {canScan && (
              <>
                <Button
                  label={resumeScan ? "Resume wallet scan" : "Scan for more wallets"}
                  disabled={disabled || (!resumeScan && scanTarget <= row.scannedThroughCycle)}
                  onPress={() => void v.discover(resumeScan ? row.scanTargetCycle : scanTarget)}
                />
                {row.scanTargetCycle >= 0 && (
                  <Typography>
                    {row.scannedCandidates ?? 0} wallets checked · {row.discoveredWallets} with
                    funds
                  </Typography>
                )}
                {row.messageCode === "scanUnavailable" && (
                  <Typography>Some wallets could not be checked. Resume to retry them.</Typography>
                )}
                {row.findings?.map((finding) => (
                  <Typography
                    key={`${finding.chainId}:${finding.cycle}:${finding.role}:${finding.slot ?? "legacy"}`}
                    variant="caption"
                  >
                    {earnChainNames[finding.chainId]} · Cycle {finding.cycle} ·{" "}
                    {finding.role === "hold"
                      ? "Holding wallet"
                      : finding.role === "confidential"
                        ? "Private wallet"
                        : finding.slot === undefined
                          ? "Investment wallet"
                          : `Investment wallet ${finding.slot + 1}`}
                    {" · "}
                    {finding.assets.join(", ")}
                  </Typography>
                ))}
                {row.findings && row.discoveredWallets > row.findings.length && (
                  <Typography variant="micro">Showing the 50 most recent wallets found.</Typography>
                )}
                <HoldingDetails
                  label="Advanced scan options"
                  accessibilityLabel="Advanced scan options"
                >
                  <Typography variant="caption">Last deposit cycle to check</Typography>
                  <TextInput
                    accessibilityLabel="Last deposit cycle to scan"
                    keyboardType="number-pad"
                    value={v.bound}
                    onChangeText={v.setBound}
                    editable={!disabled}
                    className="min-h-14 rounded-xl bg-well px-4 py-3 text-text"
                  />
                  <Button
                    label="Scan through selected cycle"
                    variant="secondary"
                    disabled={disabled || bound === null || bound <= row.scannedThroughCycle}
                    onPress={() => {
                      if (bound !== null) void v.discover(bound);
                    }}
                  />
                  <Typography variant="micro">
                    The scan checks supported assets within this range. Later cycles and other
                    assets may still hold funds.
                  </Typography>
                </HoldingDetails>
              </>
            )}
            {v.scanRunning && (
              <Button
                label="Pause wallet discovery"
                variant="secondary"
                disabled={v.cancelling}
                onPress={() => void v.cancel()}
              />
            )}
            {(v.capabilities.recovery || v.capabilities.discovery) && (
              <Button
                label="Check recovery progress"
                variant="secondary"
                disabled={v.cancelling}
                onPress={() => void v.refresh()}
              />
            )}
          </>
        )}
      </View>
    </Surface>
  );
}
