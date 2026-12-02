package io.gizu.storedwallet

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import uniffi.gizu_stored_signer_core.EarnReadAuthentication
import uniffi.gizu_stored_signer_core.EarnVaultReturnAuthorizationV3

internal suspend fun guardedPrivateRead(
  record: WalletRecord,
  expected: String,
): EarnReadAuthentication {
  check(
    record.verified &&
      !record.earnRecoveryRequired &&
      expected.equals(sharedConfidential(record), true)
  )
  val started = System.currentTimeMillis()
  val salt = ConfidentialBalance().salt()
  val random = ByteArray(7).also(java.security.SecureRandom()::nextBytes)
  return cycleReadAuth(
    record,
    salt,
    random,
    started.toULong(),
    System.currentTimeMillis().toULong(),
    expected,
  )
}

internal class GuardedReturnPlanner(
  private val context: Context,
  private val rpc: TransferRpc,
  private val gateway: GuardedVaultGateway = GuardedVaultGateway(),
) {
  suspend fun prepare(
    record: WalletRecord,
    child: String,
    receipt: JSONObject,
    expiry: Long,
    authorize: suspend (JSONObject) -> Unit,
  ): JSONObject {
    val pieces = child.split(':')
    check(pieces.size == 3 && pieces[2] == "private-return")
    val index = pieces[1].toInt()
    val parent = vaultSelectionJournal(context, record)
    val row = parent.vaultSelection(pieces[0])
    val part = row.getJSONArray("portions").getJSONObject(index)
    val journal = guardedVaultJournal(context, record)
    val redeemId = "${pieces[0]}:$index:vault-withdraw"
    val base =
      if (part.optString("transportKind") == "entrypoint-v0.8")
        guardedBaseWithdrawalJournal(context, record, part)
      else null
    val redeem = base?.get(redeemId) ?: checkNotNull(journal.guarded(redeemId))
    val exit =
      if (base != null) {
        check(guardedBaseChildStatus(base, child) == "prepared")
        canonicalBaseReceipt(base, redeemId, rpc)
      } else {
        check(
          GuardedEoaTransport(journal, rpc).status(redeemId) == "complete" &&
            GuardedEoaTransport(journal, rpc).status(child) == "prepared"
        )
        guardedWithdrawalReceipt(rpc, part, redeem.steps().last())
      }
    check(nativeJsonEqual(receipt, exit))
    val hash = exit.getString("transactionHash")
    val amount = vaultReceiptReturnBudget(part, exit)
    val quotes = earnQuoteJournal(context, record)
    val old = quotes.latestGuarded(child, "guarded-return-v3")
    if (old != null) {
      check(old.getString("exitTransactionHash") == hash)
      if (old.getLong("expiresAtMs") > System.currentTimeMillis()) return old
    }
    val exitEvidence =
      if (base == null) redeem.getJSONObject("reviewEvidence")
      else redeem.getJSONObject("proposal").getJSONObject("vaultPlan")
    val id = guardedProviderId(pieces[0], index)
    check(exitEvidence.getString("operationId") == id)
    val intentKey = child + ":request"
    val previousRequest = quotes.latestGuarded(intentKey, "guarded-return-request")
    val candidateRevision =
      old?.let { Math.addExact(it.getInt("revision"), 1) } ?: exitEvidence.getInt("revision")
    val reusable =
      previousRequest?.takeIf {
        it.getInt("revision") >= candidateRevision &&
          it.getLong("expiresAtMs") > System.currentTimeMillis()
      }
    val revision =
      reusable?.getInt("revision")
        ?: maxOf(candidateRevision, Math.addExact(previousRequest?.getInt("revision") ?: 0, 1))
    val owner = part.getString("recipient")
    val privateRecipient = part.getString("privateRecipient")
    val gasLimit =
      depositAtoms(part.getString("maximumGasFeeAtoms")) -
        (if (base != null) depositAtoms(exit.getString("actualGasFeeTokenAtoms"))
        else redeem.steps().sumOf { depositAtoms(it.getString("actualFeeWei")) })
    val assetFee = depositAtoms(part.getString("maximumAssetFeeAtoms"))
    val maxBps =
      (assetFee * 10000.toBigInteger() / depositAtoms(amount, true))
        .min(100.toBigInteger())
        .intValueExact()
    val cycle =
      JSONArray(record.earnCycles).objects().single {
        it.getInt("cycleIndex") == part.getInt("cycleIndex")
      }
    val slot = part.getInt("investmentSlot")
    val source = earnDepositJournal(context, record).get(cycle.getString("depositJourneyId"))
    check(
      nativeJsonEqual(cycle.get("vaultRef"), part.get("vault")) &&
        source.getString("intentId") == part.getString("intentId") &&
        row.getString("walletGeneration") == record.journalId &&
        source.getString("generation") == record.journalId &&
        recordForCycle(record, cycle).use { cycleAddresses(it)[slot] }.equals(owner, true) &&
        sharedConfidential(record).equals(privateRecipient, true)
    )
    val deadline =
      reusable?.getJSONObject("request")?.getString("deadline")?.toLong()
        ?: (minOf(expiry, System.currentTimeMillis() + 600000L) / 1000)
    val request =
      JSONObject()
        .put("vault", part.get("vault"))
        .put("operationId", id)
        .put("revision", revision)
        .put("owner", owner.lowercase())
        .put("confidentialAccount", privateRecipient.lowercase())
        .put("exitTransactionHash", hash)
        .put("assetsAtoms", amount)
        .put("minCreditUsdcAtoms", part.getString("minimumPrivateCreditAtoms"))
        .put("maxProviderFeeBps", maxBps)
        .put("maxGasCostAtoms", gasLimit.toString())
        .put("deadline", deadline.toString())
    if (base != null) {
      val cap = gasLimit.min(depositAtoms(part.getString("maximumReturnFeeUsdcAtoms"), true))
      check(cap.signum() > 0)
      request
        .put("exitUserOperationHash", exit.get("userOperationHash"))
        .put(
          "returnTransport",
          JSONObject().put("kind", "entrypoint-v0.8").put("maximumFeeTokenAtoms", cap.toString()),
        )
    }
    val registry = source.getString("sealedRegistry")
    if (reusable != null) check(nativeJsonEqual(reusable.get("request"), request))
    authorize(request)
    val signature =
      reusable?.getString("signature")
        ?: EarnVaultReturnAuthorizationV3(
            registry,
            JSONObject(cycle.toString()).put("investmentSlot", slot).toString(),
            request.toString(),
            record.entropy,
          )
          .use { signer ->
            authorize(request)
            check(parent.vaultSelection(pieces[0]).getInt("revision") == row.getInt("revision"))
            signer.approve(signer.reviewHash())
            JSONObject(signer.sign()).getString("signature")
          }
    if (reusable == null)
      quotes.saveGuardedLocal(
        JSONObject()
          .put("operationId", intentKey)
          .put("revision", revision)
          .put("kind", "guarded-return-request")
          .put("expiresAtMs", Math.multiplyExact(deadline, 1000L))
          .put("request", request)
          .put("signature", signature)
      )
    val plan =
      gateway.plan(
        JSONObject(request.toString())
          .put("action", "private-return")
          .put("earnContractVersion", 3)
          .put("sealedRegistryJson", registry)
          .put("receiptEnvelope", exitEvidence.getString("receiptEnvelope"))
          .put("ownerSignature", signature)
          .also {
            if (base != null)
              it.put(
                "exitSponsorEnvelope",
                redeem.getJSONObject("proposal").get("exitSponsorEnvelope"),
              )
          },
        part.getJSONObject("descriptor"),
      )
    val payload = plan.getJSONObject("proposal")
    val q = payload.getJSONObject("quote")
    val tx = payload.getJSONObject("transfer")
    val nonce =
      if (base != null) tx.getString("originalEntryPointNonce") else tx.getLong("nonce").toString()
    check(old == null || old.getString("originalNonce") == nonce)
    check(
      q.getString("amountAtoms") == (if (base != null) tx.getString("transferAtoms") else amount) &&
        q.getString("operationId") == id &&
        q.getInt("revision") == revision &&
        q.getString("refundOwner").equals(owner, true) &&
        q.getString("confidentialAccount").equals(privateRecipient, true) &&
        q.getInt("providerFeeBps") in 0..maxBps &&
        depositAtoms(q.getString("minimumCreditAtoms"), true) >=
          depositAtoms(part.getString("minimumPrivateCreditAtoms"), true) &&
        (if (base != null)
          tx.getString("kind") == "entrypoint-v0.8" &&
            tx.getString("receivedAssetsAtoms") == amount &&
            tx.getString("maximumFeeUsdcAtoms") ==
              request.getJSONObject("returnTransport").getString("maximumFeeTokenAtoms") &&
            baseReturnTransferAmount(
              amount,
              part.getJSONObject("descriptor").getJSONObject("asset").getString("address"),
              tx.getString("maximumFeeUsdcAtoms"),
            ) == tx.getString("transferAtoms")
        else depositAtoms(tx.getString("maximumGasCostWei"), true) <= gasLimit)
    )
    val baseline =
      readNativeSponsoredBaseline(guardedPrivateRead(record, privateRecipient), privateRecipient)
    val entry =
      JSONObject()
        .put("kind", "guarded-return-v3")
        .put("operationId", child)
        .put("revision", revision)
        .put("recoveryEnvelope", plan.getString("recoveryEnvelope"))
        .put("plan", plan)
        .put("originalNonce", nonce)
        .put("baselineEnvelope", baseline.getString("baselineEnvelope"))
        .put("exitTransactionHash", hash)
        .put("expiresAtMs", Math.multiplyExact(plan.getString("deadline").toLong(), 1000L))
    quotes.save(entry)
    return entry
  }
}
