import { useState } from "react";
import { Pressable, TextInput, View } from "react-native";
import { ArrowUpDown, Check, ChevronDown, Search, SlidersHorizontal, X } from "lucide-react-native";
import { Button } from "@/components/atoms/Button";
import { FilterChip } from "@/components/atoms/FilterChip";
import { Typography } from "@/components/atoms/Typography";
import { BottomSheet } from "@/components/molecules/BottomSheet";
import type { PublicStrategy } from "@/domain/strategyDemo";
import colors from "@/theme/colors.json";

export type DiscoverSort = "return" | "followers" | "newest";
export type DiscoverFilters = { baseOnly: boolean; positive: boolean; month: boolean };
export const noFilters: DiscoverFilters = { baseOnly: false, positive: false, month: false };
const sorts = [
  { key: "return", label: "30d performance", hint: "Highest return, with a full period first" },
  { key: "followers", label: "Most followed", hint: "The strategies people follow" },
  { key: "newest", label: "Newest", hint: "Recently started publishing" },
] as const;
export function matchingStrategies(
  cards: PublicStrategy[],
  query: string,
  filters: DiscoverFilters,
  sort: DiscoverSort,
) {
  return cards
    .filter(
      (c) =>
        `${c.name} ${c.author} ${c.description}`
          .toLowerCase()
          .includes(query.trim().toLowerCase()) &&
        (!filters.baseOnly || c.copyable) &&
        (!filters.positive || (c.returns["30d"] ?? 0) > 0) &&
        (!filters.month || c.returns["30d"] !== null),
    )
    .sort((a, b) =>
      sort === "followers"
        ? b.followers - a.followers
        : sort === "newest"
          ? b.startedAt - a.startedAt
          : (b.returns["30d"] ?? -Infinity) - (a.returns["30d"] ?? -Infinity),
    );
}
export function DiscoverControls({
  query,
  onQuery,
  sort,
  onSort,
  filters,
  onFilters,
  countFor,
}: {
  query: string;
  onQuery: (v: string) => void;
  sort: DiscoverSort;
  onSort: (v: DiscoverSort) => void;
  filters: DiscoverFilters;
  onFilters: (v: DiscoverFilters) => void;
  countFor: (v: DiscoverFilters) => number;
}) {
  const [sheet, setSheet] = useState<"sort" | "filters" | null>(null);
  const [draft, setDraft] = useState(filters);
  const count = Object.values(filters).filter(Boolean).length;
  return (
    <View className="gap-3">
      <View className="min-h-11 flex-row items-center gap-2 rounded-xl bg-well px-3">
        <Search size={16} color={colors.fg["45"]} />
        <TextInput
          accessibilityLabel="Search strategies"
          placeholder="Search strategies or publishers"
          placeholderTextColor={colors.fg["35"]}
          value={query}
          onChangeText={onQuery}
          autoCorrect={false}
          className="flex-1 py-2.5 font-sans text-[15px] text-text"
        />
        {!!query && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Clear search"
            onPress={() => onQuery("")}
            hitSlop={8}
          >
            <X size={16} color={colors.fg["45"]} />
          </Pressable>
        )}
      </View>
      <View className="flex-row flex-wrap gap-2">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Sort strategies"
          onPress={() => setSheet("sort")}
          className="min-h-10 flex-row items-center gap-1.5 rounded-full border border-glassBorder px-3"
        >
          <ArrowUpDown size={14} color={colors.fg["55"]} />
          <Typography variant="caption">{sorts.find((s) => s.key === sort)!.label}</Typography>
          <ChevronDown size={14} color={colors.fg["45"]} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Filter strategies"
          onPress={() => {
            setDraft(filters);
            setSheet("filters");
          }}
          className="min-h-10 flex-row items-center gap-1.5 rounded-full border border-glassBorder px-3"
        >
          <SlidersHorizontal size={14} color={count ? colors.accent : colors.fg["55"]} />
          <Typography variant="caption">{count ? `Filters · ${count}` : "Filters"}</Typography>
        </Pressable>
      </View>
      <BottomSheet
        visible={sheet === "sort"}
        onClose={() => setSheet(null)}
        title="Sort by"
        closeLabel="Close sorting"
      >
        {sorts.map((option) => (
          <Pressable
            key={option.key}
            accessibilityRole="radio"
            accessibilityLabel={option.label}
            accessibilityState={{ checked: sort === option.key }}
            onPress={() => {
              onSort(option.key);
              setSheet(null);
            }}
            className="min-h-14 flex-row items-center gap-3 rounded-2xl px-3 py-2"
          >
            <View className="flex-1 gap-1">
              <Typography variant="rowTitle">{option.label}</Typography>
              <Typography variant="micro">{option.hint}</Typography>
            </View>
            {sort === option.key && <Check size={18} color={colors.accent} />}
          </Pressable>
        ))}
      </BottomSheet>
      <BottomSheet
        visible={sheet === "filters"}
        onClose={() => setSheet(null)}
        title="Filters"
        closeLabel="Close filters"
        footer={
          <View className="gap-2">
            <Button
              label={`Show ${countFor(draft)} strategies`}
              onPress={() => {
                onFilters(draft);
                setSheet(null);
              }}
            />
            <Button label="Clear all" variant="quiet" onPress={() => setDraft(noFilters)} />
          </View>
        }
      >
        <Typography variant="eyebrow">Availability &amp; record</Typography>
        <View className="flex-row flex-wrap gap-2">
          {(
            [
              { key: "baseOnly", label: "Copy on Base" },
              { key: "positive", label: "Positive 30d P&L" },
              { key: "month", label: "30d history" },
            ] as const
          ).map((f) => (
            <FilterChip
              key={f.key}
              role="checkbox"
              label={f.label}
              selected={draft[f.key]}
              onPress={() => setDraft((v) => ({ ...v, [f.key]: !v[f.key] }))}
            />
          ))}
        </View>
      </BottomSheet>
    </View>
  );
}
