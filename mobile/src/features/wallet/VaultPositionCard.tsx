import { displayAmount, holdingAmount } from "@/domain/wallet/amounts";
import { Image, View } from "react-native";
import { ArrowUpRight } from "lucide-react-native";
import type { OwnedPortfolioPosition } from "@/domain/wallet/storedSigner";
import type { EarnProfileId } from "@/domain/earn/types";
import { earnChainNames, type RegisteredEarnVault } from "@/domain/earn/vaults";
import { vaultNames, vaultNetworks } from "@/domain/wallet/portfolioValue";
import { Typography } from "@/components/atoms/Typography";
import { PressableScale } from "@/components/atoms/PressableScale";
import { protocolLogo } from "@/features/opportunities/protocolLogos";
import colors from "@/theme/colors.json";

/** One vault aggregate; wallet ownership stays behind the native execution boundary. */
export function VaultPositionSummary({
  position,
  loading = false,
}: {
  position: OwnedPortfolioPosition;
  loading?: boolean;
}) {
  const amount = position.complete ? position.underlyingAtoms : null;
  const observed = position.observedUnderlyingAtoms;
  const shares = position.complete
    ? position.shareAtoms
    : position.checkedAt > 0
      ? position.observedAtoms
      : null;
  return (
    <View className="gap-1">
      <Typography variant="rowValue">
        {amount !== null && position.decimals !== null
          ? `${displayAmount(amount, position.decimals)} ${position.symbol} ${position.readOnly && position.conversionEstimated ? "estimated value" : "deposited"}`
          : loading
            ? "Checking vault position…"
            : "Vault balance unavailable. Refresh to retry."}
      </Typography>
      {position.readOnly && shares != null && position.shareDecimals != null && (
        <Typography variant="micro">
          {position.complete ? "Vault shares" : "Last observed shares"} ·{" "}
          {displayAmount(shares, position.shareDecimals)}
        </Typography>
      )}
      {position.valueUsdcAtoms !== null && (
        <Typography variant="micro">
          {`≈ ${holdingAmount(position.valueUsdcAtoms, 6)} USDC`}
        </Typography>
      )}
      {amount === null &&
        observed != null &&
        position.checkedAt > 0 &&
        position.decimals !== null && (
          <Typography variant="micro">
            {`Last observed: ${displayAmount(observed, position.decimals)} ${position.symbol}`}
          </Typography>
        )}
      {position.stale && <Typography variant="micro">Updating position value…</Typography>}
    </View>
  );
}

export function VaultPositionCard({
  position,
  profileId,
  vault,
  loading,
  onPress,
}: (
  { profileId: EarnProfileId; vault?: never } | { vault: RegisteredEarnVault; profileId?: never }
) & {
  position: OwnedPortfolioPosition;
  loading: boolean;
  onPress: () => void;
}) {
  const logo = vault?.descriptor.family === "erc4626" ? null : protocolLogo("Morpho", "morpho");
  const name = vault?.name ?? vaultNames[profileId!];
  const network = vault ? earnChainNames[vault.descriptor.chainId] : vaultNetworks[profileId!];
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={`View ${name} position`}
      accessibilityHint="View your combined vault position"
      onPress={onPress}
      className="gap-4 rounded-card border border-cardEdge bg-card p-5"
    >
      <View className="flex-row items-center gap-3">
        <View className="h-10 w-10 items-center justify-center rounded-xl bg-neon/10">
          {logo && <Image source={logo} className="h-7 w-7" resizeMode="contain" />}
        </View>
        <View className="min-w-0 flex-1 gap-1">
          <Typography variant="cardTitle">{name}</Typography>
          <Typography variant="micro">{logo ? `Morpho · ${network}` : network}</Typography>
        </View>
        <ArrowUpRight size={19} color={colors.fg["45"]} />
      </View>
      <VaultPositionSummary position={position} loading={loading} />
    </PressableScale>
  );
}
