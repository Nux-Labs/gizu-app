package io.gizu.storedwallet

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * Gas limits/fee quotes belong to the installed chain policy. The wallet constrains their sum with
 * the parent review, including all finalized approval fees.
 */
internal data class GuardedVaultGas(
  val nonce: Long,
  val limits: List<Long>,
  val maxFeePerGasWei: String,
  val priorityFeePerGasWei: String,
  val maximumGasCostWei: String,
  val withdrawalReserveWei: String,
)

/**
 * Executes a fixed-share redeem from a sealed V3 parent. No UI amount, owner, route or transaction
 * bytes enter this adapter. Historical legacy cycles retain their own executor.
 */
internal class GuardedRedeemExecutor(
  private val context: Context,
  private val policy: EarnVaultRuntimePolicy,
  private val zeroReset: Boolean,
  private val rpc: TransferRpc = guardedEoaRpc(policy.key.chainId),
) {
  suspend fun execute(
    record: WalletRecord,
    child: String,
    gas: GuardedVaultGas,
    assertCanSign: suspend () -> Unit,
  ) {
    check(record.verified && !record.earnRecoveryRequired)
    val parts = child.split(':')
    check(parts.size == 3 && parts[2] == "vault-withdraw")
    val parentId = parts[0]
    val index = parts[1].toInt()
    check(index.toString() == parts[1])
    val parents = vaultSelectionJournal(context, record)
    val row = parents.vaultSelection(parentId)
    val revision = row.getInt("revision")
    val p = row.getJSONArray("portions").getJSONObject(index)
    check(
      row.getString("walletId") == record.id &&
        row.getString("walletGeneration") == record.journalId &&
        p.getString("walletGeneration") == record.journalId &&
        nativeJsonEqual(row.get("vault"), p.get("vault"))
    )
    val cycle =
      JSONArray(record.earnCycles).objects().single {
        it.getInt("cycleIndex") == p.getInt("cycleIndex")
      }
    val deposit = earnDepositJournal(context, record).get(cycle.getString("depositJourneyId"))
    val slot = p.getInt("investmentSlot")
    check(
      nativeJsonEqual(cycle.get("vaultRef"), p.get("vault")) &&
        nativeJsonEqual(deposit.get("vaultRef"), p.get("vault")) &&
        nativeJsonEqual(cycle.get("descriptor"), row.get("descriptor")) &&
        deposit.getString("generation") == record.journalId &&
        deposit.getString("walletId") == record.id &&
        deposit.getString("intentId") == p.getString("intentId")
    )
    val owner = recordForCycle(record, cycle).use { cycleAddresses(it)[slot] }
    check(
      owner.equals(
        deposit.getJSONArray("destinations").getJSONObject(slot).getString("address"),
        true,
      ) && owner.equals(p.getString("recipient"), true)
    )
    val renewal = row.optJSONObject("renewals")?.optJSONArray(child)
    val latest = renewal?.optJSONObject(renewal.length() - 1)
    val expiry = latest?.getLong("expiresAtMs") ?: row.getLong("expiresAtMs")
    if (latest != null) {
      val first = latest.getString("nonce").toLong()
      val finalized =
        guardedVaultJournal(context, record).guarded(child)?.steps().orEmpty().filter {
          it.getLong("nonce") >= first &&
            it.getString("status") == "finalized" &&
            it.getString("data").startsWith("0x095ea7b3")
        }
      check(gas.nonce == Math.addExact(first, finalized.size.toLong()))
    }
    val frozen =
      JSONObject(p.toString())
        .put("operationId", child)
        .put("parentId", parentId)
        .put("expectedFrom", owner)
        .put("kind", "vault-withdraw")
        .put("vaultRef", p.getJSONObject("vault"))
    val plan =
      GuardedVaultGateway()
        .planRedeem(
          deposit.getString("sealedRegistry"),
          p,
          guardedProviderId(parentId, index),
          revision,
          expiry,
        )
    val terms =
      JSONObject()
        .put("operationId", child)
        .put("revision", revision)
        .put("action", "redeem")
        .put("assetsAtoms", "0")
        .put("sharesAtoms", p.getString("selectedSharesAtoms"))
        .put("minimumSharesAtoms", "0")
        .put("maximumSharesAtoms", "0")
        .put("minimumAssetsAtoms", plan.getString("minAssetsAtoms"))
        .put("nonce", gas.nonce)
        .put("gasLimits", JSONArray(gas.limits))
        .put("maxFeePerGasWei", gas.maxFeePerGasWei)
        .put("priorityFeePerGasWei", gas.priorityFeePerGasWei)
        .put("maximumGasCostWei", gas.maximumGasCostWei)
        .put("withdrawalReserveWei", gas.withdrawalReserveWei)
        .put(
          "expiresAtMs",
          minOf(expiry, Math.multiplyExact(plan.getString("deadline").toLong(), 1000L)),
        )
    fun checkCurrent() {
      check(
        System.currentTimeMillis() < expiry &&
          parents.vaultSelection(parentId).getInt("revision") == revision
      )
    }
    val signer = GuardedVaultSigner(guardedVaultJournal(context, record), policy, zeroReset, rpc)
    signer.signNext(
      deposit.getString("sealedRegistry"),
      JSONObject(cycle.toString()).put("investmentSlot", slot),
      frozen,
      terms,
      record.entropy.copyOf(),
      { _, _ ->
        checkCurrent()
        assertCanSign()
      },
      {
        checkCurrent()
        assertCanSign()
      },
      { checkCurrent() },
      { calls ->
        val planned = plan.getJSONArray("calls").objects().last()
        val local = calls.last()
        check(
          local.getString("to").equals(planned.getString("to"), true) &&
            local.getString("data").equals(planned.getString("data"), true) &&
            local.getString("valueWei") == planned.getString("value")
        )
        JSONObject()
          .put("receiptEnvelope", plan.getString("receiptEnvelope"))
          .put("operationId", plan.getString("operationId"))
          .put("revision", plan.getInt("revision"))
      },
    )
  }
}

/**
 * A return policy supplies provider-specific private operations and native gas terms. The shared
 * vault branch signs, transports, and reconciles every descriptor-bound redeem.
 */
internal abstract class GuardedRedeemChildren(
  private val context: Context,
  private val store: WalletStore,
  private val snapshot: JSONObject,
  private val policy: EarnVaultRuntimePolicy,
  private val zeroReset: Boolean,
  private val rpc: TransferRpc = guardedEoaRpc(policy.key.chainId),
) : GuardedEoaWithdrawalChildren(rpc, snapshot) {
  private val redeemer = GuardedRedeemExecutor(context, policy, zeroReset, rpc)

  private fun journal(): EarnVaultJournal =
    store.load().use {
      check(
        it.id == snapshot.getString("walletId") &&
          it.journalId == snapshot.getString("walletGeneration")
      )
      guardedVaultJournal(context, it)
    }

  private fun basePortion(id: String) =
    snapshot.getJSONArray("portions").getJSONObject(id.split(':')[1].toInt())

  private fun baseJournal(id: String) =
    store.load().use { guardedBaseWithdrawalJournal(context, it, basePortion(id)) }

  override suspend fun canonicalReceipt(redeemId: String): JSONObject =
    if (policy is GuardedBasePolicy) canonicalBaseReceipt(baseJournal(redeemId), redeemId, rpc)
    else super.canonicalReceipt(redeemId)

  protected abstract suspend fun remainingGas(id: String, portion: JSONObject): GuardedVaultGas

  protected abstract fun privateStatus(id: String): String

  protected abstract suspend fun reconcilePrivate(id: String)

  protected abstract suspend fun executePrivate(
    id: String,
    portion: JSONObject,
    budget: String,
    reviewedReturn: GuardedReturnSpend,
    assertCanSign: suspend () -> Unit,
  )

  final override fun status(id: String) =
    if (id.endsWith(":vault-withdraw")) {
      if (policy is GuardedBasePolicy) guardedBaseChildStatus(baseJournal(id), id)
      else GuardedEoaTransport(journal(), rpc).status(id)
    } else privateStatus(id)

  final override fun hasFinalizedApprovalPrefix(id: String): Boolean {
    val steps = journal().guarded(id)?.steps() ?: return false
    val done = steps.takeWhile { it.getString("status") == "finalized" }
    return done.isNotEmpty() &&
      done.all { it.getString("data").startsWith("0x095ea7b3") } &&
      steps.drop(done.size).let {
        it.isNotEmpty() && it.all { s -> !s.has("raw") && s.getString("status") == "planned" }
      }
  }

  final override fun signedRedeemStep(id: String): JSONObject =
    checkNotNull(journal().guarded(id)).steps().last().also {
      check(it.getString("status") == "finalized" && !it.getString("data").startsWith("0x095ea7b3"))
    }

  final override suspend fun canRetrySigned(id: String): Boolean {
    if (!id.endsWith(":vault-withdraw") && !id.endsWith(":private-return")) return false
    return if (policy is GuardedBasePolicy) retryableBaseOperation(baseJournal(id), id)
    else GuardedEoaTransport(journal(), rpc).retryable(id)
  }

  final override suspend fun retrySigned(id: String, authorize: suspend () -> Unit) {
    if (policy is GuardedBasePolicy) retryBaseOperation(baseJournal(id), id, rpc, authorize)
    else GuardedEoaTransport(journal(), rpc).retrySigned(id, authorize)
  }

  final override suspend fun reconcile(id: String) {
    if (id.endsWith(":vault-withdraw")) {
      if (policy is GuardedBasePolicy)
        reconcileEarnSponsoredOperations(
          baseJournal(id),
          rpc,
          EarnSponsoredBundlerRpc(8453),
          chainFilter = 8453,
          operationIds = setOf(id),
        )
      else GuardedEoaTransport(journal(), rpc).reconcile(id)
    } else reconcilePrivate(id)
  }

  final override suspend fun execute(
    id: String,
    portion: JSONObject,
    receiptBudgetAtoms: String?,
    reviewedReturn: GuardedReturnSpend?,
    assertCanSign: suspend () -> Unit,
  ) {
    if (id.endsWith(":vault-withdraw")) {
      if (policy is GuardedBasePolicy) {
        val index = id.split(':')[1].toInt()
        val parent = id.substringBefore(':')
        val provider = guardedProviderId(parent, index)
        store.load().use { r ->
          val p = basePortion(id)
          check(nativeJsonEqual(p, portion) && p.getString("transportKind") == "entrypoint-v0.8")
          val source = earnDepositJournal(context, r).get(p.getString("journeyId"))
          val actual = vaultSelectionJournal(context, r).vaultSelection(parent)
          val renewals = actual.optJSONObject("renewals")?.optJSONArray(id)
          val expiry =
            renewals?.optJSONObject(renewals.length() - 1)?.getLong("expiresAtMs")
              ?: actual.getLong("expiresAtMs")
          val previous =
            baseJournal(id)
              .all()
              .singleOrNull { it.getString("operationId") == id }
              ?.getJSONObject("proposal")
              ?.getJSONObject("vaultPlan")
          val plan =
            previous?.takeIf {
              it.getString("deadline").toLong() * 1000 > System.currentTimeMillis()
            }
              ?: GuardedVaultGateway()
                .planRedeem(
                  source.getString("sealedRegistry"),
                  p,
                  provider,
                  Math.addExact(previous?.getInt("revision") ?: 0, 1),
                  expiry,
                )
          val frozen =
            JSONObject(p.toString())
              .put("expectedFrom", p.get("recipient"))
              .put("kind", "vault-withdraw")
          executeGuardedBaseVaultChild(
            context,
            r,
            policy,
            source,
            p.getInt("investmentSlot"),
            id,
            plan,
            frozen,
            policy.maximumVaultFeeUsdcAtoms,
            "0",
            zeroReset,
            assertCanSign,
          )
        }
        return
      }
      val gas = remainingGas(id, portion)
      store.load().use { redeemer.execute(it, id, gas, assertCanSign) }
    } else {
      check(id.endsWith(":private-return"))
      executePrivate(
        id,
        portion,
        checkNotNull(receiptBudgetAtoms),
        checkNotNull(reviewedReturn),
        assertCanSign,
      )
    }
  }
}
