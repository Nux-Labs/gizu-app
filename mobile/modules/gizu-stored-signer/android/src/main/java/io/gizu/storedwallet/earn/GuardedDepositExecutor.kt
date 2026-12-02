package io.gizu.storedwallet

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * The funding policy provides the exact attributed private payout for the slot. Signing cannot draw
 * its amount from the investment account's fungible balance.
 */
internal class GuardedDepositExecutor(
  private val context: Context,
  private val policy: EarnVaultRuntimePolicy,
  private val zeroReset: Boolean,
  private val rpc: TransferRpc = guardedEoaRpc(policy.key.chainId),
) {
  suspend fun execute(
    record: WalletRecord,
    binding: EarnVaultDepositBinding,
    slot: Int,
    child: String,
    verifiedPayoutAtoms: String,
    gas: GuardedVaultGas,
    assertCurrentGrant: suspend () -> Unit,
  ) {
    check(record.verified && !record.earnRecoveryRequired && record.journalId == binding.generation)
    val parent = earnDepositJournal(context, record)
    val row = parent.get(binding.journeyId)
    check(
      row.getString("walletId") == record.id &&
        row.getString("phase") == "depositing" &&
        binding == EarnVaultDepositBinding.fromRow(row) &&
        child == depositChildId(binding.journeyId, slot)
    )
    val review = row.getJSONObject("review")
    requireVaultReviewBounds(row, review)
    val bound = review.getJSONArray("deposits").getJSONObject(slot)
    val received = depositAtoms(verifiedPayoutAtoms, true)
    val available = received - depositAtoms(bound.getString("assetCostAtoms"))
    check(available >= depositAtoms(bound.getString("minimumAssetsAtoms"), true))
    val minimumShares = bound.getString("minimumSharesAtoms")
    val cycle =
      JSONArray(record.earnCycles).objects().single { it.getInt("cycleIndex") == binding.cycle }
    val owner = recordForCycle(record, cycle).use { cycleAddresses(it)[slot] }
    val descriptor = row.getJSONObject("descriptor")
    check(
      cycle.getString("depositJourneyId") == binding.journeyId &&
        nativeJsonEqual(cycle.get("vaultRef"), row.get("vaultRef")) &&
        nativeJsonEqual(cycle.get("descriptor"), descriptor) &&
        bound.getString("recipient").equals(owner, true)
    )
    check(
      depositAtoms(gas.withdrawalReserveWei) >=
        depositAtoms(bound.getString("withdrawalReserveAtoms"))
    )
    val frozen =
      JSONObject()
        .put("walletGeneration", record.journalId)
        .put("parentId", binding.journeyId)
        .put("operationId", child)
        .put("kind", "vault-deposit")
        .put("recipient", owner)
        .put("expectedFrom", owner)
        .put("vaultRef", row.get("vaultRef"))
        .put("chainId", binding.chainId)
        .put("router", policy.routerAddress)
        .put("vaultAddress", descriptor.getString("address"))
        .put("assetAddress", descriptor.getJSONObject("asset").getString("address"))
        .put("amountAtoms", available.toString())
        .put("minimumSharesAtoms", minimumShares)
        .put("maximumGasFeeAtoms", bound.getString("maximumFeeAtoms"))
    val expires = guardedDepositDeadline(row)
    val revision = row.getInt("revision")
    val terms =
      JSONObject()
        .put("operationId", child)
        .put("revision", revision)
        .put("action", "deposit")
        .put("assetsAtoms", available.toString())
        .put("sharesAtoms", "0")
        .put("minimumSharesAtoms", minimumShares)
        .put("maximumSharesAtoms", "0")
        .put("minimumAssetsAtoms", "0")
        .put("nonce", gas.nonce)
        .put("gasLimits", JSONArray(gas.limits))
        .put("maxFeePerGasWei", gas.maxFeePerGasWei)
        .put("priorityFeePerGasWei", gas.priorityFeePerGasWei)
        .put("maximumGasCostWei", gas.maximumGasCostWei)
        .put("withdrawalReserveWei", gas.withdrawalReserveWei)
        .put("expiresAtMs", expires)
    suspend fun active() {
      val current = parent.get(binding.journeyId)
      check(current.getInt("revision") == revision && System.currentTimeMillis() < expires)
      assertCurrentGrant()
    }
    GuardedVaultSigner(guardedVaultJournal(context, record), policy, zeroReset, rpc)
      .signNext(
        row.getString("sealedRegistry"),
        JSONObject(cycle.toString()).put("investmentSlot", slot),
        frozen,
        terms,
        record.entropy.copyOf(),
        { _, _ -> active() },
        ::active,
        ::active,
      )
  }
}
