package io.gizu.storedwallet

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONArray
import org.json.JSONObject
import uniffi.gizu_stored_signer_core.NativeSignedEarnTransaction

/**
 * These chain transports are compiled into the host. No provider response or bridge input supplies
 * an RPC URL. Read-only reconciliation never calls eth_sendRawTransaction.
 */
internal fun guardedEoaRpc(chainId: Int): TransferRpc =
  if (chainId == 1) EthereumEarnRpc() else EarnSponsoredChainRpc(chainId)

internal class GuardedEoaTransport(
  private val journal: EarnVaultJournal,
  private val rpc: TransferRpc,
  private val synchronizeRecovery: suspend () -> Unit = WalletRecoveryRuntime::beforeSubmission,
) {
  fun status(id: String): String {
    val op = journal.guarded(id) ?: return "prepared"
    return when {
      op.steps().any { it.getString("status") == "reverted" } -> "failed"
      op.steps().all { it.getString("status") == "finalized" } -> "complete"
      op.steps().any { it.getString("status") == "pending" } -> "submitted"
      op.steps().any { it.has("raw") && it.getString("status") != "finalized" } -> "uncertain"
      else -> "prepared"
    }
  }

  suspend fun submit(
    reviewed: JSONObject,
    signed: NativeSignedEarnTransaction,
    signedRevision: ULong,
    expiresAtMs: Long,
    beforeSend: suspend () -> Unit,
  ) {
    val id = reviewed.getString("operationId")
    val proposal = reviewed.getJSONObject("proposal")
    val review = reviewed.getString("reviewHash")
    val index = Math.addExact(reviewed.getInt("reviewStart"), signed.step.toInt())
    val step = reviewed.steps()[index]
    check(
      signed.operationId == proposal.optString("signerOperationId", id) &&
        signed.reviewHash == review &&
        signed.revision == signedRevision &&
        signed.from.equals(proposal.getString("expectedFrom"), true) &&
        signed.nonce.toString() == step.getString("nonce")
    )
    check(quantity(rpc.text("eth_chainId")) == proposal.getLong("chainId").toBigInteger())
    journal.persistGuardedSignature(
      id,
      reviewed.getInt("revision"),
      review,
      index,
      signed.rawTransaction,
      signed.transactionHash,
      expiresAtMs,
    )
    // The cancellation boundary is after the atomic write. An interrupted send remains observable.
    beforeSend()
    currentCoroutineContext().ensureActive()
    val returned = rpc.text("eth_sendRawTransaction", signed.rawTransaction)
    check(earnHash(returned) == earnHash(signed.transactionHash))
  }

  suspend fun retryable(id: String): Boolean {
    val row = journal.guarded(id) ?: return false
    val p = row.getJSONObject("proposal")
    val step =
      row.steps().singleOrNull { it.has("raw") && it.getString("status") == "unknown" }
        ?: return false
    if (System.currentTimeMillis() >= step.optLong("signedExpiresAtMs", 0L)) return false
    val hash = earnHash(step.getString("transactionHash"))
    check(
      uniffi.gizu_stored_signer_core.earnContractCodeHash(step.getString("raw")) == hash &&
        quantity(rpc.text("eth_chainId")) == p.getInt("chainId").toBigInteger()
    )
    val owner = p.getString("expectedFrom")
    val nonce = depositAtoms(step.getString("nonce"))
    return rpc.call("eth_getTransactionByHash", JSONArray().put(hash)) === JSONObject.NULL &&
      rpc.call("eth_getTransactionReceipt", JSONArray().put(hash)) === JSONObject.NULL &&
      quantity(rpc.text("eth_getTransactionCount", owner, "latest")) == nonce &&
      quantity(rpc.text("eth_getTransactionCount", owner, "pending")) == nonce
  }

  suspend fun retrySigned(id: String, authorize: suspend () -> Unit) {
    if (!retryable(id)) return
    val step =
      checkNotNull(journal.guarded(id)).steps().single {
        it.has("raw") && it.getString("status") == "unknown"
      }
    synchronizeRecovery()
    currentCoroutineContext().ensureActive()
    authorize()
    check(System.currentTimeMillis() < step.getLong("signedExpiresAtMs"))
    check(
      earnHash(rpc.text("eth_sendRawTransaction", step.getString("raw"))) ==
        earnHash(step.getString("transactionHash"))
    )
  }

  suspend fun reconcile(id: String) {
    val op = journal.guarded(id) ?: return
    val p = op.getJSONObject("proposal")
    val chain = p.getInt("chainId")
    check(quantity(rpc.text("eth_chainId")) == chain.toBigInteger())
    var revision = op.getInt("revision")
    for ((index, step) in op.steps().withIndex()) {
      if (!step.has("raw")) break
      val hash = earnHash(step.getString("transactionHash"))
      val tx = rpc.call("eth_getTransactionByHash", JSONArray().put(hash))
      val receipt = rpc.call("eth_getTransactionReceipt", JSONArray().put(hash))
      val owner = p.getString("expectedFrom")
      if (tx is JSONObject) requireEarnTransaction(tx, step, owner, hash)
      else check(tx === JSONObject.NULL)
      var state = if (tx is JSONObject) "pending" else "unknown"
      var blockHash: String? = null
      var fee: String? = null
      var investment: DepositInvestment? = null
      if (receipt is JSONObject) {
        check(
          tx is JSONObject &&
            receipt.getString("transactionHash").equals(hash, true) &&
            receipt.getString("from").equals(owner, true) &&
            receipt.getString("to").equals(step.getString("to"), true)
        )
        val number = receipt.getString("blockNumber")
        blockHash = earnHash(receipt.getString("blockHash"))
        check(
          earnHash(tx.getString("blockHash")) == blockHash &&
            quantity(tx.getString("blockNumber")) == quantity(number)
        )
        val block =
          rpc.call("eth_getBlockByNumber", JSONArray().put(number).put(false)) as JSONObject
        val final =
          rpc.call("eth_getBlockByNumber", JSONArray().put("finalized").put(false)) as JSONObject
        check(quantity(block.getString("number")) == quantity(number))
        if (
          earnHash(block.getString("hash")) == blockHash &&
            quantity(final.getString("number")) >= quantity(number)
        ) {
          val transactions = block.getJSONArray("transactions")
          check(
            (0 until transactions.length()).any { transactions.getString(it).equals(hash, true) }
          )
          val gas = quantity(receipt.getString("gasUsed"))
          val price = quantity(receipt.getString("effectiveGasPrice"))
          check(
            gas.signum() > 0 &&
              gas <= depositAtoms(step.getString("gasLimit"), true) &&
              price <= depositAtoms(step.getString("maxFeePerGasWei"), true)
          )
          val l1 =
            if (chain == 8453 || receipt.has("l1Fee")) quantity(receipt.getString("l1Fee"))
            else java.math.BigInteger.ZERO
          fee = (gas * price + l1).toString()
          state =
            when (receipt.getString("status")) {
              "0x1" -> {
                investment = requireGuardedReceiptSemantics(p, step, receipt)
                "finalized"
              }
              "0x0" -> "reverted"
              else -> error("Invalid EVM receipt status")
            }
        }
      } else check(receipt === JSONObject.NULL)
      if (
        state != step.getString("status") ||
          state in terminalSteps && step.optString("blockHash") != blockHash
      ) {
        revision =
          journal
            .observeGuarded(id, revision, index, state, blockHash, fee, investment)
            .getInt("revision")
      }
      if (state != "finalized") break
    }
  }
}
