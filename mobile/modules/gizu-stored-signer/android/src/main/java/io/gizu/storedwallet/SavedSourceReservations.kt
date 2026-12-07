package io.gizu.storedwallet

import android.content.Context
import java.math.BigInteger
import org.json.JSONObject

/** Imports native saved signatures before new plans or resumed source authority. */
internal fun fundingReservations(context: Context, record: WalletRecord): FundingReservations {
  val ledger = FundingReservations(context, record)
  if (record.earnChain > 0) {
    for (row in scopedSponsoredJournal(context, record, null).allSourceRows()) {
      val p = row.getJSONObject("proposal")
      if (
        p.getString("kind") == "sourceFunding" &&
          row.sponsoredSpendSaved() &&
          row.getString("status") in setOf("finalized", "reverted") &&
          row.has("transactionHash")
      )
        ledger.complete(row.getString("operationId")) {
          io.gizu.storedwallet.swap
            .MainnetPortfolio(context)
            .invalidateConfirmedFunding(record, p.getInt("chainId"), p.getString("expectedFrom"))
        }
      if (
        p.getString("kind") == "sourceFunding" &&
          row.sponsoredSpendSaved() &&
          row.getString("status") !in terminalSteps
      ) {
        val index = p.optInt("sourceAccountIndex", 0)
        val owner = publicAccountAddress(record, index)
        check(p.getString("expectedFrom").equals(owner, true))
        ledger.adoptSavedSource(
          row.getString("operationId"),
          owner,
          index,
          p.getString("budgetAtoms"),
          p.optInt("cycleIndex", 0),
          sourceChainId = p.getInt("chainId"),
        )
      }
    }
  }
  io.gizu.storedwallet.swap.SwapStore(context, record).load()?.let { root ->
    val history = root.optJSONArray("history")
    val roots =
      listOf(root) +
        (if (history == null) emptyList()
        else (0 until history.length()).map(history::getJSONObject))
    for (saved in roots) {
      val children = saved.optJSONObject("fundingBatch")?.getJSONArray("children")
      val states =
        if (children == null) listOf(saved.getString("state"))
        else
          (0 until children.length()).map { children.getJSONObject(it).getString("state") } +
            listOfNotNull(
              saved.optJSONObject("fundingBatch")?.optJSONObject("execution")?.getString("state")
            )
      for (raw in states) {
        val state = JSONObject(raw)
        val p = state.getJSONObject("plan")
        val data = state.getJSONObject("data")
        if (
          p.getString("kind") in setOf("confidentialSwap", "confidentialFunding") &&
            !data.isNull("signedOperation")
        ) {
          val operation =
            uniffi.gizu_stored_signer_core.SwapOperation.restore(raw, "https://api.gizu.io")
          val status = operation.use { JSONObject(it.publicStatus()) }
          val complete = status.getString("phase") == "COMPLETE"
          val retired = retiredFundingSource(state, status)
          val sourceChain = p.optInt("sourceChainId", 143)
          if (!complete || sourceChain == 43114) {
            val owner = publicAccountAddress(record, p.optInt("sourceIndex", 1))
            check(state.getString("source").equals(owner, true))
            adoptSavedSwapFunding(ledger, state, complete)
          }
          if (complete || retired)
            ledger.complete(state.getString("id")) {
              io.gizu.storedwallet.swap
                .MainnetPortfolio(context)
                .invalidateConfirmedFunding(
                  record,
                  p.optInt("sourceChainId", 143),
                  state.getString("source"),
                )
            }
        }
      }
    }
  }
  return ledger
}

/**
 * Both facts must originate from a restored native operation; a transport response is insufficient.
 */
internal fun revertedFundingSource(state: JSONObject, status: JSONObject): Boolean {
  val plan = state.getJSONObject("plan")
  val data = state.getJSONObject("data")
  return plan.optString("kind") == "confidentialFunding" &&
    plan.optInt("sourceChainId", 143) == 43114 &&
    data.opt("fundingSourceReverted") == true &&
    !data.isNull("signedOperation") &&
    status.opt("sourceReverted") == true
}

/**
 * Aurora refunded the route deposit of an executed signed funding operation. Like a reverted
 * source, both facts must originate from a restored native operation.
 */
internal fun refundedFundingSource(state: JSONObject, status: JSONObject): Boolean {
  val plan = state.getJSONObject("plan")
  val data = state.getJSONObject("data")
  return plan.optString("kind") in setOf("confidentialFunding", "confidentialSwap") &&
    data.opt("fundingRefunded") == true &&
    !data.isNull("signedOperation") &&
    status.opt("sourceRefunded") == true
}

/** A signed source whose native result makes further funding authority unnecessary. */
internal fun retiredFundingSource(state: JSONObject, status: JSONObject): Boolean =
  revertedFundingSource(state, status) || refundedFundingSource(state, status)

/** The native signed budget also covers historical full-balance swaps with no plan amount. */
internal fun adoptSavedSwapFunding(
  ledger: FundingReservations,
  state: JSONObject,
  complete: Boolean = false,
) {
  val plan = state.getJSONObject("plan")
  val budget =
    if (complete) plan.getString("amountAtoms")
    else {
      val amount = state.getJSONObject("data").optString("budget", "1")
      val parsed =
        if (amount.startsWith("0x")) BigInteger(amount.removePrefix("0x"), 16)
        else amount.toBigInteger()
      parsed.max(BigInteger.ONE).toString()
    }
  ledger.adoptSavedSource(
    state.getString("id"),
    state.getString("source"),
    if (complete) plan.getInt("sourceIndex") else plan.optInt("sourceIndex", 1),
    budget,
    0,
    "swap",
    fundingNetwork(plan.optInt("sourceChainId", 143)).chainId,
  )
}
