package io.gizu.storedwallet

import android.content.Context
import java.math.BigInteger
import org.json.JSONArray
import org.json.JSONObject

/** Native gross allocation, independently observed bridge minimums and canonical ERC-4626 terms. */
internal suspend fun prepareGuardedDepositReview(
  context: Context,
  record: WalletRecord,
  journal: EarnDepositJournal,
  id: String,
  policy: GuardedDepositNativePolicy,
  read: () -> Unit,
): JSONObject {
  val row = journal.get(id)
  check(
    row.getString("phase") == "draft" &&
      !row.has("vaultChildren") &&
      (policy.key.chainId != 8453 || policy is GuardedBasePolicy)
  )
  val descriptor = row.getJSONObject("descriptor")
  policy.requireRuntime(descriptor)
  val reserveConfig = policy.gasPayout
  if (reserveConfig != null)
    walletStore(context)
      .freezeEarnGasReserve(record, row.getString("intentId"), reserveConfig.toString())
  val distribution = row.getJSONObject("distribution")
  val recipients = row.getJSONArray("destinations").objects().map { it.getString("address") }
  val stages = linkedMapOf<String, MutableList<String>>()
  fun add(stage: String, child: String) {
    stages.getOrPut(stage) { mutableListOf() }.add(child)
  }
  val ledger = fundingReservations(context, record)
  if (row.has("preparationBatchId")) {
    ledger.cancelBatchUnsigned(row.getString("preparationBatchId"))
    journal.update(id, row.getInt("revision")) { it.remove("preparationBatchId") }
  }
  val draft =
    nativeDepositPreparer(context, record, journal, read).selectGuardedSources(record, row)
  try {
    val sources = JSONArray()
    var expiry = Long.MAX_VALUE
    var offset = BigInteger.ZERO
    val minimums = MutableList(recipients.size) { BigInteger.ZERO }
    val gasMinimums = MutableList(recipients.size) { BigInteger.ZERO }
    val estimates = MutableList(recipients.size) { BigInteger.ZERO }
    for ((index, child) in draft.rows.withIndex()) {
      val p = child.getJSONObject("proposal")
      val source = child.getString("operationId")
      val gross = depositAtoms(checkNotNull(draft.minimumCredits[source]), true)
      val privateSource = isPrivateDepositSource(child)
      if (!privateSource) add("source-funding", source)
      add("private-credit", "credit_${id}_$index")
      val allocations = JSONArray()
      val split = distributionAmounts(distribution, gross, offset)
      for ((slot, recipient) in recipients.withIndex()) {
        read()
        val request =
          JSONObject()
            .put("earnContractVersion", 3)
            .put("vault", row.get("vaultRef"))
            .put("operationId", source)
            .put("revision", p.getInt("revision"))
            .put("walletGeneration", record.journalId)
            .put("intentId", row.get("intentId"))
            .put("journeyId", id)
            .put("cycleIndex", row.get("cycleIndex"))
            .put("investmentSlot", slot)
            .put("owner", recipient)
            .put(
              "confidentialAccount",
              if (privateSource) p.getString("expectedFrom") else sharedConfidential(record),
            )
            .put("maxProviderFeeBps", policy.maximumProviderFeeBps)
            .put("distribution", distribution)
            .put("leg", "invest:$slot")
            .put("grossUsdcAtoms", gross.toString())
            .put("splitOffsetAtoms", offset.toString())
        val sublegs = JSONArray()
        val allocation =
          JSONObject().put("recipient", recipient).put("inputAtoms", split[slot].toString())
        var underlyingLow = BigInteger.ZERO
        var underlyingHigh = BigInteger.ZERO
        val purposes =
          if (reserveConfig == null) listOf<String?>(null)
          else listOf("gas-reserve", "vault-underlying")
        for (purpose in purposes) {
          val selected =
            purpose?.let {
              JSONObject()
                .put("purpose", it)
                .put("distributionBudgetAtoms", row.getString("distributionBudgetAtoms"))
                .put("slotGasInputUsdcAtoms", reserveConfig!!.getString("slotGasInputUsdcAtoms"))
            }
          val input =
            selected?.let {
              guardedGasInput(distribution, slot, it, offset.toString(), gross.toString())
            } ?: split[slot].toString()
          if (input == "0" && selected != null) continue
          val gas = purpose == "gas-reserve"
          val asset = if (gas) reserveConfig!!.getJSONObject("gasAsset") else policy.payoutAsset
          val q =
            GuardedRoutePreview()
              .preview(
                JSONObject(request.toString()).put("suballocation", selected),
                policy.key.chainId,
                input,
                true,
                asset,
              )
          val low = depositAtoms(q.getString("minimumOutputAtoms"), true)
          val high = depositAtoms(q.getString("estimatedOutputAtoms"), true)
          val bps = q.getInt("providerFeeBps")
          check(low <= high && bps in 0..policy.maximumProviderFeeBps)
          if (gas) gasMinimums[slot] += low
          else {
            underlyingLow += low
            underlyingHigh += high
          }
          expiry = minOf(expiry, q.getLong("expiresAtMs"))
          val child =
            JSONObject()
              .put("recipient", recipient)
              .put("inputAtoms", input)
              .put("minimumOutputAtoms", low.toString())
              .put("estimatedOutputAtoms", high.toString())
              .put("providerFeeBps", bps)
          if (selected != null) sublegs.put(child.put("suballocation", selected))
          else allocation.put("providerFeeBps", bps)
          add("private-payout", "payout_${id}_${index}_$slot" + guardedGasSuffix(selected))
        }
        if (reserveConfig != null)
          allocation
            .put("sublegs", sublegs)
            .put(
              "providerFeeBps",
              sublegs.objects().maxOfOrNull { it.getInt("providerFeeBps") } ?: 0,
            )
        allocations.put(
          allocation
            .put("minimumOutputAtoms", underlyingLow.toString())
            .put("estimatedOutputAtoms", underlyingHigh.toString())
        )
        minimums[slot] += underlyingLow
        estimates[slot] += underlyingHigh
      }
      val budget = depositAtoms(p.getString("budgetAtoms"), true)
      val amount = depositAtoms(p.getString("amountAtoms"), true)
      val fee = depositAtoms(p.getString("maximumTokenFeeAtoms"))
      sources.put(
        JSONObject()
          .put("operationId", source)
          .put("accountIndex", p.getInt("sourceAccountIndex"))
          .put("address", p.getString("expectedFrom"))
          .put("budgetAtoms", budget.toString())
          .put("amountAtoms", amount.toString())
          .put("maximumFeeAtoms", fee.toString())
          .put("retainedAtoms", (budget - amount - fee).toString())
          .put("minimumCreditAtoms", gross.toString())
          .put("allocations", allocations)
          .also { if (privateSource) it.put("kind", "private") }
      )
      expiry = minOf(expiry, Math.multiplyExact(p.getLong("deadline"), 1000))
      offset += gross
    }
    val deposits =
      recipients.mapIndexed { slot, owner ->
        val base = policy as? GuardedBasePolicy
        val tokenCost =
          if (base == null) BigInteger.ZERO
          else
            baseDepositReadiness(base, row)
              .review(
                descriptor.getJSONObject("asset").getString("address"),
                minimums[slot],
                if (reserveConfig == null) null else gasMinimums[slot],
              )
        val low = (minimums[slot] - tokenCost).also { check(it.signum() > 0) }
        val state =
          GuardedVaultRpc(
              policy.runtimeRpc,
              policy,
              sealedRegistry = row.getString("sealedRegistry"),
            )
            .load(descriptor, owner, "deposit", low.toString())
        check(
          depositAtoms(state.depositCapacityAssets) >= estimates[slot] - tokenCost &&
            state.vaultAsset.equals(descriptor.getJSONObject("asset").getString("address"), true)
        )
        val (maximumCost, reserve) =
          if (base != null) {
            depositAtoms(base.maximumVaultFeeUsdcAtoms, true) to
              depositAtoms(base.retainedReturnGasUsdcAtoms, true)
          } else {
            val rate =
              depositAtoms(state.baseFeeWei) * 2.toBigInteger() +
                quantity(policy.runtimeRpc.text("eth_maxPriorityFeePerGas"))
            val cost =
              rate * (policy.vaultGasCeiling + 2L * policy.approvalGasCeiling).toBigInteger()
            val reserve =
              (rate *
                  (policy.vaultGasCeiling + 2L * policy.approvalGasCeiling + 100000L)
                    .toBigInteger())
                .max(depositAtoms(policy.minimumWithdrawalReserveAtoms))
            check(
              cost.signum() > 0 &&
                (if (reserveConfig != null) gasMinimums[slot]
                else depositAtoms(state.nativeBalanceWei)) >= cost + reserve
            )
            cost to reserve
          }
        add("gas-bootstrap", "gas_${id}_$slot")
        add("vault-deposit", depositChildId(id, slot))
        add("verify-shares", "shares_${id}_$slot")
        JSONObject()
          .put("slot", slot)
          .put("recipient", owner)
          .put("minimumAssetsAtoms", low.toString())
          .put("estimatedAssetsAtoms", (estimates[slot] - tokenCost).toString())
          .put("assetCostAtoms", tokenCost.toString())
          .put("minimumSharesAtoms", depositAtoms(state.previewAtoms, true).toString())
          .put("shareDecimals", descriptor.getInt("shareDecimals"))
          .put("maximumFeeAtoms", maximumCost.toString())
          .put("withdrawalReserveAtoms", reserve.toString())
      }
    val now = System.currentTimeMillis()
    check(expiry > now + 15000)
    val review =
      JSONObject()
        .put("journeyId", id)
        .put("distribution", distribution)
        .put("policyVersion", policy.policyId)
        .put("quotedAtMs", now)
        .put("expiresAtMs", minOf(expiry, now + 45000L))
        .put("sourceBudgetAtoms", row.get("budgetAtoms"))
        .put("sources", sources)
        .put("fundingRows", JSONArray(draft.rows))
        .put("reservation", draft.reservation)
        .put("deposits", JSONArray(deposits))
        .put(
          "deposit",
          aggregateDepositBounds(deposits)
            .put(
              "assetCostAtoms",
              deposits.sumOf { depositAtoms(it.getString("assetCostAtoms")) }.toString(),
            ),
        )
    if (reserveConfig != null) review.put("gasReserve", reserveConfig)
    if (policy is GuardedBasePolicy)
      review
        .put("transportKind", "entrypoint-v0.8")
        .put("gasToken", fundingNetwork(8453).token)
        .put("gasAsset", JSONObject().put("symbol", "USDC").put("decimals", 6))
    requireGuardedPayoutCapacity(guardedPayoutJournal(context, record), review)
    requireGuardedFundingBounds(record, JSONObject(row.toString()).put("review", review))
    val children = JSONArray()
    for (stage in
      listOf(
        "source-funding",
        "private-credit",
        "private-payout",
        "gas-bootstrap",
        "vault-deposit",
        "verify-shares",
      )) for (child in stages[stage].orEmpty()) children.put(
      JSONObject().put("engine", stage).put("childId", child).put("status", "prepared")
    )
    return journal.sealVaultManifest(id, journal.get(id).getInt("revision"), children, review)
  } catch (failure: Exception) {
    val batch = draft.reservation.getString("id")
    if (!batch.startsWith("private_")) ledger.cancelBatchUnsigned(batch)
    throw failure
  }
}
