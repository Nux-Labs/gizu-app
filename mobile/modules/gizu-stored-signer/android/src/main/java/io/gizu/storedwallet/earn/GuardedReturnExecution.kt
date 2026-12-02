package io.gizu.storedwallet

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import uniffi.gizu_stored_signer_core.NativeEarnQuoteBinding

internal data class GuardedReturnAuthorization(
  val scope: JSONObject,
  val binding: NativeEarnQuoteBinding,
)

/**
 * Parses an independently fetched TLS plan saved in the encrypted quote journal. The EVM signer
 * reconstructs ERC-20 transfer itself and the transport compares that call to this quote.
 */
internal class GuardedReturnExecution(
  private val context: Context,
  private val policy: EarnVaultRuntimePolicy,
  private val rpc: TransferRpc,
) {
  suspend fun execute(
    record: WalletRecord,
    id: String,
    portion: JSONObject,
    saved: JSONObject,
    exit: JSONObject,
    assertCanSign: suspend () -> Unit,
  ) {
    val segments = id.split(':')
    check(
      segments.size == 3 &&
        segments[2] == "private-return" &&
        record.verified &&
        !record.earnRecoveryRequired
    )
    val index = segments[1].toInt()
    val parent = vaultSelectionJournal(context, record)
    val row = parent.vaultSelection(segments[0])
    check(
      row.getString("walletId") == record.id &&
        row.getString("walletGeneration") == record.journalId &&
        nativeJsonEqual(row.getJSONArray("portions").getJSONObject(index), portion)
    )
    val revision = row.getInt("revision")
    val local = guardedVaultJournal(context, record)
    val redeemId = "${segments[0]}:${index}:vault-withdraw"
    val base =
      if (policy is GuardedBasePolicy) guardedBaseWithdrawalJournal(context, record, portion)
      else null
    val redeem = base?.get(redeemId) ?: checkNotNull(local.guarded(redeemId))
    val canonical =
      if (base != null) canonicalBaseReceipt(base, redeemId, rpc)
      else {
        check(GuardedEoaTransport(local, rpc).status(redeemId) == "complete")
        guardedWithdrawalReceipt(rpc, portion, redeem.steps().last())
      }
    check(nativeJsonEqual(exit, canonical))
    val received = vaultReceiptReturnBudget(portion, canonical)
    val providerId = guardedProviderId(segments[0], index)
    val plan = saved.getJSONObject("plan")
    val data = plan.getJSONObject("proposal")
    val q = data.getJSONObject("quote")
    val tx = data.getJSONObject("transfer")
    val owner = portion.getString("recipient")
    val privateRecipient = portion.getString("privateRecipient")
    val asset = portion.getString("assetAddress")
    val token = portion.getJSONObject("descriptor").getJSONObject("asset")
    val chain = portion.getInt("chainId")
    val transfer = q.getString("amountAtoms")
    val deposit = q.getString("recipient")
    val returnsBefore = Math.multiplyExact(plan.getString("deadline").toLong(), 1000L)
    val renewals = row.optJSONObject("renewals")?.optJSONArray(id)
    val latest = renewals?.optJSONObject(renewals.length() - 1)
    val expiry = minOf(returnsBefore, latest?.getLong("expiresAtMs") ?: row.getLong("expiresAtMs"))
    check(
      saved.getString("operationId") == id &&
        saved.getString("exitTransactionHash") == canonical.getString("transactionHash") &&
        saved.getString("originalNonce") ==
          (if (base != null) tx.getString("originalEntryPointNonce")
          else tx.getLong("nonce").toString()) &&
        saved.getString("baselineEnvelope").isNotBlank()
    )
    check(
      nativeJsonEqual(plan.get("vault"), portion.get("vault")) &&
        nativeJsonEqual(plan.get("descriptor"), portion.get("descriptor")) &&
        q.getString("operationId") == providerId &&
        plan.getString("operationId") == providerId &&
        q.getInt("revision") == plan.getInt("revision") &&
        q.getInt("revision") == saved.getInt("revision") &&
        q.getInt("chainId") == chain &&
        q.getString("token").equals(asset, true) &&
        q.getString("confidentialAccount").equals(privateRecipient, true) &&
        q.getString("refundOwner").equals(owner, true) &&
        q.getString("originAsset") == token.getString("assetId") &&
        depositAtoms(q.getString("minimumCreditAtoms"), true) >=
          depositAtoms(portion.getString("minimumPrivateCreditAtoms"), true) &&
        (if (base != null)
          baseReturnTransferAmount(received, asset, tx.getString("maximumFeeUsdcAtoms")) == transfer
        else received == transfer) &&
        tx.getInt("chainId") == chain &&
        tx.getString("from").equals(owner, true) &&
        tx.getString("to").equals(asset, true) &&
        tx.getString("data").lowercase() ==
          "0xa9059cbb" + earnAddressWord(deposit) + earnNumberWord(transfer) &&
        tx.getString("value") == "0"
    )
    val spent =
      if (base != null) depositAtoms(canonical.getString("actualGasFeeTokenAtoms"))
      else redeem.steps().sumOf { depositAtoms(it.getString("actualFeeWei")) }
    val remaining = depositAtoms(portion.getString("maximumGasFeeAtoms")) - spent
    check(
      depositAtoms(
        tx.getString(if (base != null) "maximumFeeUsdcAtoms" else "maximumGasCostWei"),
        true,
      ) <= remaining
    )
    val cycle =
      JSONArray(record.earnCycles).objects().single {
        it.getInt("cycleIndex") == portion.getInt("cycleIndex")
      }
    val slot = portion.getInt("investmentSlot")
    val source = earnDepositJournal(context, record).get(cycle.getString("depositJourneyId"))
    check(
      source.getString("intentId") == portion.getString("intentId") &&
        nativeJsonEqual(source.get("vaultRef"), portion.get("vault")) &&
        recordForCycle(record, cycle).use { cycleAddresses(it)[slot] }.equals(owner, true) &&
        sharedConfidential(record).equals(privateRecipient, true)
    )
    val scope =
      JSONObject()
        .put("vault", portion.get("vault"))
        .put("walletGeneration", record.journalId)
        .put("intentId", portion.getString("intentId"))
        .put("cycleIndex", cycle.getInt("cycleIndex"))
        .put("investmentSlot", slot)
        .put("exitTransactionHash", canonical.getString("transactionHash"))
        .put("exitBlockHash", canonical.getString("blockHash"))
        .put("sourceOwner", owner)
        .put("receivedAssetsAtoms", received)
        .put("transferAtoms", transfer)
        .put("assetFeeAtoms", "0")
        .put("maximumAssetFeeAtoms", portion.getString("maximumAssetFeeAtoms"))
        .put("minimumPrivateCreditAtoms", q.getString("minimumCreditAtoms"))
        .put("originalNonce", saved.getString("originalNonce"))
        .put("privateAssetId", EARN_PRIVATE_ASSET)
    if (base != null)
      scope
        .put("transferTransport", "entrypoint-v0.8")
        .put("maximumGasFeeUsdcAtoms", tx.getString("maximumFeeUsdcAtoms"))
    val binding =
      NativeEarnQuoteBinding(
        providerId,
        q.getLong("revision").toULong(),
        q.getString("quoteId"),
        chain.toULong(),
        asset,
        deposit,
        transfer,
        privateRecipient,
        owner,
        q.getLong("expiresAt").toULong(),
        earnHash(plan.getString("nativeTlsBodyHash")),
        nativeEarnFeePolicy(
          q,
          "providerFeeBps",
          policy.privateReturnFeeRoute
            ?: when (chain) {
              1 -> "returnUsdc"
              4663 -> "returnRobinhood"
              else -> policy.payoutAsset.getString("feeRoute").replaceFirst("payout", "return")
            },
        ),
      )
    val frozen =
      JSONObject(portion.toString())
        .put("operationId", id)
        .put("parentId", segments[0])
        .put("kind", "private-return")
        .put("signerOperationId", providerId)
        .put("expectedFrom", owner)
        .put("vaultRef", portion.get("vault"))
        .put("amountAtoms", transfer)
        .put("depositAddress", deposit)
        .put("maximumGasFeeAtoms", remaining.toString())
    if (policy is GuardedBasePolicy) {
      executeGuardedBaseVaultChild(
        context,
        record,
        policy,
        source,
        slot,
        id,
        plan,
        frozen,
        tx.getString("maximumFeeUsdcAtoms"),
        "0",
        false,
        assertCanSign,
        GuardedReturnAuthorization(scope, binding),
      )
      return
    }
    val terms =
      JSONObject()
        .put("operationId", providerId)
        .put("revision", q.getInt("revision"))
        .put("action", "private-return")
        .put("assetsAtoms", transfer)
        .put("sharesAtoms", "0")
        .put("minimumSharesAtoms", "0")
        .put("minimumAssetsAtoms", "0")
        .put("maximumSharesAtoms", "0")
        .put("nonce", tx.getLong("nonce"))
        .put("gasLimits", JSONArray().put(tx.getString("gasLimit").toLong()))
        .put("maxFeePerGasWei", tx.getString("maxFeePerGasWei"))
        .put("priorityFeePerGasWei", tx.getString("priorityFeePerGasWei"))
        .put("maximumGasCostWei", tx.getString("maximumGasCostWei"))
        .put("withdrawalReserveWei", "0")
        .put("expiresAtMs", expiry)
    fun current() {
      check(
        System.currentTimeMillis() < expiry &&
          parent.vaultSelection(segments[0]).getInt("revision") == revision
      )
    }
    GuardedVaultSigner(local, policy, false, rpc)
      .signNext(
        source.getString("sealedRegistry"),
        JSONObject(cycle.toString()).put("investmentSlot", slot),
        frozen,
        terms,
        record.entropy.copyOf(),
        { _, _ ->
          current()
          assertCanSign()
        },
        {
          current()
          assertCanSign()
        },
        { current() },
        { calls ->
          check(calls.single().getString("data").equals(tx.getString("data"), true))
          JSONObject().put("returnRevision", q.getInt("revision"))
        },
        GuardedReturnAuthorization(scope, binding),
      )
  }
}
