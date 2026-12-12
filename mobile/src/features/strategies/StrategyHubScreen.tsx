import { useState } from "react";
import { View } from "react-native";
import { UserRound } from "lucide-react-native";
import type { BottomTabScreenProps } from "@react-navigation/bottom-tabs";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { IconButton } from "@/components/atoms/IconButton";
import { Button } from "@/components/atoms/Button";
import { Typography } from "@/components/atoms/Typography";
import { PressableScale } from "@/components/atoms/PressableScale";
import { Screen } from "@/components/templates/Screen";
import { UnderlineTabs } from "@/components/molecules/UnderlineTabs";
import { SegmentedControl } from "@/components/molecules/SegmentedControl";
import type { MainTabParamList, RootStackParamList } from "@/navigation/types";
import { StrategyCardRow } from "./components/StrategyCardRow";
import {
  DiscoverControls,
  matchingStrategies,
  noFilters,
  type DiscoverSort,
} from "./components/DiscoverControls";
import { useStrategies } from "./useStrategies";

const sections = [
  { key: "feed", label: "Feed" },
  { key: "discover", label: "Discover" },
  { key: "following", label: "Following" },
] as const;
export function StrategyHubScreen({
  navigation,
}: BottomTabScreenProps<MainTabParamList, "StrategyHub">) {
  const root = navigation.getParent<NativeStackNavigationProp<RootStackParamList>>();
  const { owner, account, service } = useStrategies();
  const [section, setSection] = useState<"feed" | "discover" | "following">("feed");
  const [scope, setScope] = useState<"everyone" | "following">("everyone");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<DiscoverSort>("return");
  const [filters, setFilters] = useState(noFilters);
  const cards = service.publicList();
  const open = (id: number) => root?.navigate("StrategyDetail", { id });
  const shown =
    section === "following"
      ? cards.filter((c) => account.following.includes(c.id))
      : matchingStrategies(cards, query, filters, sort);
  return (
    <Screen>
      <View className="flex-row items-center justify-between gap-3">
        <View className="min-w-0 flex-1 gap-1">
          <Typography variant="pageTitle">Strategies</Typography>
          <Typography variant="body">A public record. A private portfolio.</Typography>
        </View>
        <IconButton
          icon={UserRound}
          label="Your strategy"
          onPress={() => root?.navigate("Strategies")}
        />
      </View>
      <UnderlineTabs tabs={sections} selected={section} onSelect={setSection} />
      {section === "feed" ? (
        <View className="gap-3">
          <SegmentedControl
            options={[
              { key: "everyone", label: "Everyone" },
              { key: "following", label: "Following" },
            ]}
            selected={scope}
            onSelect={setScope}
          />
          {service.feed(owner, scope === "following").map((event) => (
            <PressableScale
              key={event.id}
              accessibilityRole="button"
              accessibilityLabel={`Open report from ${event.name}`}
              onPress={() => open(event.strategyId)}
              className="gap-2 rounded-2xl border border-glassBorder bg-glass px-4 py-4"
            >
              <Typography variant="rowTitle">{event.name}</Typography>
              <Typography variant="caption">{event.text}</Typography>
              <Typography variant="micro">
                {new Date(event.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}{" "}
                · P&amp;L update
              </Typography>
            </PressableScale>
          ))}
          {scope === "following" && account.following.length === 0 && (
            <>
              <Typography variant="caption">
                Follow a publisher to receive their performance updates here.
              </Typography>
              <Button
                label="Discover strategies"
                variant="secondary"
                onPress={() => setSection("discover")}
              />
            </>
          )}
        </View>
      ) : (
        <View className="gap-3">
          {section === "discover" && (
            <DiscoverControls
              query={query}
              onQuery={setQuery}
              sort={sort}
              onSort={setSort}
              filters={filters}
              onFilters={setFilters}
              countFor={(f) => matchingStrategies(cards, query, f, sort).length}
            />
          )}
          {section === "following" && account.copies.length > 0 && (
            <View className="gap-2">
              <Typography variant="section">Your copy accounts</Typography>
              {account.copies.map((copy) => (
                <Button
                  key={copy.id}
                  variant="secondary"
                  label={`${service.publicDetail(copy.strategyId)?.name} · ${copy.status === "active" ? "Copying" : "Stopped"}`}
                  onPress={() =>
                    root?.navigate("StrategyCopy", { id: copy.strategyId, copyId: copy.id })
                  }
                />
              ))}
            </View>
          )}
          {shown.map((card) => (
            <StrategyCardRow
              key={card.id}
              card={card}
              following={account.following.includes(card.id)}
              onPress={() => open(card.id)}
            />
          ))}
          {shown.length === 0 && (
            <Typography variant="caption">
              {section === "following"
                ? "You aren’t following anyone yet. Following is free."
                : "No strategies match. Try another search or clear your filters."}
            </Typography>
          )}
        </View>
      )}
    </Screen>
  );
}
