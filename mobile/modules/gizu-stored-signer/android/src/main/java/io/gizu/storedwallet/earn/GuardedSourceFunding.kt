package io.gizu.storedwallet

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import uniffi.gizu_stored_signer_core.EarnChildEngine
import uniffi.gizu_stored_signer_core.SponsoredEarnOperation

/**
 * Source operation bytes, Account 1 reservations, permit/7702 transport and settlement remain in
 * the existing sponsored engine. Its v3 constructor additionally binds the deposit parent.
 */
internal class GuardedSourceFunding(
  private val context: Context,
  private val store: WalletStore,
  private val binding: EarnVaultDepositBinding,
  private val runtime: EarnVaultRuntimePolicy,
  private val maximumFeeBps: Int,
  private val readAuthority: (WalletRecord) -> Unit,
) : GuardedDepositFunding {
  private fun row(record: WalletRecord): JSONObject {
    check(
      record.verified &&
        !record.earnRecoveryRequired &&
        !record.discoveryRecoveryRequired &&
        record.journalId == binding.generation
    )
    return earnDepositJournal(context, record).get(binding.journeyId).also {
      check(EarnVaultDepositBinding.fromRow(it) == binding && it.getString("walletId") == record.id)
    }
  }

  private fun cycle(record: WalletRecord) =
    JSONArray(record.earnCycles)
      .objects()
      .single { it.getInt("cycleIndex") == binding.cycle }
      .also {
        check(
          it.getString("depositJourneyId") == binding.journeyId &&
            nativeJsonEqual(it.get("vaultRef"), row(record).get("vaultRef"))
        )
      }

  private fun scope(r: WalletRecord) =
    JSONObject()
      .put("vaultRef", row(r).get("vaultRef"))
      .put("journeyId", binding.journeyId)
      .put("chainId", binding.chainId)
      .put("cycleIndex", binding.cycle)
      .put("walletGeneration", binding.generation)
      .put("intentId", cycle(r).getString("intentId"))

  private fun journal(r: WalletRecord) = scopedSponsoredJournal(context, r, scope(r))

  override fun sourceRow(id: String) = store.load().use { journal(it).get(id) }

  private fun drafts(row: JSONObject) =
    row
      .getJSONObject("review")
      .getJSONArray("fundingRows")
      .objects()
      .filterNot(::isPrivateDepositSource)

  private fun engine(record: WalletRecord, chain: Int): EarnSponsoredEngine {
    val row = row(record)
    val cycle = cycle(record)
    val runtimeJson =
      JSONObject()
        .put("executionPolicyId", runtime.policyId)
        .put("family", runtime.key.family)
        .put("chainId", binding.chainId)
        .put("actions", JSONArray(runtime.requiredActions.sorted()))
        .put("maximumProviderFeeBps", maximumFeeBps)
        .put("payoutAsset", this.runtime.payoutAsset)
        .put("gasAsset", this.runtime.gasPayout?.getJSONObject("gasAsset"))
    val journal = journal(record)
    val quoteScope =
      JSONObject()
        .put("earnContractVersion", 3)
        .put("vault", row.get("vaultRef"))
        .put("walletGeneration", record.journalId)
        .put("intentId", row.get("intentId"))
        .put("journeyId", row.get("journeyId"))
        .put("cycleIndex", row.get("cycleIndex"))
        .put("sourceAccountIndex", 1)
    requireGuardedFundingBounds(record, row)
    return EarnSponsoredEngine(
      store,
      journal,
      EarnSponsoredChainRpc(chain),
      EarnSponsoredBundlerRpc(chain),
      signerFactory = { text, entropy ->
        val p = JSONObject(text)
        check(
          p.getString("kind") == "sourceFunding" &&
            p.getInt("sourceAccountIndex") == 1 &&
            p.getInt("cycleIndex") == binding.cycle &&
            p.getString("expectedFrom").equals(publicAccountAddress(record, 1), true) &&
            p.getString("confidentialAccount").equals(sharedConfidential(record), true)
        )
        val terms =
          JSONObject()
            .put("version", 3)
            .put("walletGeneration", binding.generation)
            .put("intentId", cycle.getString("intentId"))
            .put("vaultRef", row.get("vaultRef"))
            .put("journeyId", binding.journeyId)
            .put("maximumProviderFeeBps", maximumFeeBps)
            .put("proposal", p.put("kind", "sourceFundingV3"))
        RustSponsoredSigner(
          SponsoredEarnOperation.newV3(
            row.getString("sealedRegistry"),
            cycle.toString(),
            runtimeJson.toString(),
            terms.toString(),
            entropy,
          )
        )
      },
      quoteReader = { p ->
        val bound =
          row.getJSONObject("review").getJSONArray("sources").objects().single {
            it.getString("operationId") == p.getString("operationId")
          }
        checkNotNull(NativeEarnQuoteGateway(quotes = journal.quotes).binding(p, quoteScope)).also {
          check(
            depositAtoms(it.minimumCreditAtoms, true) >=
              depositAtoms(bound.getString("minimumCreditAtoms"), true)
          )
        }
      },
      reservations = fundingReservations(context, record),
      sourceReplanner = { current, op ->
        val approved =
          row.getJSONObject("review").getJSONArray("sources").objects().single {
            it.getString("operationId") == op.getString("operationId")
          }
        val proposal = op.getJSONObject("proposal")
        val limits =
          JSONObject()
            .put("amountAtoms", proposal.getString("amountAtoms"))
            .put("maximumFeeAtoms", proposal.getString("maximumTokenFeeAtoms"))
            .put("minimumCreditAtoms", approved.getString("minimumCreditAtoms"))
        val bounded = JSONObject(op.toString()).put("fundingApprovalLimits", limits)
        EarnSourceReplanner(
            journal.quotes,
            quoteCreator = { profile, id, rev, owner, confidential, amount, sourceChain ->
              NativeEarnQuoteGateway(quotes = journal.quotes)
                .create(
                  profile,
                  id,
                  rev,
                  owner,
                  confidential,
                  amount,
                  false,
                  sourceChainId = sourceChain,
                  sourceScope = quoteScope,
                )
            },
            confidentialIdentity = ::sharedConfidential,
            walletCheck = { wallet, id ->
              check(
                wallet.id == id &&
                  row(wallet).getString("journeyId") == binding.journeyId &&
                  wallet.earnCycleIndex == binding.cycle &&
                  proposal.getInt("sourceAccountIndex") == 1
              )
            },
          )
          .replan(current, bounded)
      },
      privateCreditRows = { journal.allSourceRows() },
      baselineReader = { p, active ->
        active()
        readAuthority(record)
        readNativeSponsoredBaseline(
          guardedPrivateRead(record, p.getString("confidentialAccount")),
          p.getString("confidentialAccount"),
        )
      },
      freshPrivateAccount = { r, _, address -> check(address.equals(sharedConfidential(r), true)) },
    )
  }

  private fun creditOk(r: WalletRecord, op: JSONObject): Boolean {
    if (
      op.optString("status") != "finalized" ||
        op.optJSONObject("settlement")?.optString("status") != "credited"
    )
      return false
    val expected = sponsoredSettlementExpected(op)
    val observed = op.getJSONObject("settlement")
    validateSponsoredSettlement(
      observed.toString(),
      JSONObject(expected.toString()).put("revision", observed.getInt("revision")),
      observed.getLong("timestampMs"),
    )
    check(
      expected.getString("sourceOwner").equals(publicAccountAddress(r, 1), true) &&
        expected.getString("confidentialAccount").equals(sharedConfidential(r), true)
    )
    return true
  }

  override fun creditedAtoms(): String =
    store.load().use { r ->
      val row = row(r)
      val verified =
        journal(r)
          .all()
          .filter { creditOk(r, it) }
          .sumOf { depositAtoms(it.getJSONObject("settlement").getString("creditedAtoms"), true) }
      val priv =
        row
          .getJSONObject("review")
          .getJSONArray("fundingRows")
          .objects()
          .filter(::isPrivateDepositSource)
      // A direct private funding source has a native, authenticated read before payout signing.
      val witnessed = row.optJSONObject("guardedPrivateCredits")
      (verified +
          priv.sumOf {
            depositAtoms(checkNotNull(witnessed).getString(it.getString("operationId")), true)
          })
        .toString()
    }

  private fun sources(r: WalletRecord) =
    row(r).getJSONObject("review").getJSONArray("fundingRows").objects()

  private fun creditSource(r: WalletRecord, id: String): JSONObject {
    val ids =
      row(r).getJSONArray("vaultChildren").objects().filter {
        it.getString("engine") == "private-credit"
      }
    return sources(r)[ids.indexOfFirst { it.getString("childId") == id }.also { check(it >= 0) }]
  }

  override fun status(child: String, engine: EarnChildEngine): String =
    store.load().use { r ->
      if (engine == EarnChildEngine.PRIVATE_CREDIT) {
        val source = creditSource(r, child)
        if (isPrivateDepositSource(source)) {
          if (
            row(r).optJSONObject("guardedPrivateCredits")?.has(source.getString("operationId")) ==
              true
          )
            "complete"
          else "prepared"
        } else {
          val op =
            journal(r).all().singleOrNull {
              it.getString("operationId") == source.getString("operationId")
            }
          if (op != null && creditOk(r, op)) "complete" else "prepared"
        }
      } else {
        val op =
          journal(r).all().singleOrNull { it.getString("operationId") == child }
            ?: return@use "prepared"
        when (op.getString("status")) {
          "finalized" -> if (creditOk(r, op)) "complete" else "submitted"
          "reverted",
          "failed" -> "failed"
          "submitted",
          "pending" -> "submitted"
          "planned",
          "authorizationSaved" -> "prepared"
          else -> if (op.sponsoredSpendSaved()) "uncertain" else "failed"
        }
      }
    }

  override suspend fun execute(child: String, engine: EarnChildEngine, grant: () -> Unit) {
    store.load().use { r ->
      val parent = row(r)
      val journal = journal(r)
      grant()
      if (engine == EarnChildEngine.PRIVATE_CREDIT) {
        readAuthority(r)
        val source = creditSource(r, child)
        val sourceId = source.getString("operationId")
        if (isPrivateDepositSource(source)) {
          val privateSource = source.getJSONObject("proposal").getJSONObject("source")
          val addr = privateSource.getString("address")
          check(addr.equals(privateDepositAddress(r, privateSource), true))
          val balance =
            ConfidentialBalance()
              .read(privateDepositReadAuth(r, privateSource) { readAuthority(r) }, addr)
          val amount = depositAtoms(privateSource.getString("amountAtoms"), true)
          requireAvailableFunds(depositAtoms(balance.getValue("available").toString()), amount)
          earnDepositJournal(context, r).update(binding.journeyId, parent.getInt("revision")) { it
            ->
            val witnessed = it.optJSONObject("guardedPrivateCredits") ?: JSONObject()
            it.put("guardedPrivateCredits", witnessed.put(sourceId, amount.toString()))
          }
        } else {
          val op = journal.get(sourceId)
          val proof =
            readNativeSponsoredSettlement(
              guardedPrivateRead(r, sharedConfidential(r)),
              sponsoredSettlementExpected(op),
            )
          journal.update(sourceId, op.getInt("revision")) { it.put("settlement", proof) }
          if (proof.getString("status") == "credited")
            fundingReservations(context, r).complete(sourceId)
        }
        return
      }
      check(engine == EarnChildEngine.SOURCE_FUNDING)
      val all = drafts(parent)
      val ledger = fundingReservations(context, r)
      for (draft in all) {
        val p = JSONObject(draft.getJSONObject("proposal").toString())
        check(
          p.getString("kind") == "sourceFundingV3" &&
            p.getInt("sourceAccountIndex") == 1 &&
            p.getString("confidentialAccount").equals(sharedConfidential(r), true)
        )
        if (journal.all().none { it.getString("operationId") == p.getString("operationId") }) {
          grant()
          this.engine(r, p.getInt("chainId")).use { source ->
            source.create(
              mapOf(
                "walletId" to r.id,
                "proposal" to depositJsonMap(p.put("kind", "sourceFunding")),
                (if (p.getInt("chainId") == 43114) "preparedFunding" else "userOperation") to
                  depositJsonMap(draft.getJSONObject("unsignedUserOperation")),
              )
            )
          }
        }
      }
      var op = journal.get(child)
      val p = op.getJSONObject("proposal")
      val batch = p.getString("fundingBatchId")
      ledger.commitBatch(batch)
      val grantRows = all.map { journal.get(it.getJSONObject("proposal").getString("operationId")) }
      val bounded =
        EarnFundingBatchApproval.createManifest(
          grantRows,
          r.id,
          r.journalId,
          binding.cycle,
          batch,
          r.roleRegistry,
          ledger.batch(batch),
          vaultScope = scope(r),
        )
      grant()
      bounded.approveAfterPasskey(System.currentTimeMillis())
      try {
        fun active() {
          grant()
          bounded.assertAuthorized(r, journal.get(child), System.currentTimeMillis())
        }
        this.engine(r, p.getInt("chainId")).use { source ->
          repeat(2) {
            active()
            val review = source.prepare(child, op.getInt("revision"))
            source.executeBounded(review, ::active) {}
            op = journal.get(child)
            if (review.kind != "delegation") return
          }
        }
      } finally {
        bounded.invalidate()
      }
    }
  }

  override suspend fun reconcile(child: String, engine: EarnChildEngine) {
    check(engine == EarnChildEngine.SOURCE_FUNDING)
    store.load().use { r ->
      val j = journal(r)
      val chain = j.get(child).getJSONObject("proposal").getInt("chainId")
      reconcileEarnSponsoredOperations(
        j,
        EarnSponsoredChainRpc(chain),
        EarnSponsoredBundlerRpc(chain),
        chainFilter = chain,
        operationIds = setOf(child),
      )
      val op = j.get(child)
      if (op.getString("status") == "finalized" && !creditOk(r, op)) {
        readAuthority(r)
        val proof =
          readNativeSponsoredSettlement(
            guardedPrivateRead(r, sharedConfidential(r)),
            sponsoredSettlementExpected(op),
          )
        j.update(child, op.getInt("revision")) { it.put("settlement", proof) }
        if (proof.getString("status") == "credited") fundingReservations(context, r).complete(child)
      }
    }
  }
}

internal fun requireGuardedFundingBounds(record: WalletRecord, row: JSONObject) {
  val review = row.getJSONObject("review")
  val bounds = review.getJSONArray("sources").objects()
  val drafts = review.getJSONArray("fundingRows").objects()
  val approved = depositAtoms(row.getString("budgetAtoms"), true)
  check(
    bounds.map { it.getString("operationId") }.toSet().size == bounds.size &&
      bounds.size == drafts.size
  )
  var total = java.math.BigInteger.ZERO
  for (bound in bounds) {
    val draft = drafts.single { it.getString("operationId") == bound.getString("operationId") }
    val p = draft.getJSONObject("proposal")
    val budget = depositAtoms(bound.getString("budgetAtoms"), true)
    val amount = depositAtoms(bound.getString("amountAtoms"), true)
    val fees = depositAtoms(bound.getString("maximumFeeAtoms"))
    val retained = depositAtoms(bound.getString("retainedAtoms"))
    val floor = depositAtoms(bound.getString("minimumCreditAtoms"), true)
    check(
      amount + fees + retained == budget &&
        floor <= amount &&
        p.getString("amountAtoms") == amount.toString()
    )
    total += budget
    if (isPrivateDepositSource(draft)) {
      val source = p.getJSONObject("source")
      check(
        bound.optString("kind") == "private" &&
          bound.getString("address").equals(privateDepositAddress(record, source), true) &&
          source.getString("amountAtoms") == amount.toString() &&
          amount == floor &&
          amount == budget
      )
    } else {
      val network = fundingNetwork(p.getInt("chainId"))
      check(
        p.getString("kind") == "sourceFundingV3" &&
          p.getInt("sourceAccountIndex") == 1 &&
          bound.getInt("accountIndex") == 1 &&
          p.getString("token").equals(network.token, true) &&
          p.getString("expectedFrom").equals(publicAccountAddress(record, 1), true) &&
          p.getString("refundOwner").equals(publicAccountAddress(record, 1), true) &&
          p.getString("budgetAtoms") == budget.toString() &&
          p.getString("maximumTokenFeeAtoms") == fees.toString() &&
          retained >= 10000.toBigInteger() &&
          p.getString("withdrawalReserveAtoms") == "10000" &&
          p.getInt("profileChainId") == row.getInt("chainId") &&
          p.getInt("cycleIndex") == row.getInt("cycleIndex") &&
          !p.has("investmentSlot") &&
          p.getString("confidentialAccount").equals(sharedConfidential(record), true)
      )
    }
  }
  check(total == approved && review.getString("sourceBudgetAtoms") == approved.toString())
}
