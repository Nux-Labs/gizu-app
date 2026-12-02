package io.gizu.storedwallet

import android.app.Activity
import android.content.Context
import java.util.UUID
import kotlinx.coroutines.ensureActive
import org.json.JSONArray
import org.json.JSONObject
import uniffi.gizu_stored_signer_core.EarnNextAction
import uniffi.gizu_stored_signer_core.nextEarnAction
import uniffi.gizu_stored_signer_core.resolveSealedEarnVault

/**
 * A compiled adapter must obtain capacities at a canonical block and quote a guarded, exact-share
 * redemption, retained gas reserve and a bounded return to the private account.
 */
internal interface GuardedWithdrawalPolicy : EarnVaultRuntimePolicy {
  /**
   * Opens an observer bound to the saved wallet and withdrawal. The host supplies the passkey
   * authorization for this immutable review before the driver activates its child grant.
   */
  fun children(
    activity: Activity,
    store: WalletStore,
    snapshot: JSONObject,
  ): GuardedWithdrawalChildren

  fun childrenWithSession(
    activity: Activity,
    store: WalletStore,
    snapshot: JSONObject,
    read: (WalletRecord) -> Unit,
  ): GuardedWithdrawalChildren = children(activity, store, snapshot)

  suspend fun capacity(descriptor: JSONObject, recipient: String): Pair<String, String>

  suspend fun scopedCapacity(
    descriptor: JSONObject,
    recipient: String,
    sealedRegistry: String?,
  ): Pair<String, String> = capacity(descriptor, recipient)

  suspend fun quote(capacity: JSONObject, amountAtoms: String): GuardedPortionQuote
}

internal interface GuardedWithdrawalChildren {
  fun status(id: String): String

  suspend fun prepareReturn(
    id: String,
    portion: JSONObject,
    receipt: JSONObject,
    expiresAtMs: Long,
  ) {}

  fun hasFinalizedApprovalPrefix(id: String): Boolean = false

  suspend fun canRetrySigned(id: String): Boolean = false

  suspend fun retrySigned(id: String, authorize: suspend () -> Unit) {}

  fun quoteExpired(id: String): Boolean = false

  suspend fun canonicalReceipt(redeemId: String): JSONObject

  /** A non-spending settlement read. It may record completion in the existing credit child. */
  suspend fun observeCredit(creditId: String)

  suspend fun authenticatedPrivateCredit(creditId: String, privateRecipient: String): String

  suspend fun authorize()

  /** Reads the exact private child journal proposal that execute must consume. */
  fun returnSpend(id: String): GuardedReturnSpend

  /**
   * Uses the original child journal and archived provider revisions. An unknown or signed candidate
   * must be reported by status and reconciled, never replaced here.
   */
  suspend fun renewUnsigned(
    id: String,
    portion: JSONObject,
    exitReceipt: JSONObject?,
  ): GuardedWithdrawalCandidate

  fun originalNonce(id: String): String

  fun currentProposalDigest(id: String): String

  suspend fun execute(
    id: String,
    portion: JSONObject,
    receiptBudgetAtoms: String?,
    reviewedReturn: GuardedReturnSpend?,
    assertCanSign: suspend () -> Unit,
  )

  suspend fun reconcile(id: String)
}

/**
 * An EOA adapter supplies its original signed child row and provider-authenticated observation. The
 * shared receipt reader enforces exact transaction calldata, canonical finality and log amounts.
 */
internal abstract class GuardedEoaWithdrawalChildren(
  private val rpc: TransferRpc,
  private val snapshot: JSONObject,
) : GuardedWithdrawalChildren {
  protected abstract fun signedRedeemStep(id: String): JSONObject

  /**
   * Expected fields and both route seals come from the encrypted child. signedRead comes from the
   * normal native private-read authentication ceremony.
   */
  protected abstract suspend fun minimumRead(creditId: String): GuardedMinimumRead

  private fun portion(child: String, engine: String): Pair<JSONObject, String> {
    val parts = child.split(':')
    check(parts.size == 3 && parts[0] == snapshot.getString("withdrawalId") && parts[2] == engine)
    val index = parts[1].toInt()
    check(index.toString() == parts[1])
    return snapshot.getJSONArray("portions").getJSONObject(index) to
      "${parts[0]}:${parts[1]}:vault-withdraw"
  }

  override suspend fun canonicalReceipt(redeemId: String): JSONObject {
    val (p, id) = portion(redeemId, "vault-withdraw")
    return guardedWithdrawalReceipt(rpc, p, signedRedeemStep(id))
  }

  final override suspend fun authenticatedPrivateCredit(
    creditId: String,
    privateRecipient: String,
  ): String {
    val (p, redeemId) = portion(creditId, "verify-credit")
    check(p.getString("privateRecipient").equals(privateRecipient, true))
    val exit = canonicalReceipt(redeemId)
    val read = minimumRead(creditId)
    val expected = read.expected
    val proof = readVaultMinimumEvidence(read)
    return validateVaultMinimumReturn(
        proof,
        expected,
        p,
        exit.getString("transactionHash"),
        System.currentTimeMillis(),
      )
      .getString("verifiedMinimumAtoms")
  }
}

internal data class GuardedWithdrawalCandidate(
  val nonce: String,
  val revision: Int,
  val digest: String,
  val expiresAtMs: Long,
  val target: String,
  val minimumPrivateCreditAtoms: String,
  val exitTransactionHash: String?,
)

internal data class GuardedPortionQuote(
  val shares: String,
  val minimumAssets: String,
  val assetFee: String,
  val gasFee: String,
  val minimumPrivateCredit: String,
  val expiresAtMs: Long,
)

/** Progress revisions change while the original reviewed financial terms remain immutable. */
internal fun guardedWithdrawalApprovalDigest(snapshot: JSONObject): String {
  val terms = JSONObject()
  for (field in
    listOf(
      "walletId",
      "walletGeneration",
      "withdrawalId",
      "vault",
      "descriptor",
      "gasAsset",
      "requestKind",
      "amountAtoms",
      "minimumPrivateCreditAtoms",
      "expiresAtMs",
      "portions",
    )) {
    terms.put(field, snapshot.get(field))
  }
  snapshot.optJSONObject("activeRenewal")?.let { terms.put("activeRenewal", it) }
  return utf8EarnHash(depositCanonical(terms))
}

internal fun withdrawalReviewDeadline(review: JSONObject) =
  review.optJSONObject("activeRenewal")?.getLong("expiresAtMs") ?: review.getLong("expiresAtMs")

internal fun guardedWithdrawalReview(row: JSONObject): String = buildString {
  val d = row.getJSONObject("descriptor")
  val asset = d.getJSONObject("asset")
  val gas = row.getJSONObject("gasAsset")
  appendLine("Vault ${d.getString("address")} on chain ${d.getInt("chainId")}")
  appendLine(
    "Underlying ${asset.getString("symbol")} ${asset.getString("address")} (${asset.getInt("decimals")} decimals)"
  )
  appendLine(
    "Withdraw ${row.getString("amountAtoms")} underlying atoms. Receive at least ${row.getString("minimumPrivateCreditAtoms")} private USDC atoms on Base."
  )
  row.optJSONObject("activeRenewal")?.let { renewed ->
    appendLine("Renew only ${renewed.getString("childId")} at nonce ${renewed.getString("nonce")}.")
    appendLine(
      "Destination ${renewed.getString("target")}. Valid until ${java.util.Date(renewed.getLong("expiresAtMs"))}."
    )
    if (renewed.has("exitTransactionHash"))
      appendLine(
        "Confirmed exit ${renewed.getString("exitTransactionHash")}. Transfer ${renewed.getString("transferAtoms")} underlying atoms. Asset fee ${renewed.getString("assetFeeAtoms")}. Total gas allowance ${renewed.getString("totalGasFeeAtoms")} gas atoms. Private minimum ${renewed.getString("minimumPrivateCreditAtoms")} USDC atoms."
      )
  }
  for (p in row.getJSONArray("portions").objects()) {
    appendLine(
      "Investment ${p.getString("recipient")}: burn ${p.getString("selectedSharesAtoms")} share atoms (${d.getInt("shareDecimals")} decimals), receive at least ${p.getString("minimumAssetsAtoms")} underlying atoms."
    )
    appendLine(
      "Return to ${p.getString("privateRecipient")}. Maximum fees: ${p.getString("maximumAssetFeeAtoms")} underlying atoms and ${p.getString("maximumGasFeeAtoms")} ${gas.getString("symbol")} atoms."
    )
  }
}

internal fun vaultSelectionJournal(context: Context, record: WalletRecord): EarnWithdrawalJournal {
  check(record.verified && !record.earnRecoveryRequired)
  return EarnWithdrawalJournal(
    AndroidWalletFile(context, "gizu-earn-withdrawal-${record.journalId}.enc", 4 * 1024 * 1024),
    { checkNotNull(AndroidWalletKeys().existing()) },
    record.id,
    record.journalId,
  )
}

internal class EarnVaultWithdrawalV3(
  private val policies: Map<EarnVaultRouteKey, GuardedWithdrawalPolicy> = releaseEarnVaultPolicies,
  private val resolve: (String, String) -> String = ::resolveSealedEarnVault,
  private val now: () -> Long = System::currentTimeMillis,
  private val historicalRegistry: suspend () -> String = {
    EarnDepositGateway().vaultCapabilities().getJSONObject("registry").toString()
  },
) {
  private fun policy(descriptor: JSONObject) =
    checkNotNull(policies[EarnVaultRouteKey.from(descriptor)]) {
      "No qualified guarded withdrawal and private return for this vault"
    }

  suspend fun positions(
    record: WalletRecord,
    rows: List<JSONObject>,
    ref: JSONObject,
    historical: List<Map<String, Any>> = emptyList(),
  ): List<JSONObject> {
    check(policies.isNotEmpty()) {
      "No qualified guarded withdrawal and private return for this vault"
    }
    val result = mutableListOf<JSONObject>()
    fun readDescriptor(registry: String): JSONObject {
      val snap = JSONObject(resolve(registry, ref.toString()))
      val descriptor = snap.getJSONObject("descriptor")
      val p = policy(descriptor)
      p.requireTuple(descriptor, snap.getJSONObject("policy"))
      check(
        descriptor.getString("executionPolicyId") == p.policyId &&
          descriptor.getString("vaultId") == ref.getString("vaultId") &&
          descriptor.getString("descriptorHash") == ref.getString("descriptorHash")
      )
      return descriptor
    }
    val cycles =
      JSONArray(record.earnCycles).objects().ifEmpty {
        if (record.earnChain == 0) emptyList()
        else
          listOf(
            JSONObject().put("cycleIndex", record.earnCycleIndex).put("chainId", record.earnChain)
          )
      }
    for (cycle in cycles.sortedBy { it.getInt("cycleIndex") }) {
      val index = cycle.getInt("cycleIndex")
      val legacy = !cycle.has("vaultRef")
      val history = historical.filter { it["cycleIndex"] == index }
      val row: JSONObject?
      val descriptor: JSONObject
      if (legacy) {
        val profile =
          when (cycle.getInt("chainId")) {
            1 -> "ethereum-usdc"
            4663 -> "robinhood-usdg"
            else -> continue
          }
        if (uniffi.gizu_stored_signer_core.resolveLegacyVault(profile) != ref.getString("vaultId"))
          continue
        check(history.none { it["activity"] == "pending" || it["withdrawalAttention"] != null }) {
          "Finish the pending historical operation before preparing a withdrawal"
        }
        if (history.none { it["activity"] == "invested" }) continue
        row = null
        descriptor = readDescriptor(historicalRegistry())
      } else {
        if (!nativeJsonEqual(cycle.opt("vaultRef"), ref)) continue
        row = rows.single { it.getString("journeyId") == cycle.getString("depositJourneyId") }
        check(
          row.getString("walletId") == record.id && row.getString("generation") == record.journalId
        )
        check(nativeJsonEqual(row.get("vaultRef"), ref))
        descriptor = readDescriptor(row.getString("sealedRegistry"))
        check(
          nativeJsonEqual(descriptor, row.get("descriptor")) &&
            nativeJsonEqual(descriptor, cycle.get("descriptor"))
        )
      }
      val chain = descriptor.getInt("chainId")
      val vault = descriptor.getString("address")
      val p = policy(descriptor)
      p.requireRuntime(descriptor)
      val owners = recordForCycle(record, cycle).use { cycleAddresses(it) }
      val destinations = row?.getJSONArray("destinations")?.objects()
      if (destinations != null) check(owners.size == destinations.size)
      for ((slot, owner) in owners.withIndex()) {
        val old =
          if (legacy)
            history.singleOrNull {
              it["activity"] == "invested" && (it["investmentSlot"] ?: 1) == slot
            } ?: continue
          else null
        if (destinations != null) check(destinations[slot].getString("address").equals(owner, true))
        val (assets, shares) = p.scopedCapacity(descriptor, owner, row?.getString("sealedRegistry"))
        if (depositAtoms(assets).signum() == 0 || depositAtoms(shares).signum() == 0) continue
        result +=
          JSONObject()
            .put("walletGeneration", record.journalId)
            .put("vault", ref)
            .put("descriptor", descriptor)
            .put(
              "gasAsset",
              row?.getJSONObject("gasAsset")
                ?: JSONObject().put("symbol", "ETH").put("decimals", 18),
            )
            .put("intentId", row?.getString("intentId") ?: old!!.getValue("intentId"))
            .put("cycleIndex", index)
            .also {
              if (!legacy || old!!.containsKey("investmentSlot")) it.put("investmentSlot", slot)
            }
            .put("assetsAtoms", assets)
            .put("capacitySharesAtoms", shares)
            .put("recipient", owner)
            .also {
              if (row != null) {
                it.put("journeyId", row.get("journeyId"))
                for (k in listOf("transportKind", "gasToken")) if (row.has(k)) it.put(k, row.get(k))
              }
            }
            .put("vaultAddress", vault)
            .put("chainId", chain)
            .put("privateRecipient", sharedConfidential(record))
            .put("router", p.routerAddress)
            .put("assetAddress", descriptor.getJSONObject("asset").getString("address"))
      }
    }
    return result
  }

  suspend fun prepare(
    record: WalletRecord,
    rows: List<JSONObject>,
    request: JSONObject,
    journal: EarnWithdrawalJournal,
    historical: List<Map<String, Any>> = emptyList(),
  ): JSONObject {
    check(
      request.keys().asSequence().all {
        it in setOf("vault", "amount", "earnContractVersion", "requestId")
      }
    )
    check(request.getInt("earnContractVersion") == 3)
    if (!request.has("requestId")) request.put("requestId", UUID.randomUUID().toString())
    check(request.getString("requestId").matches(Regex("[-a-zA-Z0-9_]{1,128}")))
    journal.existingVaultSelection(request)?.let {
      return it
    }
    val ref = request.getJSONObject("vault")
    val capacities = positions(record, rows, ref, historical)
    val registryByIntent =
      rows
        .filter {
          it.optInt("earnContractVersion") == 3 && nativeJsonEqual(it.opt("vaultRef"), ref)
        }
        .associate { it.getString("intentId") to it.getString("sealedRegistry") }
    capacities.forEach { part ->
      registryByIntent[part.getString("intentId")]?.let { part.put("previewRegistry", it) }
    }
    val fixed =
      freezeSelection(
        capacities,
        request.getJSONObject("amount"),
        policy(capacities.first().getJSONObject("descriptor")),
      )
    val first = capacities.first()
    return journal.reserveVaultSelection(request) {
      fixed
        .put("version", 3)
        .put("withdrawalId", "withdrawal_" + UUID.randomUUID().toString())
        .put("walletId", record.id)
        .put("walletGeneration", record.journalId)
        .put("requestKind", request.getJSONObject("amount").getString("kind"))
        .put("vault", ref)
        .put("descriptor", first.get("descriptor"))
        .put("gasAsset", first.get("gasAsset"))
        .put("revision", 1)
        .put("phase", "review")
    }
  }

  suspend fun advance(
    activity: Activity,
    store: WalletStore,
    journal: EarnWithdrawalJournal,
    id: String,
    revision: Int,
    resume: Boolean,
    readAuthority: (WalletRecord) -> Unit = { error("Native read session required") },
    authorize: suspend (JSONObject) -> Unit,
  ): JSONObject {
    val row = journal.vaultSelection(id)
    check(
      row.getString("walletId") == journal.walletId &&
        row.getString("walletGeneration") == journal.generation
    )
    val nativePolicy = policy(row.getJSONObject("descriptor"))
    val driver = nativePolicy.childrenWithSession(activity, store, row, readAuthority)
    return advanceChildren(
      journal,
      id,
      revision,
      driver,
      resume = resume,
      beforeSpend = { review ->
        if (review.optString("dispatchEngine") == "private-return") {
          val token = row.getJSONObject("descriptor").getJSONObject("asset").getString("address")
          check(
            token in nativePolicy.supportedAssets &&
              nativePolicy.runtimeHash(nativePolicy.key.chainId, token) ==
                nativePolicy.codeHashes.getValue(token)
          )
        } else nativePolicy.requireRuntime(row.getJSONObject("descriptor"))
        authorize(review)
      },
    )
  }

  suspend fun observe(
    activity: Activity,
    store: WalletStore,
    journal: EarnWithdrawalJournal,
    id: String,
    readAuthority: (WalletRecord) -> Unit = { error("Native read session required") },
  ): JSONObject {
    val row = journal.vaultSelection(id)
    if (row.getString("phase") !in setOf("withdrawing", "returning")) return row
    val observer =
      policy(row.getJSONObject("descriptor"))
        .childrenWithSession(activity, store, row, readAuthority)
    return advanceChildren(journal, id, row.getInt("revision"), observer, observeOnly = true)
  }

  internal suspend fun advanceChildren(
    journal: EarnWithdrawalJournal,
    id: String,
    revision: Int,
    driver: GuardedWithdrawalChildren,
    resume: Boolean = false,
    observeOnly: Boolean = false,
    beforeSpend: suspend (JSONObject) -> Unit = {},
  ): JSONObject {
    var row = journal.vaultSelection(id)
    check(row.getInt("revision") == revision)
    if (row.getString("phase") == "completed") return row
    check(row.getString("phase") != "cancelled")
    if (row.getString("phase") == "paused")
      check(
        resume &&
          !observeOnly &&
          row.optString("pauseReason") in setOf("cancelled", "approvalRequired")
      )

    var approved = false
    val observations = row.optJSONObject("observed") ?: JSONObject()
    for ((index, portion) in row.getJSONArray("portions").objects().withIndex()) {
      val redeem = "${id}:${index}:vault-withdraw"
      val credit = "${id}:${index}:verify-credit"
      for (attempt in 0 until 8) {
        val states = JSONArray()
        for (engine in listOf("vault-withdraw", "private-return", "verify-credit")) {
          val child = "${id}:${index}:${engine}"
          val status = driver.status(child)
          val previous = observations.optString(child, "prepared")
          check(
            previous == "prepared" ||
              previous == status ||
              previous in setOf("signed", "submitted", "uncertain") &&
                (status in setOf("submitted", "uncertain", "complete", "failed") ||
                  status == "prepared" &&
                    engine == "vault-withdraw" &&
                    driver.hasFinalizedApprovalPrefix(child))
          )
          states.put(JSONObject().put("childId", child).put("engine", engine).put("status", status))
          observations.put(child, status)
        }
        val action =
          nextEarnAction(
            JSONObject().put("earnContractVersion", 3).put("children", states).toString()
          )
        if (action == EarnNextAction.Complete) {
          vaultReceiptReturnBudget(portion, driver.canonicalReceipt(redeem))
          val renewed = row.optJSONObject("renewals")?.optJSONArray("${id}:${index}:private-return")
          val floor =
            renewed?.optJSONObject(renewed.length() - 1)?.getString("minimumPrivateCreditAtoms")
              ?: portion.getString("minimumPrivateCreditAtoms")
          check(
            depositAtoms(
              driver.authenticatedPrivateCredit(credit, portion.getString("privateRecipient")),
              true,
            ) >= depositAtoms(floor, true)
          )
          break
        }
        if (action is EarnNextAction.RecoveryRequired)
          return journal.markVaultProgress(id, row.getInt("revision"), "paused", observations)
        if (observeOnly && action is EarnNextAction.RunPrepared && action.childId != credit) {
          return journal.markVaultProgress(
            id,
            row.getInt("revision"),
            "paused",
            observations,
            "approvalRequired",
          )
        }
        val isRedeem = states.getJSONObject(0).getString("status") != "complete"
        val receipt =
          if (!isRedeem && action is EarnNextAction.RunPrepared) driver.canonicalReceipt(redeem)
          else null
        val budget = receipt?.let { vaultReceiptReturnBudget(portion, it) }
        var review = row
        var renewal: JSONObject? = null
        if (action is EarnNextAction.RunPrepared && action.childId != credit) {
          if (
            now() >= row.getLong("expiresAtMs") ||
              driver.quoteExpired(action.childId) ||
              row.optJSONObject("renewals")?.has(action.childId) == true
          ) {
            val child = action.childId
            val saved = row.optJSONObject("renewals")?.optJSONArray(child)
            renewal = saved?.optJSONObject(saved.length() - 1)
            if (renewal == null || now() >= renewal.getLong("expiresAtMs")) {
              check(driver.status(child) == "prepared")
              val candidate = driver.renewUnsigned(child, portion, receipt)
              check(
                driver.status(child) == "prepared" && candidate.nonce == driver.originalNonce(child)
              )
              depositAtoms(candidate.nonce)
              earnAddressWord(candidate.target)
              check(
                candidate.revision > (renewal?.getInt("revision") ?: 0) &&
                  (renewal == null || candidate.nonce == renewal.getString("nonce")) &&
                  candidate.expiresAtMs > now() &&
                  candidate.expiresAtMs <= 9007199254740991L &&
                  depositAtoms(candidate.minimumPrivateCreditAtoms, true) >=
                    depositAtoms(portion.getString("minimumPrivateCreditAtoms"), true)
              )
              val next =
                JSONObject()
                  .put("childId", child)
                  .put("nonce", candidate.nonce)
                  .put("revision", candidate.revision)
                  .put("digest", earnHash(candidate.digest))
                  .put("target", candidate.target)
                  .put("expiresAtMs", candidate.expiresAtMs)
                  .put("minimumPrivateCreditAtoms", candidate.minimumPrivateCreditAtoms)
              if (receipt != null) {
                val exit = earnHash(receipt.getString("transactionHash"))
                check(candidate.exitTransactionHash == exit)
                val spend = driver.returnSpend(child)
                requireVaultReturnSpend(portion, checkNotNull(budget), spend)
                next
                  .put("exitTransactionHash", exit)
                  .put("transferAtoms", spend.transferAtoms)
                  .put("assetFeeAtoms", spend.assetFeeAtoms)
                  .put("totalGasFeeAtoms", spend.totalGasFeeAtoms)
              } else {
                check(
                  candidate.exitTransactionHash == null &&
                    candidate.target.equals(portion.getString("router"), true)
                )
              }
              row = journal.saveVaultRenewal(id, row.getInt("revision"), next)
              renewal = next
            }
            check(
              driver.currentProposalDigest(child) == renewal.getString("digest") &&
                driver.originalNonce(child) == renewal.getString("nonce")
            )
            if (receipt != null)
              check(
                earnHash(receipt.getString("transactionHash")) ==
                  renewal.getString("exitTransactionHash")
              )
            review = JSONObject(row.toString()).put("activeRenewal", renewal)
          }
          review =
            JSONObject(review.toString())
              .put("dispatchEngine", action.childId.substringAfterLast(':'))
          val deadline = withdrawalReviewDeadline(review)
          check(now() < deadline)
          beforeSpend(review)
          check(now() < deadline)
          if (!approved || renewal != null) {
            driver.authorize()
            approved = true
          }
        }
        row =
          journal.markVaultProgress(
            id,
            row.getInt("revision"),
            if (isRedeem) "withdrawing" else "returning",
            observations,
          )
        if (action is EarnNextAction.Reconcile) {
          driver.reconcile(action.childId)
          if (driver.canRetrySigned(action.childId)) {
            if (observeOnly || now() >= withdrawalReviewDeadline(review))
              return journal.markVaultProgress(
                id,
                row.getInt("revision"),
                "paused",
                observations,
                if (now() >= withdrawalReviewDeadline(review)) "recoveryRequired"
                else "approvalRequired",
              )
            val retryReview =
              JSONObject(review.toString())
                .put("dispatchEngine", action.childId.substringAfterLast(':'))
            driver.retrySigned(action.childId) {
              check(
                journal.vaultSelection(id).getInt("revision") == row.getInt("revision") &&
                  now() < withdrawalReviewDeadline(retryReview)
              )
              beforeSpend(retryReview)
              check(
                journal.vaultSelection(id).getInt("revision") == row.getInt("revision") &&
                  now() < withdrawalReviewDeadline(retryReview)
              )
            }
          }
          return row
        }
        check(action is EarnNextAction.RunPrepared)
        if (action.childId == credit) {
          driver.observeCredit(credit)
          if (driver.status(credit) != "complete") return row
          continue
        }
        check(now() < withdrawalReviewDeadline(review))
        val returnSpend =
          if (action.childId.endsWith(":private-return")) {
            driver.prepareReturn(
              action.childId,
              portion,
              checkNotNull(receipt),
              withdrawalReviewDeadline(review),
            )
            driver.returnSpend(action.childId).also {
              requireVaultReturnSpend(portion, checkNotNull(budget), it)
              if (renewal != null)
                check(
                  it.transferAtoms == renewal.getString("transferAtoms") &&
                    it.assetFeeAtoms == renewal.getString("assetFeeAtoms") &&
                    it.totalGasFeeAtoms == renewal.getString("totalGasFeeAtoms")
                )
            }
          } else null
        val signingRevision = row.getInt("revision")
        driver.execute(action.childId, portion, budget, returnSpend) {
          check(action.childId != credit)
          kotlinx.coroutines.currentCoroutineContext().ensureActive()
          check(journal.vaultSelection(id).getInt("revision") == signingRevision)
          check(now() < withdrawalReviewDeadline(review))
          check(driver.status(action.childId) == "prepared")
          if (renewal != null)
            check(
              driver.currentProposalDigest(action.childId) == renewal.getString("digest") &&
                driver.originalNonce(action.childId) == renewal.getString("nonce")
            )
          beforeSpend(review)
          check(now() < withdrawalReviewDeadline(review))
          check(driver.status(action.childId) == "prepared")
          if (renewal != null)
            check(
              driver.currentProposalDigest(action.childId) == renewal.getString("digest") &&
                driver.originalNonce(action.childId) == renewal.getString("nonce")
            )
          check(journal.vaultSelection(id).getInt("revision") == signingRevision)
        }
        val after = driver.status(action.childId)
        check(after in setOf("signed", "submitted", "uncertain", "complete", "failed"))
        observations.put(action.childId, after)
        if (after != "complete")
          return journal.markVaultProgress(
            id,
            row.getInt("revision"),
            row.getString("phase"),
            observations,
          )
        check(attempt < 7)
      }
    }
    return journal.markVaultProgress(id, row.getInt("revision"), "completed", observations)
  }

  internal suspend fun freezeSelection(
    positions: List<JSONObject>,
    amount: JSONObject,
    policy: GuardedWithdrawalPolicy,
  ): JSONObject {
    check(positions.isNotEmpty() && positions.size <= 256)
    val available = positions.sumOf { depositAtoms(it.getString("assetsAtoms"), true) }
    val total =
      when (amount.getString("kind")) {
        "assets" ->
          depositAtoms(amount.getString("atoms"), true).also { check(amount.length() == 2) }
        "max" -> available.also { check(amount.length() == 1) }
        else -> error("Invalid withdrawal amount")
      }
    check(total.bitLength() <= 256 && total <= available)
    var remaining = total
    var minimum = java.math.BigInteger.ZERO
    var expiry = Long.MAX_VALUE
    val portions = JSONArray()
    for (capacity in positions) {
      if (remaining.signum() == 0) break
      val selected = remaining.min(depositAtoms(capacity.getString("assetsAtoms"), true))
      val quote = policy.quote(capacity, selected.toString())
      val portion =
        freezeVaultWithdrawalPortion(
          JSONObject(capacity.toString()).also { it.remove("previewRegistry") },
          selected.toString(),
          quote.shares,
          quote.minimumAssets,
          quote.assetFee,
          quote.gasFee,
        )
      minimum += depositAtoms(quote.minimumPrivateCredit, true)
      expiry = minOf(expiry, quote.expiresAtMs)
      portions.put(portion.put("minimumPrivateCreditAtoms", quote.minimumPrivateCredit))
      remaining -= selected
    }
    check(expiry > now() && minimum.bitLength() <= 256 && remaining.signum() == 0)
    return JSONObject()
      .put("amountAtoms", total.toString())
      .put("portions", portions)
      .put("minimumPrivateCreditAtoms", minimum.toString())
      .put("expiresAtMs", expiry)
  }
}
