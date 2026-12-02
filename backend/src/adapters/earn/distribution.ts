import { z } from "zod";

export const distributionSchema = z
  .object({
    version: z.literal(1),
    weightsBps: z
      .array(z.number().int().positive().max(10000))
      .min(1)
      .max(5)
      .refine(
        (weights) => weights.reduce((sum, weight) => sum + weight, 0) === 10000,
      ),
  })
  .strict();
export type Distribution = z.output<typeof distributionSchema>;
export const payoutLegSchema = z.enum([
  "hold",
  "invest",
  "invest:0",
  "invest:1",
  "invest:2",
  "invest:3",
  "invest:4",
]);
export type PayoutLeg = z.output<typeof payoutLegSchema>;

export function validDistributionLeg(input: {
  leg: string;
  distribution?: Distribution;
}): boolean {
  return input.distribution
    ? /^invest:[0-4]$/.test(input.leg) &&
        Number(input.leg.slice(7)) < input.distribution.weightsBps.length
    : !input.leg.startsWith("invest:");
}

/** Native persists this plan and its prior-credit offset before requesting quotes. */
export function distributionAmount(
  distribution: Distribution,
  leg: string,
  offset: bigint,
  credit: bigint,
): bigint {
  const slot = Number(leg.slice(7));
  const end = offset + credit;
  if (end >= 1n << 256n) throw new Error("Distribution credit overflow");
  const startAmounts = distributionAt(distribution, offset);
  const amounts = distributionAt(distribution, end).map(
    (amount, index) => amount - startAmounts[index]!,
  );
  if (amounts.some((amount) => amount <= 0n))
    throw new Error("Nonpositive distribution allocation");
  return amounts[slot]!;
}

function distributionAt(distribution: Distribution, total: bigint) {
  const initial = distribution.weightsBps
    .slice(0, -1)
    .map((weight) => (total * BigInt(weight)) / 10000n);
  return [
    ...initial,
    total - initial.reduce((sum, amount) => sum + amount, 0n),
  ];
}

const decimalAtoms = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,77})$/)
  .refine((v) => BigInt(v) < 1n << 256n);
export const vaultGasBudgetSchema = z.strictObject({
  distributionBudgetAtoms: decimalAtoms,
  slotGasInputUsdcAtoms: decimalAtoms,
});
/** Split only the exact existing distribution slice. Across source credits the
 * cumulative gas allocation saturates once at the approved slot input. */
export function vaultGasAllocation(
  terms: z.infer<typeof vaultGasBudgetSchema>,
  distribution: Distribution,
  leg: string,
  offset: bigint,
  credit: bigint,
) {
  const budget = vaultGasBudgetSchema.parse(terms);
  distributionSchema.parse(distribution);
  if (
    !validDistributionLeg({ distribution, leg }) ||
    offset < 0n ||
    credit <= 0n ||
    offset + credit > BigInt(budget.distributionBudgetAtoms)
  )
    throw Error("Invalid gas allocation slice");
  const index = Number(leg.slice(7));
  const maximum = BigInt(budget.slotGasInputUsdcAtoms);
  const slotBudget = distributionAt(
    distribution,
    BigInt(budget.distributionBudgetAtoms),
  )[index]!;
  if (maximum === 0n || maximum >= slotBudget)
    throw Error("No underlying investment budget");
  const slotAtoms = distributionAmount(distribution, leg, offset, credit);
  const before = distributionAt(distribution, offset)[index]!;
  const after = before + slotAtoms;
  const gasAtoms =
    (after < maximum ? after : maximum) - (before < maximum ? before : maximum);
  return { slotAtoms, gasAtoms, underlyingAtoms: slotAtoms - gasAtoms };
}

export const payoutSuballocationSchema = vaultGasBudgetSchema.extend({
  purpose: z.enum(["gas-reserve", "vault-underlying"]),
});
export type PayoutSuballocation = z.infer<typeof payoutSuballocationSchema>;
export function selectedVaultAllocation(
  split: PayoutSuballocation | undefined,
  distribution: Distribution,
  leg: string,
  offset: bigint,
  credit: bigint,
) {
  if (!split) return distributionAmount(distribution, leg, offset, credit);
  const a = vaultGasAllocation(
    {
      distributionBudgetAtoms: split.distributionBudgetAtoms,
      slotGasInputUsdcAtoms: split.slotGasInputUsdcAtoms,
    },
    distribution,
    leg,
    offset,
    credit,
  );
  const value =
    split.purpose === "gas-reserve" ? a.gasAtoms : a.underlyingAtoms;
  if (value === 0n || split.slotGasInputUsdcAtoms === "0")
    throw Error("Empty payout suballocation");
  return value;
}
export const payoutChildSuffix = (s?: PayoutSuballocation) =>
  s ? (s.purpose === "gas-reserve" ? "_gas" : "_underlying") : "";

/** One authenticated account and saved journey/slot retain the same split over every source tranche. */
export async function bindVaultSlotBudget(
  coordinator: Pick<
    import("./operation-coordinator.ts").OperationCoordinator,
    "bind"
  >,
  scope: {
    confidentialAccount: string;
    recipient: string;
    journeyId: string;
    cycleIndex: number;
    leg: string;
    vault: unknown;
    distribution: unknown;
  },
  split?: PayoutSuballocation,
) {
  await coordinator.bind(
    "earn-v3-slot-budget",
    {
      source: scope.confidentialAccount.toLowerCase(),
      recipient: scope.recipient.toLowerCase(),
      journey: scope.journeyId,
      cycle: scope.cycleIndex,
      leg: scope.leg,
    },
    {
      vault: scope.vault,
      distribution: scope.distribution,
      mode: split
        ? {
            budget: split.distributionBudgetAtoms,
            gas: split.slotGasInputUsdcAtoms,
          }
        : "unsplit",
    },
    253402300799000,
  );
}
