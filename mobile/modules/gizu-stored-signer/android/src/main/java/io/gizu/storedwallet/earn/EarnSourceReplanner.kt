package io.gizu.storedwallet

import java.math.BigInteger
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONObject

internal data class EarnSourceReplanState(
  val owner: String,
  val entryPointNonce: String,
  val tokenBalanceAtoms: String,
  val transactionNonce: ULong,
  val senderCode: String,
)

/**
 * Refreshes only unsigned terms. The existing native engine still owns review, final sponsorship,
 * delegation authority, signing and durable journal updates.
 */
internal class EarnSourceReplanner(
  private val quotes: EarnQuoteJournal?,
  private val feeReader: suspend (Int, JSONObject) -> JSONObject = { chain, request ->
    JSONObject(
      NativeRpcTransport(
          if (chain == 143) EARN_NATIVE_BACKEND.removeSuffix("/native") + "/monad/funding-plan"
          else EARN_NATIVE_BACKEND.removeSuffix("/earn/native") + "/funding/$chain/plan"
        )
        .post(request.toString())
    )
  },
  private val quoteCreator:
    suspend (Int, String, Int, String, String, String, Int) -> Map<String, Any> =
    { profile, id, revision, owner, confidential, amount, sourceChain ->
      NativeEarnQuoteGateway(quotes = quotes)
        .create(
          profile,
          id,
          revision,
          owner,
          confidential,
          amount,
          false,
          sourceChainId = sourceChain,
        )
    },
  private val stateReader: suspend (JSONObject) -> EarnSourceReplanState = { p ->
    EarnSponsoredStateLoader(EarnSponsoredChainRpc(p.getInt("chainId"))).load(p).let {
      EarnSourceReplanState(
        it.owner,
        it.entryPointNonce,
        it.tokenBalanceAtoms,
        it.transactionNonce,
        it.senderCode,
      )
    }
  },
  private val sourceIdentity: (WalletRecord, Int) -> String = ::publicAccountAddress,
  private val confidentialIdentity: (WalletRecord) -> String = ::cycleConfidential,
  private val now: () -> Long = System::currentTimeMillis,
  private val walletCheck: (WalletRecord, String) -> Unit = ::requireSponsoredWallet,
) {
  suspend fun replan(record: WalletRecord, op: JSONObject): Pair<JSONObject, JSONObject> {
    walletCheck(record, op.getString("walletId"))
    check(
      !op.sponsoredSpendSaved() &&
        !op.optBoolean("signingPending") &&
        !op.optBoolean("spendSigningPending") &&
        !op.optBoolean("signingAuthorizationPending")
    ) {
      "Signed source funding must retain its exact saved bytes"
    }
    val old = op.getJSONObject("proposal")
    val sourceChainId = old.getInt("chainId")
    val network = fundingNetwork(sourceChainId)
    check(sourceChainId == 143 || old.optInt("sourceAccountIndex", 0) == 1)
    check(
      old.getString("kind") == "sourceFunding" &&
        old.getInt("profileChainId") == record.earnChain &&
        old.getString("operationId") == op.getString("operationId")
    )
    requireActiveEarnCycle(record, old)
    val owner = sourceIdentity(record, old.optInt("sourceAccountIndex", 0))
    val confidential = confidentialIdentity(record)
    check(
      old.getString("expectedFrom").equals(owner, true) &&
        old.getString("refundOwner").equals(owner, true) &&
        old.getString("confidentialAccount").equals(confidential, true) &&
        old.getString("token").equals(network.token, true)
    )
    check(old.getString("withdrawalReserveAtoms") == "10000")
    val budget = sourceAtoms(old.getString("budgetAtoms"))
    // Only the deposit adapter supplies these limits from its in-memory passkey grant.
    // The annotation is a private copy, never a persisted or JavaScript-provided proposal.
    val limits = op.optJSONObject("fundingApprovalLimits")
    if (limits != null) {
      check(
        limits.keys().asSequence().toSet() ==
          setOf("amountAtoms", "maximumFeeAtoms", "minimumCreditAtoms")
      )
      check(
        limits.getString("amountAtoms") == old.getString("amountAtoms") &&
          limits.getString("maximumFeeAtoms") == old.getString("maximumTokenFeeAtoms")
      )
      check(
        sourceAtoms(limits.getString("minimumCreditAtoms")) in
          BigInteger.ONE..sourceAtoms(limits.getString("amountAtoms"))
      )
      check(
        sourceAtoms(limits.getString("amountAtoms")) +
          sourceAtoms(limits.getString("maximumFeeAtoms")) +
          BigInteger.valueOf(10000) <= budget
      )
    }
    check(budget > BigInteger.valueOf(10010))
    val state = stateReader(old)
    check(state.owner.equals(owner, true) && sourceAtoms(state.tokenBalanceAtoms) >= budget)
    val auth = op.optJSONObject("authorization")
    check(sourceChainId != 43114 || auth == null) { "Permit funding cannot authorize delegation" }
    if (auth != null)
      check(
        auth.getString("from").equals(owner, true) &&
          auth.getLong("chainId") == sourceChainId.toLong() &&
          auth.getString("address").equals(EARN_IMPLEMENTATION, true) &&
          state.senderCode == "0x" &&
          auth.getLong("nonce").toULong() == state.transactionNonce
      ) {
        "Saved delegation state changed"
      }
    suspend fun fees(recipient: String, amount: String): SourceReplanFees {
      currentCoroutineContext().ensureActive()
      val request =
        JSONObject()
          .put("owner", owner)
          .put("recipient", recipient)
          .put("amount", amount)
          .put("budget", budget.toString())
      return parseSourceReplanFees(
        feeReader(sourceChainId, request),
        owner,
        recipient,
        amount,
        budget.toString(),
        state,
        now(),
        sourceChainId,
      )
    }
    val reserve = BigInteger.valueOf(10000)
    val probeCap = fees(confidential, if (sourceChainId == 43114) budget.toString() else "1").cap
    if (limits != null)
      check(probeCap <= sourceAtoms(limits.getString("maximumFeeAtoms"))) {
        "Funding fee exceeds the approved limit"
      }
    var amount =
      limits?.let { sourceAtoms(it.getString("amountAtoms")) } ?: (budget - probeCap - reserve)
    var nextRevision = Math.addExact(old.getInt("revision"), 1)
    for (attempt in 1..4) {
      check(amount >= BigInteger.TEN) {
        "Saved source budget no longer covers fresh fees and reserve"
      }
      // A killed/failed refresh may have durably saved a protected quote before
      // its source journal update. Never collide with that immutable cache entry.
      var skipped = 0
      while (quotes?.get(op.getString("operationId"), nextRevision) != null) {
        check(skipped++ < 256)
        nextRevision = Math.addExact(nextRevision, 1)
      }
      val revision = nextRevision
      nextRevision = Math.addExact(nextRevision, 1)
      currentCoroutineContext().ensureActive()
      val quote =
        JSONObject(
          quoteCreator(
            record.earnChain,
            op.getString("operationId"),
            revision,
            owner,
            confidential,
            amount.toString(),
            sourceChainId,
          )
        )
      val clock = now() / 1000
      check(
        quote.getString("operationId") == op.getString("operationId") &&
          quote.getInt("revision") == revision &&
          quote.getInt("chainId") == sourceChainId &&
          quote.getString("token").equals(network.token, true) &&
          quote.getString("amountAtoms") == amount.toString()
      )
      check(
        quote.getString("confidentialAccount").equals(confidential, true) &&
          quote.getString("refundOwner").equals(owner, true) &&
          quote.getString("originAsset") == network.originAsset
      )
      earnHash(quote.getString("quoteId"))
      earnAddressWord(quote.getString("recipient"))
      check(sourceAtoms(quote.getString("minimumCreditAtoms")) > BigInteger.ZERO)
      if (limits != null)
        check(
          sourceAtoms(quote.getString("minimumCreditAtoms")) >=
            sourceAtoms(limits.getString("minimumCreditAtoms"))
        ) {
          "Funding credit fell below the approved minimum"
        }
      check(quote.getLong("expiresAt") > clock + 15 && quote.getLong("expiresAt") <= clock + 600)
      // Qualification is performed by NativeEarnQuoteGateway over native TLS.
      check(quote.getInt("providerFeeBps") in 0..100)
      val finalFees = fees(quote.getString("recipient"), amount.toString())
      if (limits != null)
        check(finalFees.cap <= sourceAtoms(limits.getString("maximumFeeAtoms"))) {
          "Funding fee exceeds the approved limit"
        }
      val preparedAmount =
        if (sourceChainId == 43114) sourceAtoms(finalFees.operation.getString("principalAtoms"))
        else amount
      if (preparedAmount == amount && amount + finalFees.cap + reserve <= budget) {
        check(quote.getLong("expiresAt") > now() / 1000 + 15 && finalFees.expiresAtMs > now()) {
          "Fresh funding terms expired during preparation"
        }
        currentCoroutineContext().ensureActive()
        val p =
          JSONObject(old.toString())
            .put("revision", revision)
            .put("expectedFrom", owner)
            .put("refundOwner", owner)
            .put("confidentialAccount", confidential)
            .put("amountAtoms", amount.toString())
            .put(
              "maximumTokenFeeAtoms",
              limits?.getString("maximumFeeAtoms") ?: finalFees.cap.toString(),
            )
            .put(
              "nonce",
              if (sourceChainId == 43114)
                "0x" + sourceAtoms(finalFees.operation.getString("permitNonce")).toString(16)
              else finalFees.operation.getString("nonce"),
            )
            .put("deadline", minOf(quote.getLong("expiresAt"), now() / 1000 + 180))
            .put("recipient", quote.getString("recipient"))
            .put("quoteId", quote.getString("quoteId"))
        if (sourceChainId == 43114) requireUnsignedSponsoredSource(p, finalFees.operation)
        // Identity, batch, cycle and approved budget are copied unchanged. No signature is
        // produced.
        return p to finalFees.operation
      }
      amount = minOf(preparedAmount, budget - finalFees.cap - reserve)
    }
    error("Fresh source fees did not stabilize inside the saved budget")
  }
}

private data class SourceReplanFees(
  val cap: BigInteger,
  val operation: JSONObject,
  val expiresAtMs: Long,
)

private fun sourceAtoms(value: String): BigInteger {
  check(value.matches(Regex("0|[1-9][0-9]{0,77}")))
  return value.toBigInteger().also { check(it.bitLength() <= 256) }
}

private fun parseSourceReplanFees(
  row: JSONObject,
  owner: String,
  recipient: String,
  amount: String,
  budget: String,
  state: EarnSourceReplanState,
  now: Long,
  sourceChainId: Int,
): SourceReplanFees {
  val network = fundingNetwork(sourceChainId)
  if (sourceChainId == 43114) {
    check(
      row.getInt("version") == 3 &&
        row.getString("transport") == "biconomy-permit" &&
        row.getInt("chainId") == 43114 &&
        row.getInt("sourceChainId") == 43114
    )
    check(
      row.getString("owner").equals(owner, true) &&
        row.getString("token").equals(network.token, true) &&
        row.getString("originAsset") == network.originAsset
    )
    check(
      row.getString("budget") == budget &&
        !row.getBoolean("executionAvailable") &&
        !row.has("userOperation") &&
        !row.has("operation")
    )
    val actual = sourceAtoms(row.getString("amount"))
    val cap = sourceAtoms(row.getString("feeCap"))
    val total = sourceAtoms(budget)
    check(
      actual in BigInteger.ONE..sourceAtoms(amount) &&
        cap > BigInteger.ZERO &&
        actual + cap + sourceAtoms(row.getString("remainingBudget")) == total
    )
    check(row.getLong("expiresAtMs") > now && row.getLong("expiresAtMs") <= now + 1200000L)
    val prepared = row.getJSONObject("preparedFunding")
    check(
      prepared.getInt("version") == 3 &&
        prepared.getString("transport") == "biconomy-permit" &&
        prepared.getInt("chainId") == 43114 &&
        prepared.getString("meeVersion") == "2.2.3"
    )
    check(
      prepared.getString("owner").equals(owner, true) &&
        prepared.getString("refundOwner").equals(owner, true) &&
        prepared.getString("token").equals(network.token, true) &&
        prepared.getString("originAsset") == network.originAsset
    )
    check(
      prepared.getString("depositAddress").equals(recipient, true) &&
        prepared.getString("principalAtoms") == actual.toString() &&
        prepared.getString("budgetAtoms") == budget &&
        sourceAtoms(prepared.getString("maximumFeeAtoms")) == cap
    )
    check(
      sourceAtoms(prepared.getString("maximumSourceDebitAtoms")) == actual + cap &&
        actual + cap <= total
    )
    check(sourceAtoms(prepared.getString("permitNonce")) == quantity(state.entryPointNonce))
    check(
      !prepared.has("signature") && !prepared.has("eip7702Auth") && !prepared.has("authorization")
    )
    earnHash(prepared.getJSONObject("quote").getString("hash"))
    earnAddressWord(prepared.getString("companion"))
    check(!prepared.getString("companion").equals(owner, true))
    return SourceReplanFees(cap, JSONObject(prepared.toString()), row.getLong("expiresAtMs"))
  }
  check(
    row.getString("version") ==
      (if (sourceChainId == 143) "gizu-monad-funding-v1" else "gizu-source-funding-v2") &&
      row.getInt("chainId") == sourceChainId &&
      row.getString("owner").equals(owner, true) &&
      row.getString("recipient").equals(recipient, true) &&
      row.getString("token").equals(network.token, true)
  )
  check(
    row.getString("amount") == amount &&
      row.getString("budget") == budget &&
      row.getString("entryPoint").equals(EARN_ENTRY_POINT, true) &&
      row.getString("paymaster").equals(EARN_PAYMASTER, true) &&
      row.getString("delegation").equals(EARN_IMPLEMENTATION, true)
  )
  check(
    !row.getBoolean("executionAvailable") &&
      row.getString("paymasterDataStatus") == "stub" &&
      now - row.getLong("timestampMs") in -5000L..60000L &&
      row.getLong("expiresAtMs") > now &&
      row.getLong("expiresAtMs") <= row.getLong("timestampMs") + 60000
  )
  earnHash(row.getString("referenceHash"))
  sourceAtoms(row.getString("referenceBlock"))
  check(
    sourceAtoms(row.getString("authorizationNonce")) ==
      state.transactionNonce.toString().toBigInteger() &&
      row.getBoolean("authorizationRequired") == (state.senderCode == "0x")
  )
  val raw = row.getJSONObject("operation")
  val allowed =
    setOf(
      "sender",
      "nonce",
      "callData",
      "callGasLimit",
      "verificationGasLimit",
      "preVerificationGas",
      "paymasterVerificationGasLimit",
      "paymasterPostOpGasLimit",
      "maxFeePerGas",
      "maxPriorityFeePerGas",
      "paymaster",
      "paymasterData",
      "factory",
      "factoryData",
      "signature",
    )
  check(
    raw.getString("sender").equals(owner, true) &&
      raw.getString("paymaster").equals(EARN_PAYMASTER, true)
  )
  // SDK dummy signatures/delegation placeholders are never authority. Copy only
  // the same public unsigned fields accepted by the initial JS funding builder.
  val operation = JSONObject().put("signature", "0x")
  for (field in allowed - setOf("factory", "factoryData", "signature")) {
    val value = raw.getString(field)
    check(value.matches(Regex("0x[0-9a-fA-F]+")))
    operation.put(field, value)
  }
  for (field in listOf("factory", "factoryData")) if (raw.has(field))
    operation.put(field, raw.getString(field))
  check(quantity(operation.getString("nonce")) == quantity(state.entryPointNonce))
  if (operation.has("factory") || operation.has("factoryData"))
    check(operation.getString("factory") == "0x7702" && operation.getString("factoryData") == "0x")
  val cap = sourceReplanFeeCap(operation, now / 1000, network.token)
  check(sourceAtoms(row.getString("feeCap")) == cap && cap > BigInteger.ZERO)
  check(
    sourceAtoms(amount) + cap + sourceAtoms(row.getString("remainingBudget")) == sourceAtoms(budget)
  )
  return SourceReplanFees(cap, operation, row.getLong("expiresAtMs"))
}

/** Same parser, bounds and ceil cap as the native signing authority. */
private fun sourceReplanFeeCap(op: JSONObject, now: Long, token: String): BigInteger =
  try {
    uniffi.gizu_stored_signer_core
      .earnErc20FeeCap(op.toString(), token, now.toULong())
      .toBigInteger()
  } catch (failure: uniffi.gizu_stored_signer_core.SignerException) {
    // Preserve the adapter's existing validation failure contract at its callers.
    throw IllegalStateException("Invalid source funding gas terms", failure)
  }
