import { useState } from "react";
import { View } from "react-native";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { Typography } from "@/components/atoms/Typography";
import { Button } from "@/components/atoms/Button";
import { Screen } from "@/components/templates/Screen";
import { BackAction } from "@/navigation/BackAction";
import type { RootStackParamList } from "@/navigation/types";
import { NotificationCard } from "@/features/notifications/components/NotificationCard";
import { MarkAllButton } from "@/features/notifications/components/MarkAllButton";
import { useStrategies } from "./useStrategies";

export function StrategyNotificationsScreen() {
  const { owner, service } = useStrategies();
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const [read, setRead] = useState<string[]>([]);
  const [opened, setOpened] = useState<string | null>(null);
  const events = service.feed(owner, true);
  const unread = events.filter((e) => !read.includes(e.id)).length;
  return (
    <Screen>
      <View className="flex-row items-center justify-between">
        <BackAction fallback="Home" />
        <MarkAllButton disabled={!unread} onPress={() => setRead(events.map((e) => e.id))} />
      </View>
      <Typography variant="pageTitle">Notifications</Typography>
      <Typography variant="eyebrow">{unread} unread</Typography>
      {events.length === 0 && (
        <Typography variant="caption">
          Follow a publisher to receive their P&amp;L updates.
        </Typography>
      )}
      {events.map((event) => (
        <View key={event.id} className="gap-2">
          <NotificationCard
            item={{
              id: event.id,
              title: `${event.name} performance`,
              body: event.text,
              time: new Date(event.at).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
              }),
              category: "report",
              read: read.includes(event.id),
            }}
            open={opened === event.id}
            disabled={false}
            onOpen={() => {
              setOpened(event.id);
              setRead((values) => [...values, event.id]);
            }}
            onToggleRead={() =>
              setRead((values) =>
                values.includes(event.id)
                  ? values.filter((v) => v !== event.id)
                  : [...values, event.id],
              )
            }
            onClose={() => setOpened(null)}
          />
          {opened === event.id && (
            <Button
              label="View publisher"
              variant="quiet"
              onPress={() => navigation.navigate("StrategyDetail", { id: event.strategyId })}
            />
          )}
        </View>
      ))}
    </Screen>
  );
}
