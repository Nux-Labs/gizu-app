package io.gizu.storedwallet

import org.json.JSONObject
import uniffi.gizu_stored_signer_core.earnVaultGasAllocation

internal data class GuardedPayoutLeg(
  val sourceIndex: Int,
  val slot: Int,
  val id: String,
  val allocation: JSONObject,
)

internal fun guardedPayoutLegs(review: JSONObject): List<GuardedPayoutLeg> = buildList {
  val journey = review.getString("journeyId")
  for ((index, source) in review.getJSONArray("sources").objects().withIndex()) {
    for ((slot, allocation) in source.getJSONArray("allocations").objects().withIndex()) {
      val id = "payout_${journey}_${index}_${slot}"
      val sublegs = allocation.optJSONArray("sublegs")
      if (sublegs == null) add(GuardedPayoutLeg(index, slot, id, allocation))
      else
        for (sub in sublegs.objects()) add(
          GuardedPayoutLeg(
            index,
            slot,
            id + guardedGasSuffix(sub.getJSONObject("suballocation")),
            sub,
          )
        )
    }
  }
}

internal fun guardedGasSuffix(split: JSONObject?) =
  when (split?.getString("purpose")) {
    null -> ""
    "gas-reserve" -> "_gas"
    "vault-underlying" -> "_underlying"
    else -> error("Unknown payout purpose")
  }

internal fun guardedGasSlice(
  distribution: JSONObject,
  slot: Int,
  budget: String,
  reserve: String,
  offset: String,
  credit: String,
) =
  JSONObject(
    earnVaultGasAllocation(distribution.toString(), "invest:$slot", budget, reserve, offset, credit)
  )

internal fun guardedGasInput(
  distribution: JSONObject,
  slot: Int,
  split: JSONObject,
  offset: String,
  credit: String,
): String {
  val parts =
    guardedGasSlice(
      distribution,
      slot,
      split.getString("distributionBudgetAtoms"),
      split.getString("slotGasInputUsdcAtoms"),
      offset,
      credit,
    )
  return parts.getString(if (guardedGasSuffix(split) == "_gas") "gasAtoms" else "underlyingAtoms")
}

internal fun requireGuardedPayoutCapacity(journal: EarnPayoutJournal, review: JSONObject) {
  val operations = journal.all()
  val existing = operations.map { it.getString("operationId") }.toSet()
  val missing = guardedPayoutLegs(review).count { it.id !in existing }
  check(
    operations.count(::journalEntryPending) + missing <= 256 &&
      journal.storageBytes() + missing.toLong() * DISTRIBUTION_PAYOUT_STORAGE_BYTES <=
        EARN_PAYOUT_JOURNAL_STORAGE_BYTES
  )
}
