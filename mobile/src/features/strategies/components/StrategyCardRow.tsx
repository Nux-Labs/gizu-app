import { View } from "react-native";
import { Heart, Users } from "lucide-react-native";
import { PressableScale } from "@/components/atoms/PressableScale";
import { Typography } from "@/components/atoms/Typography";
import { percentText, type PublicStrategy } from "@/domain/strategyDemo";
import colors from "@/theme/colors.json";
import { StrategyAvatar } from "./StrategyAvatar";

export function StrategyCardRow({
  card,
  following,
  onPress,
}: {
  card: PublicStrategy;
  following: boolean;
  onPress: () => void;
}) {
  const pnl = card.returns["30d"];
  return (
    <PressableScale
      accessibilityRole="button"
      accessibilityLabel={`Open strategy ${card.name}`}
      onPress={onPress}
      className="gap-3 rounded-2xl border border-glassBorder bg-glass px-4 py-4"
    >
      <View className="flex-row items-center gap-3">
        <StrategyAvatar signer={card.avatar} name={card.name} />
        <View className="min-w-0 flex-1 gap-1">
          <Typography variant="cardTitle" numberOfLines={1}>
            {card.name}
          </Typography>
          <Typography variant="micro">
            {card.author}
            {following ? " · Following" : ""}
          </Typography>
        </View>
        <View className="items-end gap-1">
          <Typography
            variant="value"
            className={pnl !== null && pnl < 0 ? "!text-rose" : "!text-neon"}
          >
            {percentText(pnl)}
          </Typography>
          <Typography variant="micro">30d P&amp;L</Typography>
        </View>
      </View>
      <Typography variant="micro">{card.description}</Typography>
      <View className="flex-row flex-wrap items-center gap-3">
        <View className="flex-row items-center gap-1">
          <Users size={13} color={colors.fg["45"]} />
          <Typography variant="micro">{card.followers}</Typography>
        </View>
        <View className="flex-row items-center gap-1">
          <Heart size={13} color={colors.fg["45"]} />
          <Typography variant="micro">{card.likes}</Typography>
        </View>
        <Typography variant="micro" className="ml-auto">
          {card.copyable ? "Copy on Base" : "Follow for free"}
        </Typography>
      </View>
    </PressableScale>
  );
}
