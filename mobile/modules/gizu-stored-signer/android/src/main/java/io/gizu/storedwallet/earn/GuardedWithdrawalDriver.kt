package io.gizu.storedwallet

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * One compiled chain policy supplies fee ceilings and its existing wallet read-session gate. The
 * shared parent owns the financial passkey grant, including validation on every signature.
 */
internal class GuardedWithdrawalDriver(
  private val context: Context,
  private val store: WalletStore,
  private val parent: JSONObject,
  private val runtime: EarnVaultRuntimePolicy,
  zeroReset: Boolean,
  private val gasQuote: suspend (JSONObject) -> GuardedVaultGas,
  private val requireRead: (WalletRecord) -> Unit,
  private val rpc: TransferRpc = guardedEoaRpc(runtime.key.chainId),
) : GuardedRedeemChildren(context, store, parent, runtime, zeroReset, rpc) {
  private val planner = GuardedReturnPlanner(context, rpc)
  private val returning = GuardedReturnExecution(context, runtime, rpc)

  private fun childIndex(id: String): Int {
    val parts = id.split(':')
    check(parts.size == 3 && parts[0] == parent.getString("withdrawalId"))
    return parts[1].toInt().also { check(it.toString() == parts[1]) }
  }

  private fun part(id: String) = parent.getJSONArray("portions").getJSONObject(childIndex(id))

  private fun sibling(id: String, name: String) = id.substringBeforeLast(':') + ":" + name

  private fun baseJournal(id: String) =
    store.load().use { guardedBaseWithdrawalJournal(context, it, part(id)) }

  private fun journal() = store.load().use { guardedVaultJournal(context, it) }

  private fun saved(id: String) =
    store.load().use {
      earnQuoteJournal(context, it)
        .latestGuarded(
          id,
          if (id.endsWith(":private-return")) "guarded-return-v3" else "guarded-redeem-gas",
        )
    }

  private fun original(id: String) = checkNotNull(saved(id))

  override suspend fun authorize() {}

  override suspend fun remainingGas(id: String, portion: JSONObject): GuardedVaultGas {
    val op = journal().guarded(id)
    val prior = saved(id)
    if (prior != null && prior.getLong("expiresAtMs") > System.currentTimeMillis()) {
      val quoted = gas(prior)
      val after = op?.steps()?.filter { it.getLong("nonce") >= quoted.nonce }.orEmpty()
      val prefix = after.takeWhile { it.getString("status") == "finalized" }
      check(
        prefix.all { it.getString("data").startsWith("0x095ea7b3") } &&
          prefix.size < quoted.limits.size
      )
      val next = Math.addExact(quoted.nonce, prefix.size.toLong())
      val unsigned = after.drop(prefix.size)
      check(unsigned.isEmpty() || unsigned.first().getLong("nonce") == next)
      val used = prefix.sumOf { depositAtoms(it.getString("actualFeeWei")) }
      return quoted.copy(
        nonce = next,
        limits = quoted.limits.drop(prefix.size),
        maximumGasCostWei = (depositAtoms(quoted.maximumGasCostWei, true) - used).toString(),
      )
    }
    val sealed =
      store.load().use { r ->
        earnDepositJournal(context, r)
          .get(portion.getString("journeyId"))
          .getString("sealedRegistry")
      }
    return gasQuote(JSONObject(portion.toString()).put("previewRegistry", sealed))
  }

  private fun gas(p: JSONObject) =
    GuardedVaultGas(
      p.getLong("nonce"),
      p.getJSONArray("limits").let { a -> (0 until a.length()).map(a::getLong) },
      p.getString("fee"),
      p.getString("tip"),
      p.getString("cap"),
      p.getString("reserve"),
    )

  override suspend fun prepareReturn(
    id: String,
    portion: JSONObject,
    receipt: JSONObject,
    expiresAtMs: Long,
  ) {
    store.load().use { r ->
      requireRead(r)
      planner.prepare(r, id, receipt, expiresAtMs) { requireRead(r) }
    }
  }

  override fun returnSpend(id: String): GuardedReturnSpend {
    val p = original(id).getJSONObject("plan").getJSONObject("proposal")
    val exitId = sibling(id, "vault-withdraw")
    val base = runtime is GuardedBasePolicy
    val used =
      if (base)
        depositAtoms(
          baseJournal(id)
            .get(exitId)
            .getJSONObject("guardedReceipt")
            .getString("actualGasFeeTokenAtoms")
        )
      else
        checkNotNull(journal().guarded(exitId)).steps().sumOf {
          depositAtoms(it.getString("actualFeeWei"))
        }
    return GuardedReturnSpend(
      p.getJSONObject("quote").getString("amountAtoms"),
      "0",
      (used +
          depositAtoms(
            p.getJSONObject("transfer")
              .getString(if (base) "maximumFeeUsdcAtoms" else "maximumGasCostWei"),
            true,
          ))
        .toString(),
    )
  }

  override fun privateStatus(id: String): String {
    if (runtime is GuardedBasePolicy)
      return if (id.endsWith(":private-return")) guardedBaseChildStatus(baseJournal(id), id)
      else if (
        baseJournal(id)
          .all()
          .singleOrNull { it.getString("operationId") == sibling(id, "private-return") }
          ?.has("vaultMinimumReturnEnvelope") == true
      )
        "complete"
      else "prepared"
    val journal = journal()
    return if (id.endsWith(":private-return")) GuardedEoaTransport(journal, rpc).status(id)
    else {
      check(id.endsWith(":verify-credit"))
      if (journal.guarded(sibling(id, "private-return"))?.has("vaultMinimumReturnEnvelope") == true)
        "complete"
      else "prepared"
    }
  }

  override suspend fun reconcilePrivate(id: String) {
    if (id.endsWith(":private-return")) {
      if (runtime is GuardedBasePolicy)
        reconcileEarnSponsoredOperations(
          baseJournal(id),
          rpc,
          EarnSponsoredBundlerRpc(8453),
          chainFilter = 8453,
          operationIds = setOf(id),
        )
      else GuardedEoaTransport(journal(), rpc).reconcile(id)
    } else observeCredit(id)
  }

  override suspend fun executePrivate(
    id: String,
    portion: JSONObject,
    budget: String,
    reviewedReturn: GuardedReturnSpend,
    assertCanSign: suspend () -> Unit,
  ) {
    val exit = canonicalReceipt(sibling(id, "vault-withdraw"))
    check(budget == vaultReceiptReturnBudget(portion, exit) && reviewedReturn == returnSpend(id))
    store.load().use { returning.execute(it, id, portion, original(id), exit, assertCanSign) }
  }

  override fun currentProposalDigest(id: String) = utf8EarnHash(depositCanonical(original(id)))

  override fun quoteExpired(id: String) =
    saved(id)?.let { it.getLong("expiresAtMs") <= System.currentTimeMillis() } ?: false

  override fun originalNonce(id: String) = original(id).getString("originalNonce")

  override suspend fun renewUnsigned(
    id: String,
    portion: JSONObject,
    exitReceipt: JSONObject?,
  ): GuardedWithdrawalCandidate {
    val expires = System.currentTimeMillis() + 120000L
    if (exitReceipt != null) prepareReturn(id, portion, exitReceipt, expires)
    else {
      val old = saved(id)
      if (runtime is GuardedBasePolicy) {
        val op = baseJournal(id).all().singleOrNull { it.getString("operationId") == id }
        check(op == null || !op.has("signedUserOperation"))
        val current =
          EarnSponsoredStateLoader(rpc)
            .load(
              JSONObject()
                .put("chainId", 8453)
                .put("expectedFrom", portion.get("recipient"))
                .put("token", fundingNetwork(8453).token)
                .put("kind", "guardedVaultUserOperationV3")
            )
        val nonce = quantity(current.entryPointNonce).toString()
        check(
          op == null ||
            quantity(op.getJSONObject("proposal").getString("nonce")).toString() == nonce
        )
        check(old == null || old.getString("originalNonce") == nonce)
        store.load().use { r ->
          earnQuoteJournal(context, r)
            .saveGuardedLocal(
              JSONObject()
                .put("operationId", id)
                .put("kind", "guarded-redeem-gas")
                .put("revision", Math.addExact(old?.getInt("revision") ?: 0, 1))
                .put("originalNonce", nonce)
                .put("nonce", nonce)
                .put("maximumFeeUsdcAtoms", runtime.maximumVaultFeeUsdcAtoms)
                .put("expiresAtMs", expires)
            )
        }
      } else {
        val registry =
          store.load().use { r ->
            earnDepositJournal(context, r)
              .get(portion.getString("journeyId"))
              .getString("sealedRegistry")
          }
        val q = gasQuote(JSONObject(portion.toString()).put("previewRegistry", registry))
        val next =
          journal().guarded(id)?.steps()?.firstOrNull { it.getString("status") == "planned" }
        check(next == null || next.getString("nonce") == q.nonce.toString())
        check(old == null || next != null || old.getString("nonce") == q.nonce.toString())
        val row =
          JSONObject()
            .put("operationId", id)
            .put("kind", "guarded-redeem-gas")
            .put("revision", Math.addExact(old?.getInt("revision") ?: 0, 1))
            .put("originalNonce", old?.getString("originalNonce") ?: q.nonce.toString())
            .put("nonce", q.nonce.toString())
            .put("limits", org.json.JSONArray(q.limits))
            .put("fee", q.maxFeePerGasWei)
            .put("tip", q.priorityFeePerGasWei)
            .put("cap", q.maximumGasCostWei)
            .put("reserve", q.withdrawalReserveWei)
            .put("expiresAtMs", expires)
        // The encrypted quote journal holds these local gas fields. No provider envelope is needed.
        store.load().use { earnQuoteJournal(context, it).saveGuardedLocal(row) }
      }
    }
    val s = original(id)
    val q = s.optJSONObject("plan")?.getJSONObject("proposal")?.getJSONObject("quote")
    return GuardedWithdrawalCandidate(
      originalNonce(id),
      s.getInt("revision"),
      currentProposalDigest(id),
      s.getLong("expiresAtMs"),
      q?.getString("recipient") ?: portion.getString("router"),
      q?.getString("minimumCreditAtoms") ?: portion.getString("minimumPrivateCreditAtoms"),
      exitReceipt?.getString("transactionHash"),
    )
  }

  override suspend fun minimumRead(creditId: String): GuardedMinimumRead {
    val p = part(creditId)
    val id = sibling(creditId, "private-return")
    val op =
      if (runtime is GuardedBasePolicy) baseJournal(id).get(id)
      else checkNotNull(journal().guarded(id))
    val s = original(id)
    val plan = s.getJSONObject("plan")
    val proposal = plan.getJSONObject("proposal")
    val q = proposal.getJSONObject("quote")
    val expected =
      JSONObject()
        .put("vault", p.get("vault"))
        .put("exitTransactionHash", s.getString("exitTransactionHash"))
        .put("sourceOwner", p.getString("recipient"))
        .put("confidentialAccount", p.getString("privateRecipient"))
        .put("operationId", q.getString("operationId"))
        .put("revision", q.getInt("revision"))
        .put("depositAddress", q.getString("recipient"))
        .put("amountAtoms", q.getString("amountAtoms"))
        .put("minimumCreditAtoms", q.getString("minimumCreditAtoms"))
        .put(
          "transactionHash",
          if (runtime is GuardedBasePolicy)
            op.getJSONObject("guardedReceipt").getString("transactionHash")
          else op.steps().single().getString("transactionHash"),
        )
        .put("originAsset", q.getString("originAsset"))
        .put("baselineEnvelope", s.getString("baselineEnvelope"))
        .put("quoteEnvelope", q.getString("recoveryEnvelope"))
    if (runtime is GuardedBasePolicy)
      expected
        .put(
          "exitUserOperationHash",
          baseJournal(id).get(sibling(id, "vault-withdraw")).getString("userOperationHash"),
        )
        .put("returnUserOperationHash", op.getString("userOperationHash"))
    val auth =
      store.load().use { r ->
        requireRead(r)
        guardedPrivateRead(r, p.getString("privateRecipient"))
      }
    return GuardedMinimumRead(
      expected,
      proposal.getString("settlementEnvelope"),
      JSONObject()
        .put("standard", "erc191")
        .put("payload", auth.payload)
        .put("signature", auth.signature),
      op.optString("vaultMinimumReturnEnvelope").takeIf(String::isNotEmpty),
    )
  }

  override suspend fun observeCredit(creditId: String) {
    val id = sibling(creditId, "private-return")
    val journal = journal()
    val base = if (runtime is GuardedBasePolicy) baseJournal(id) else null
    val op = base?.get(id) ?: checkNotNull(journal.guarded(id))
    if (base == null) check(GuardedEoaTransport(journal, rpc).status(id) == "complete")
    else canonicalBaseReceipt(base, id, rpc)
    val read = minimumRead(creditId)
    val evidence = readVaultMinimumEvidence(read)
    if (JSONObject(evidence).getString("status") == "awaitingSettlement") return
    val proof =
      validateVaultMinimumReturn(
        evidence,
        read.expected,
        part(creditId),
        canonicalReceipt(sibling(creditId, "vault-withdraw")).getString("transactionHash"),
        System.currentTimeMillis(),
      )
    if (base != null) {
      if (!op.has("vaultMinimumReturnEnvelope"))
        base.update(id, base.get(id).getInt("revision")) {
          it.put("vaultMinimumReturnEnvelope", proof.getString("vaultMinimumReturnEnvelope"))
        }
      return
    }
    if (!op.has("vaultMinimumReturnEnvelope"))
      journal.saveGuardedCredit(
        id,
        op.getInt("revision"),
        proof.getString("vaultMinimumReturnEnvelope"),
      )
  }
}

/**
 * Family-scoped factory for vetted EOA installations. A missing read session cannot authorize a
 * provider owner signature. The same parent grant covers all locally reconstructed transactions.
 */
internal abstract class GuardedErc4626EoaPolicy(private val chainRpc: TransferRpc) :
  Erc4626WithdrawalPolicy(chainRpc) {
  override val runtimeRpc: TransferRpc
    get() = chainRpc

  abstract val zeroReset: Boolean
  abstract val approvalGasCeiling: Long
  abstract val vaultGasCeiling: Long

  abstract val maximumProviderFeeBps: Int

  override suspend fun quoteReturnAndGas(
    capacity: JSONObject,
    amountAtoms: String,
    shares: String,
  ): GuardedPortionQuote {
    check((key.chainId != 8453 || this is GuardedBasePolicy) && maximumProviderFeeBps in 0..100)
    val owner = capacity.getString("recipient")
    val state =
      GuardedVaultRpc(
          chainRpc,
          this,
          sealedRegistry = capacity.optString("previewRegistry").takeIf { it.isNotBlank() },
        )
        .load(capacity.getJSONObject("descriptor"), owner, "redeem", shares)
    check(depositAtoms(state.previewAtoms, true) >= depositAtoms(amountAtoms, true))
    val base = this as? GuardedBasePolicy
    val cost =
      if (base == null) {
        val rate =
          depositAtoms(state.baseFeeWei) * 2.toBigInteger() +
            quantity(chainRpc.text("eth_maxPriorityFeePerGas"))
        (rate * (2L * approvalGasCeiling + vaultGasCeiling + 100000L).toBigInteger()).also {
          check(it.signum() > 0 && depositAtoms(state.nativeBalanceWei) >= it)
        }
      } else {
        check(
          capacity.getString("transportKind") == "entrypoint-v0.8" &&
            capacity.getString("gasToken").equals(fundingNetwork(8453).token, true)
        )
        val fee = depositAtoms(base.maximumVaultFeeUsdcAtoms, true)
        val gasToken = fundingNetwork(8453).token
        val held =
          earnAbiWord(
            chainRpc.call(
              "eth_call",
              JSONArray()
                .put(
                  JSONObject()
                    .put("to", gasToken)
                    .put("data", "0x70a08231" + earnAddressWord(owner))
                )
                .put(earnPinnedBlock(state.blockHash)),
            ) as String
          )
        check(
          held >= fee && (state.vaultAsset.equals(gasToken, true) || held >= fee * 2.toBigInteger())
        )
        capacity.put("maximumReturnFeeUsdcAtoms", base.maximumVaultFeeUsdcAtoms)
        fee * 2.toBigInteger()
      }
    val transferable =
      if (base != null)
        baseReturnTransferAmount(amountAtoms, state.vaultAsset, base.maximumVaultFeeUsdcAtoms)
      else amountAtoms
    val preview =
      GuardedRoutePreview()
        .preview(
          JSONObject()
            .put("earnContractVersion", 3)
            .put("vault", capacity.get("vault"))
            .put(
              "operationId",
              "preview_" + java.util.UUID.randomUUID().toString().replace("-", ""),
            )
            .put("revision", 1)
            .put("walletGeneration", capacity.get("walletGeneration"))
            .put("intentId", capacity.get("intentId"))
            .put("journeyId", capacity.get("journeyId"))
            .put("cycleIndex", capacity.get("cycleIndex"))
            .put("investmentSlot", capacity.get("investmentSlot"))
            .put("owner", owner)
            .put("confidentialAccount", capacity.get("privateRecipient"))
            .put("maxProviderFeeBps", maximumProviderFeeBps)
            .put("assetsAtoms", transferable)
            .also {
              if (capacity.has("previewRegistry"))
                it.put("sealedRegistryJson", capacity.get("previewRegistry"))
            },
          key.chainId,
          transferable,
          false,
          payoutAsset,
          privateReturnFeeRoute,
        )
    val fees =
      (depositAtoms(amountAtoms, true) * preview.getInt("providerFeeBps").toBigInteger() +
        9999.toBigInteger()) / 10000.toBigInteger()
    return GuardedPortionQuote(
      shares,
      amountAtoms,
      fees.toString(),
      cost.toString(),
      preview.getString("minimumOutputAtoms"),
      preview.getLong("expiresAtMs"),
    )
  }

  suspend fun quoteRedeemGas(portion: JSONObject): GuardedVaultGas =
    GuardedVaultGasPlanner(this, chainRpc, zeroReset, approvalGasCeiling, vaultGasCeiling)
      .quote(
        portion.getJSONObject("descriptor"),
        portion.getString("recipient"),
        "redeem",
        portion.getString("selectedSharesAtoms"),
        portion.getString("minimumAssetsAtoms"),
        portion.getString("maximumGasFeeAtoms"),
        "0",
        portion.optString("previewRegistry").takeIf { it.isNotBlank() },
      )

  final override fun children(
    activity: android.app.Activity,
    store: WalletStore,
    snapshot: JSONObject,
  ): GuardedWithdrawalChildren =
    childrenWithSession(activity, store, snapshot) { error("Native read session required") }

  final override fun childrenWithSession(
    activity: android.app.Activity,
    store: WalletStore,
    snapshot: JSONObject,
    read: (WalletRecord) -> Unit,
  ): GuardedWithdrawalChildren =
    GuardedWithdrawalDriver(
      activity,
      store,
      snapshot,
      this,
      zeroReset,
      ::quoteRedeemGas,
      read,
      chainRpc,
    )
}
