import { useEffect, useState } from "react";
import { TextInput, View } from "react-native";
import { Heart, MessageCircle } from "lucide-react-native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { Button } from "@/components/atoms/Button";
import { Typography } from "@/components/atoms/Typography";
import { PressableScale } from "@/components/atoms/PressableScale";
import { Notice } from "@/components/molecules/Notice";
import { StatGrid } from "@/components/molecules/StatGrid";
import { UnderlineTabs } from "@/components/molecules/UnderlineTabs";
import { LineChart } from "@/components/molecules/chart/LineChart";
import { PeriodPills } from "@/components/molecules/chart/PeriodPills";
import { Screen } from "@/components/templates/Screen";
import {
  performanceWindows,
  percentText,
  type PerformanceWindow,
  type PublicStrategy,
} from "@/domain/strategyDemo";
import { BackAction } from "@/navigation/BackAction";
import type { RootStackParamList } from "@/navigation/types";
import colors from "@/theme/colors.json";
import { StrategyAvatar } from "./components/StrategyAvatar";
import { useStrategies, useStrategyAction } from "./useStrategies";

const tabs = [
  { key: "performance", label: "Returns" },
  { key: "history", label: "History" },
  { key: "proof", label: "Proof" },
  { key: "comments", label: "Comments" },
] as const;
export const reportTime = (time: number | null) =>
  time === null
    ? "Awaiting first report"
    : new Date(time).toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });

function ProofInformation({ profile }: { profile: PublicStrategy }) {
  return (
    <View className="gap-3">
      <Typography variant="section">Proof pending</Typography>
      <Typography variant="caption">
        A performance proof must cover the complete registered investment scope, settled activity,
        open positions, capital movements and actual costs. Account authentication alone does not
        verify P&amp;L.
      </Typography>
      <StatGrid
        stats={[
          { label: "Calculation", value: profile.calculationVersion },
          { label: "Coverage", value: profile.coverageStart === null ? "Building" : "30 days" },
        ]}
      />
      <Typography variant="micro">{profile.coverage}</Typography>
      <Typography variant="micro">Scope commitment · {profile.commitment}</Typography>
      <Typography variant="micro">
        Investments, addresses and trade details are not part of this public view. Hourly
        performance reporting is separate from confirmed copy execution.
      </Typography>
    </View>
  );
}
export function StrategyProfileScreen({
  route,
  navigation,
}: NativeStackScreenProps<RootStackParamList, "StrategyDetail">) {
  const { owner, service, account } = useStrategies();
  const action = useStrategyAction();
  const [tab, setTab] = useState<"performance" | "history" | "proof" | "comments">("performance");
  const [window, setWindow] = useState<PerformanceWindow>("30d");
  const [comment, setComment] = useState("");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const id = Number(route.params.id);
  const profile = Number.isSafeInteger(id) && id > 0 ? service.publicDetail(id) : null;
  if (!profile)
    return (
      <Screen>
        <BackAction fallback="StrategyHub" />
        <Notice error message="This strategy isn’t available. Check the link and try again." />
      </Screen>
    );
  const following = account.following.includes(id);
  const liked = account.liked.includes(id);
  const mine = account.publisher?.id === id;
  const copy = account.copies.find((c) => c.strategyId === id && c.status === "active");
  const pnl = profile.returns[window];
  const late = profile.reportAt !== null && now - profile.reportAt > 7_200_000;
  return (
    <Screen>
      <BackAction fallback="StrategyHub" />
      <View className="flex-row items-center gap-4">
        <StrategyAvatar signer={profile.avatar} name={profile.name} size={64} />
        <View className="min-w-0 flex-1 gap-1">
          <Typography variant="pageTitle" numberOfLines={2}>
            {profile.name}
          </Typography>
          <Typography variant="caption">{profile.author}</Typography>
          <Typography variant="micro">
            Publishing since {new Date(profile.startedAt).toLocaleDateString()}
          </Typography>
        </View>
      </View>
      <Typography variant="body">{profile.description}</Typography>
      <StatGrid
        stats={performanceWindows.map((w) => ({
          label: `${w} P&L`,
          value: percentText(profile.returns[w]),
          accent: (profile.returns[w] ?? 0) > 0,
        }))}
      />
      <View className="gap-1">
        <Typography variant="micro">{profile.coverage}</Typography>
        <Typography variant="micro">
          Last report · {reportTime(profile.reportAt)}
          {late ? " · Delayed" : ""}
        </Typography>
      </View>
      {late && (
        <Notice message="The hourly performance report is delayed. Confirmed copy execution is tracked separately." />
      )}
      <View className="flex-row items-center gap-5">
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel={liked ? "Unlike strategy" : "Like strategy"}
          onPress={() => service.like(owner, id)}
          className="min-h-11 flex-row items-center gap-1.5"
        >
          <Heart
            size={17}
            color={liked ? colors.rose : colors.fg["45"]}
            fill={liked ? colors.rose : "transparent"}
          />
          <Typography variant="micro">{profile.likes}</Typography>
        </PressableScale>
        <PressableScale
          accessibilityRole="button"
          accessibilityLabel="View comments"
          onPress={() => setTab("comments")}
          className="min-h-11 flex-row items-center gap-1.5"
        >
          <MessageCircle size={17} color={colors.fg["45"]} />
          <Typography variant="micro">{service.comments(id).length}</Typography>
        </PressableScale>
        <Typography variant="micro">{profile.followers} followers</Typography>
      </View>
      {mine ? (
        <Button
          label="Manage Publisher area"
          variant="secondary"
          onPress={() => navigation.navigate("Strategies")}
        />
      ) : (
        <View className="gap-2">
          <Button
            label={following ? "Following" : "Follow for free"}
            variant="secondary"
            onPress={() => service.follow(owner, id)}
          />
          <Button
            label={copy ? "Manage copying" : "Start copying"}
            disabled={!profile.copyable}
            onPress={() => navigation.navigate("StrategyCopy", { id, copyId: copy?.id })}
          />
          <Typography variant="micro">
            {profile.copyable
              ? "Following adds P&L notifications. Copying uses your own allocated funds."
              : "Following is free. Copying requires every investment to be executable on Base."}
          </Typography>
        </View>
      )}
      <UnderlineTabs tabs={tabs} selected={tab} onSelect={setTab} />
      {tab === "performance" && (
        <View className="gap-3">
          <PeriodPills
            options={performanceWindows}
            selected={window}
            onSelect={setWindow}
            label="Performance period"
          />
          {pnl === null ? (
            <Typography variant="caption">
              Building your record. A {window} return appears when that much reporting history is
              available.
            </Typography>
          ) : (
            <>
              <Typography
                variant="balance"
                className={`!text-[38px] ${pnl < 0 ? "!text-rose" : "!text-neon"}`}
              >
                {percentText(pnl)}
              </Typography>
              <LineChart
                series={profile.series[window]}
                height={160}
                up={pnl >= 0}
                format={(v) => `${(v - 100).toFixed(2)}%`}
                revealKey={`${id}-${window}`}
              />
            </>
          )}
          <Typography variant="micro">
            Realized and open-position gains and losses, after actual investment costs. Deposits and
            withdrawals do not create profit. Private cash is outside performance reporting.
          </Typography>
        </View>
      )}
      {tab === "history" && (
        <View className="gap-3">
          <Typography variant="section">Performance reports</Typography>
          {service
            .feed(owner, false)
            .filter((e) => e.strategyId === id)
            .map((e) => (
              <View key={e.id} className="gap-1 rounded-2xl border border-glassBorder px-4 py-3">
                <Typography variant="caption">{e.text}</Typography>
                <Typography variant="micro">{reportTime(e.at)}</Typography>
              </View>
            ))}
          {profile.reportAt === null && (
            <Typography variant="caption">
              Your record begins when the Publisher area is activated. Earlier personal performance
              is not included.
            </Typography>
          )}
        </View>
      )}
      {tab === "proof" && <ProofInformation profile={profile} />}
      {tab === "comments" && (
        <View className="gap-3">
          {service.comments(id).map((c) => (
            <View key={c.id} className="gap-1 rounded-2xl border border-glassBorder px-4 py-3">
              <Typography variant="rowTitle">{c.author}</Typography>
              <Typography variant="caption">{c.text}</Typography>
            </View>
          ))}
          {service.comments(id).length === 0 && (
            <Typography variant="caption">Start the conversation.</Typography>
          )}
          <TextInput
            accessibilityLabel="Comment"
            placeholder="Write a comment"
            placeholderTextColor={colors.fg["35"]}
            value={comment}
            onChangeText={setComment}
            maxLength={280}
            multiline
            className="min-h-16 rounded-xl bg-well px-4 py-3 font-sans text-text"
          />
          <Button
            label="Post comment"
            disabled={!comment.trim()}
            onPress={() =>
              action.run(() => {
                service.comment(owner, id, comment);
                setComment("");
              })
            }
          />
        </View>
      )}
      {!!action.error && <Notice error message={action.error} />}
    </Screen>
  );
}
