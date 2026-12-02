package io.gizu.storedwallet

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import uniffi.gizu_stored_signer_core.EarnChildEngine

internal fun guardedDepositDeadline(row: JSONObject) =
  row.optLong("guardedApprovalExpiry", row.getJSONObject("review").getLong("expiresAtMs"))

/** Source funding has its own account, nonce ledger, and authenticated private credit. */
internal interface GuardedDepositFunding {
  fun sourceRow(id: String): JSONObject

  fun status(child: String, engine: EarnChildEngine): String

  fun creditedAtoms(): String

  suspend fun execute(child: String, engine: EarnChildEngine, grant: () -> Unit)

  suspend fun reconcile(child: String, engine: EarnChildEngine)
}

/**
 * A qualified chain supplies only its funding mechanism and native gas quote. Existing-balance gas
 * is observed by this driver; source provisioning must participate before tuple admission.
 */
internal class GuardedDepositDriver(
  private val context: Context,
  private val store: WalletStore,
  override val boundJourney: EarnVaultDepositBinding,
  private val runtime: EarnVaultRuntimePolicy,
  private val zeroReset: Boolean,
  private val feeCap: Int,
  private val funding: GuardedDepositFunding,
  private val gasQuote: suspend (JSONObject, Int, String) -> GuardedVaultGas,
  private val readAuthority: (WalletRecord) -> Unit,
  private val spendingAuthority: (EarnVaultDepositBinding) -> Unit,
  private val rpc: TransferRpc = guardedEoaRpc(runtime.key.chainId),
) : EarnVaultDepositChildDriver {
  override val usesJointPayoutReceipts = true

  private fun <T> withRecord(f: (WalletRecord) -> T) =
    store.load().use { r ->
      check(
        r.verified &&
          !r.earnRecoveryRequired &&
          !r.discoveryRecoveryRequired &&
          r.journalId == boundJourney.generation
      )
      f(r)
    }

  private fun row() = withRecord { r ->
    earnDepositJournal(context, r).get(boundJourney.journeyId).also {
      check(it.getString("walletId") == r.id && EarnVaultDepositBinding.fromRow(it) == boundJourney)
    }
  }

  private fun baseJournal(slot: Int) = withRecord { r -> baseChildJournal(context, r, row(), slot) }

  private fun vaults() = withRecord { guardedVaultJournal(context, it) }

  private fun payouts() = withRecord { guardedPayoutJournal(context, it) }

  private fun ids(row: JSONObject, engine: EarnChildEngine) =
    row
      .getJSONArray("vaultChildren")
      .objects()
      .filter {
        it.getString("engine") == engine.name.lowercase(java.util.Locale.ROOT).replace('_', '-')
      }
      .map { it.getString("childId") }

  private fun sequence(id: String, engine: EarnChildEngine) =
    ids(row(), engine).indexOf(id).also { check(it >= 0) }

  override fun finalizedAllowancePrefix(childId: String): Boolean {
    val steps = vaults().guarded(childId)?.steps() ?: return false
    val done = steps.takeWhile { it.getString("status") == "finalized" }
    val remaining = steps.drop(done.size)
    return done.isNotEmpty() &&
      done.all { it.getString("data").startsWith("0x095ea7b3") } &&
      remaining.isNotEmpty() &&
      remaining.all { !it.has("raw") && it.getString("status") == "planned" }
  }

  override fun durableStatus(childId: String, engine: EarnChildEngine): String {
    val slot = sequence(childId, engine)
    return when (engine) {
      EarnChildEngine.SOURCE_FUNDING,
      EarnChildEngine.PRIVATE_CREDIT -> funding.status(childId, engine)
      EarnChildEngine.PRIVATE_PAYOUT -> {
        val op =
          payouts().all().singleOrNull { it.getString("operationId") == childId }
            ?: return "prepared"
        check(
          nativeJsonEqual(op.getJSONObject("vaultScope").get("vaultRef"), row().get("vaultRef"))
        )
        when (op.getString("status")) {
          "paid" -> "complete"
          "submitted" -> "submitted"
          "submissionUnknown" -> "uncertain"
          "planned" -> "prepared"
          else -> "failed"
        }
      }
      EarnChildEngine.GAS_BOOTSTRAP ->
        if (row().optJSONObject("guardedGasObserved")?.has(childId) == true) "complete"
        else "prepared"
      EarnChildEngine.VAULT_DEPOSIT ->
        if (runtime is GuardedBasePolicy) guardedBaseChildStatus(baseJournal(slot), childId)
        else GuardedEoaTransport(vaults(), rpc).status(childId)
      EarnChildEngine.VERIFY_SHARES ->
        if (verifiedInvestments().containsKey(slot)) "complete" else "prepared"
      else -> error("Invalid deposit stage")
    }
  }

  override fun verifiedCreditAtoms() = funding.creditedAtoms()

  override fun verifiedPayouts(): Map<Int, String> {
    val row = row()
    val slots = row.getJSONArray("destinations").length()
    val journal = payouts().all().associateBy { it.getString("operationId") }
    return (0 until slots)
      .mapNotNull { slot ->
        val children =
          guardedPayoutLegs(row.getJSONObject("review"))
            .filter {
              it.slot == slot &&
                it.allocation.optJSONObject("suballocation")?.optString("purpose") != "gas-reserve"
            }
            .map { journal[it.id] }
        if (
          children.isEmpty() ||
            children.any { it == null || it.getString("status") != "paid" || !it.has("groupId") }
        )
          null
        else
          slot to children.sumOf { depositAtoms(it!!.getString("receivedAtoms"), true) }.toString()
      }
      .toMap()
  }

  override fun verifiedInvestments(): Map<Int, DepositInvestment> {
    val journal = vaults()
    return ids(row(), EarnChildEngine.VAULT_DEPOSIT)
      .mapIndexedNotNull { i, id ->
        if (runtime is GuardedBasePolicy) {
          val op = baseJournal(i).all().singleOrNull { it.getString("operationId") == id }
          if (op?.optString("status") != "finalized") return@mapIndexedNotNull null
          val proof = op.getJSONObject("guardedReceipt")
          return@mapIndexedNotNull i to
            DepositInvestment(
              proof.getString("assetsAtoms"),
              proof.getString("sharesAtoms"),
              proof.getString("transactionHash"),
            )
        }
        val step = journal.guarded(id)?.steps()?.lastOrNull()
        if (step?.optString("status") != "finalized" || !step.has("sharesAtoms")) null
        else
          i to
            DepositInvestment(
              step.getString("assetsAtoms"),
              step.getString("sharesAtoms"),
              step.getString("transactionHash"),
            )
      }
      .toMap()
  }

  override suspend fun canRetrySigned(childId: String, engine: EarnChildEngine): Boolean {
    if (engine != EarnChildEngine.VAULT_DEPOSIT) return false
    return if (runtime is GuardedBasePolicy)
      retryableBaseOperation(baseJournal(sequence(childId, engine)), childId)
    else GuardedEoaTransport(vaults(), rpc).retryable(childId)
  }

  override suspend fun retrySigned(childId: String, engine: EarnChildEngine) {
    check(engine == EarnChildEngine.VAULT_DEPOSIT)
    suspend fun active() {
      check(EarnVaultDepositBinding.fromRow(row()) == boundJourney)
      spendingAuthority(boundJourney)
    }
    if (runtime is GuardedBasePolicy)
      retryBaseOperation(baseJournal(sequence(childId, engine)), childId, rpc, ::active)
    else GuardedEoaTransport(vaults(), rpc).retrySigned(childId, ::active)
  }

  override fun assertFreshExecution(childId: String, engine: EarnChildEngine) {
    sequence(childId, engine)
    check(durableStatus(childId, engine) == "prepared")
    spendingAuthority(boundJourney)
  }

  private suspend fun requireGasReserve(row: JSONObject, slot: Int): String {
    if (runtime is GuardedBasePolicy) {
      val bound = row.getJSONObject("review").getJSONArray("deposits").getJSONObject(slot)
      check(
        row.getString("transportKind") == "entrypoint-v0.8" &&
          bound.getString("maximumFeeAtoms") == runtime.maximumVaultFeeUsdcAtoms &&
          bound.getString("withdrawalReserveAtoms") == runtime.retainedReturnGasUsdcAtoms
      )
      baseDepositReadiness(runtime, row).funded(slot, bound, verifiedPayouts()[slot])
      val block =
        rpc.call("eth_getBlockByNumber", JSONArray().put("latest").put(false)) as JSONObject
      requireFreshEarnBlock(block)
      return earnHash(block.getString("hash"))
    }
    val owner = row.getJSONArray("destinations").getJSONObject(slot).getString("address")
    val bound = row.getJSONObject("review").getJSONArray("deposits").getJSONObject(slot)
    check(quantity(rpc.text("eth_chainId")) == boundJourney.chainId.toBigInteger())
    val block = rpc.call("eth_getBlockByNumber", JSONArray().put("latest").put(false)) as JSONObject
    requireFreshEarnBlock(block)
    val hash = earnHash(block.getString("hash"))
    val balance =
      quantity(
        rpc.call("eth_getBalance", JSONArray().put(owner).put(earnPinnedBlock(hash))) as String
      )
    check(
      balance >=
        depositAtoms(bound.getString("maximumFeeAtoms")) +
          depositAtoms(bound.getString("withdrawalReserveAtoms"))
    ) {
      "Investment account requires a qualified gas bootstrap"
    }
    return hash
  }

  override suspend fun execute(childId: String, engine: EarnChildEngine) {
    val slot = sequence(childId, engine)
    val row = row()
    withRecord { requireGuardedFundingBounds(it, row) }
    fun active() {
      check(EarnVaultDepositBinding.fromRow(row()) == boundJourney)
      spendingAuthority(boundJourney)
    }
    active()
    if (engine != EarnChildEngine.VERIFY_SHARES) {
      val admitted = EarnDepositPreparer.revalidateVault(row)
      check(admitted.policy === runtime)
      active()
    }
    if (engine == EarnChildEngine.SOURCE_FUNDING || engine == EarnChildEngine.PRIVATE_PAYOUT) {
      check(boundJourney.chainId != 8453 || runtime is GuardedBasePolicy) {
        "Base requires bounded sponsored vault execution"
      }
      runtime.requireRuntime(row.getJSONObject("descriptor"))
      withRecord {
        requireGuardedPayoutCapacity(guardedPayoutJournal(context, it), row.getJSONObject("review"))
      }
      for (destination in 0 until row.getJSONArray("destinations").length()) {
        if (runtime is GuardedBasePolicy) {
          val review = row.getJSONObject("review")
          val slotLegs = guardedPayoutLegs(review).filter { it.slot == destination }
          val underlying =
            slotLegs
              .filter {
                it.allocation.optJSONObject("suballocation")?.optString("purpose") != "gas-reserve"
              }
              .sumOf { depositAtoms(it.allocation.getString("minimumOutputAtoms")) }
          val gas =
            runtime.gasPayout?.let { reserve ->
              check(nativeJsonEqual(reserve, review.get("gasReserve")))
              slotLegs
                .filter {
                  it.allocation.getJSONObject("suballocation").getString("purpose") == "gas-reserve"
                }
                .sumOf { depositAtoms(it.allocation.getString("minimumOutputAtoms")) }
            }
          val cost =
            baseDepositReadiness(runtime, row)
              .review(
                row.getJSONObject("descriptor").getJSONObject("asset").getString("address"),
                underlying,
                gas,
              )
          check(
            cost ==
              depositAtoms(
                review
                  .getJSONArray("deposits")
                  .getJSONObject(destination)
                  .getString("assetCostAtoms")
              )
          )
        } else if (runtime.gasPayout == null) requireGasReserve(row, destination)
        else
          check(nativeJsonEqual(runtime.gasPayout, row.getJSONObject("review").get("gasReserve")))
      }
      active()
    }
    when (engine) {
      EarnChildEngine.SOURCE_FUNDING,
      EarnChildEngine.PRIVATE_CREDIT -> funding.execute(childId, engine, ::active)
      EarnChildEngine.PRIVATE_PAYOUT ->
        store.load().use { r ->
          GuardedPayoutExecutor(context, runtime, feeCap, readAuthority, funding::sourceRow)
            .execute(r, boundJourney, childId, ::active)
        }
      EarnChildEngine.GAS_BOOTSTRAP -> {
        val hash = requireGasReserve(row, slot)
        active()
        withRecord { r ->
          earnDepositJournal(context, r).update(boundJourney.journeyId, row.getInt("revision")) {
            current ->
            val observed = current.optJSONObject("guardedGasObserved") ?: JSONObject()
            current.put("guardedGasObserved", observed.put(childId, hash))
          }
        }
      }
      EarnChildEngine.VAULT_DEPOSIT ->
        store.load().use { r ->
          if (runtime is GuardedBasePolicy) {
            val bound = row.getJSONObject("review").getJSONArray("deposits").getJSONObject(slot)
            val amount =
              depositAtoms(verifiedPayouts().getValue(slot), true) -
                depositAtoms(bound.getString("assetCostAtoms"))
            check(amount >= depositAtoms(bound.getString("minimumAssetsAtoms"), true))
            val source = baseJournal(slot)
            val saved = source.all().singleOrNull { it.getString("operationId") == childId }
            val previous = saved?.getJSONObject("proposal")?.getJSONObject("vaultPlan")
            val plan =
              previous?.takeIf {
                it.getString("deadline").toLong() * 1000 > System.currentTimeMillis()
              }
                ?: guardBaseDepositPlan(
                  row,
                  childId,
                  bound.getString("recipient"),
                  amount.toString(),
                  bound.getString("minimumSharesAtoms"),
                  guardedDepositDeadline(row),
                  Math.addExact(previous?.getInt("revision") ?: 0, 1),
                )
            val frozen =
              JSONObject()
                .put("kind", "vault-deposit")
                .put("expectedFrom", bound.get("recipient"))
                .put("recipient", bound.get("recipient"))
                .put("chainId", 8453)
                .put("amountAtoms", amount.toString())
                .put("minimumSharesAtoms", bound.get("minimumSharesAtoms"))
                .put("router", runtime.routerAddress)
                .put("vaultAddress", row.getJSONObject("descriptor").get("address"))
                .put("assetAddress", row.get("gasToken"))
            executeGuardedBaseVaultChild(
              context,
              r,
              runtime,
              row,
              slot,
              childId,
              plan,
              frozen,
              bound.getString("maximumFeeAtoms"),
              bound.getString("withdrawalReserveAtoms"),
              zeroReset,
              ::active,
            )
          } else
            GuardedDepositExecutor(context, runtime, zeroReset, rpc)
              .execute(
                r,
                boundJourney,
                slot,
                childId,
                verifiedPayouts().getValue(slot),
                gasQuote(row, slot, verifiedPayouts().getValue(slot)),
                ::active,
              )
        }
      EarnChildEngine.VERIFY_SHARES -> check(verifiedInvestments().containsKey(slot))
      else -> error("Invalid deposit stage")
    }
  }

  override suspend fun reconcile(childId: String, engine: EarnChildEngine) {
    sequence(childId, engine)
    when (engine) {
      EarnChildEngine.SOURCE_FUNDING,
      EarnChildEngine.PRIVATE_CREDIT -> funding.reconcile(childId, engine)
      EarnChildEngine.PRIVATE_PAYOUT ->
        store.load().use { r ->
          if (runtime.gasPayout != null)
            reconcileGuardedGasPayouts(guardedPayoutJournal(context, r), row(), runtime) {
              readAuthority(r)
            }
          else reconcileGuardedPayouts(context, r, row(), runtime, readAuthority)
        }
      EarnChildEngine.VAULT_DEPOSIT ->
        if (runtime is GuardedBasePolicy)
          reconcileEarnSponsoredOperations(
            baseJournal(sequence(childId, engine)),
            rpc,
            EarnSponsoredBundlerRpc(8453),
            chainFilter = 8453,
            operationIds = setOf(childId),
          )
        else GuardedEoaTransport(vaults(), rpc).reconcile(childId)
      else -> error("Unexpected unresolved observation")
    }
  }
}

internal interface GuardedDepositNativePolicy : EarnVaultDepositPolicy {
  override suspend fun prepareReview(
    context: Context,
    read: () -> Unit,
    record: WalletRecord,
    journal: EarnDepositJournal,
    id: String,
  ): JSONObject = prepareGuardedDepositReview(context, record, journal, id, this, read)

  val zeroReset: Boolean
  val maximumProviderFeeBps: Int
  val approvalGasCeiling: Long
  val vaultGasCeiling: Long

  suspend fun gasTerms(row: JSONObject, slot: Int, receivedAtoms: String): GuardedVaultGas {
    val bound = row.getJSONObject("review").getJSONArray("deposits").getJSONObject(slot)
    val amount = depositAtoms(receivedAtoms, true) - depositAtoms(bound.getString("assetCostAtoms"))
    return GuardedVaultGasPlanner(this, runtimeRpc, zeroReset, approvalGasCeiling, vaultGasCeiling)
      .quote(
        row.getJSONObject("descriptor"),
        bound.getString("recipient"),
        "deposit",
        amount.toString(),
        bound.getString("minimumSharesAtoms"),
        bound.getString("maximumFeeAtoms"),
        bound.getString("withdrawalReserveAtoms"),
        row.getString("sealedRegistry"),
      )
  }

  fun driver(
    context: Context,
    store: WalletStore,
    binding: EarnVaultDepositBinding,
    read: (WalletRecord) -> Unit,
    spend: (EarnVaultDepositBinding) -> Unit,
  ): GuardedDepositDriver =
    GuardedDepositDriver(
      context,
      store,
      binding,
      this,
      zeroReset,
      maximumProviderFeeBps,
      GuardedSourceFunding(context, store, binding, this, maximumProviderFeeBps, read),
      ::gasTerms,
      read,
      spend,
    )

  override fun observer(
    context: Context,
    store: WalletStore,
    binding: EarnVaultDepositBinding,
  ): EarnVaultChildObserver =
    driver(
      context,
      store,
      binding,
      { error("Fresh native read session required") },
      { error("Fresh native financial approval required") },
    )
}
