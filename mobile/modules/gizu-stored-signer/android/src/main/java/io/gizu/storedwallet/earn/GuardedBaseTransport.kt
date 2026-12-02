package io.gizu.storedwallet

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONArray
import org.json.JSONObject
import uniffi.gizu_stored_signer_core.EarnGuardedVaultOperationV3
import uniffi.gizu_stored_signer_core.EarnGuardedVaultState
import uniffi.gizu_stored_signer_core.SponsoredVaultOperationV3

/** EntryPoint 0.8 charges a bounded amount of Base USDC under native parent authority. */
internal class GuardedBaseTransport(
  private val journal: EarnSponsoredJournal,
  private val runtime: EarnVaultRuntimePolicy,
  private val pins: JSONObject,
  private val chain: TransferRpc = EarnSponsoredChainRpc(8453),
  private val bundler: TransferRpc = EarnSponsoredBundlerRpc(8453),
  private val sealedRegistry: String? = null,
  private val synchronizeRecovery: suspend () -> Unit = WalletRecoveryRuntime::beforeSubmission,
) {
  suspend fun execute(
    id: String,
    descriptor: JSONObject,
    terms: JSONObject,
    feeTerms: JSONObject,
    makeGuard: () -> EarnGuardedVaultOperationV3,
    entropy: ByteArray,
    authorize: suspend () -> Unit,
  ) {
    try {
      val op = journal.get(id)
      val scope = checkNotNull(journal.vaultScope)
      val proposal = op.getJSONObject("proposal")
      val token = fundingNetwork(8453).token
      val owner = proposal.getString("expectedFrom")
      check(
        runtime.key.chainId == 8453 &&
          proposal.getString("transportKind") == "entrypoint-v0.8" &&
          proposal.getString("gasToken").equals(token, true) &&
          nativeJsonEqual(proposal.get("feeTerms"), feeTerms) &&
          nativeJsonEqual(proposal.get("guardTerms"), terms) &&
          feeTerms.getString("operationId") == terms.getString("operationId")
      )
      for (field in listOf("walletGeneration", "intentId", "cycleIndex", "investmentSlot")) check(
        nativeJsonEqual(scope.get(field), feeTerms.get(field))
      )
      check(
        scope.getString("walletGeneration") == journal.generation &&
          proposal.getInt("chainId") == 8453 &&
          pins.getInt("chainId") == 8453 &&
          pins.getString("gasToken").equals(token, true)
      )
      val before = op.getString("status")
      if (op.has("signedUserOperation")) {
        check(before in setOf("unknown", "submitted", "pending"))
        return
      }
      val gas = depositAtoms(feeTerms.getString("maximumFeeAtoms"), true)
      check(gas == depositAtoms(proposal.getString("maximumTokenFeeAtoms"), true))
      if (terms.getString("action") != "private-return") runtime.requireRuntime(descriptor)
      val amount =
        if (terms.getString("action") == "redeem") terms.getString("sharesAtoms")
        else terms.getString("assetsAtoms")
      val loader = GuardedVaultRpc(chain, runtime, sealedRegistry = sealedRegistry)
      suspend fun state() = loader.load(descriptor, owner, terms.getString("action"), amount)
      val sponsoredLoader = EarnSponsoredStateLoader(chain)
      suspend fun sponsored(s: EarnGuardedVaultState) =
        sponsoredLoader.loadAt(proposal, s.blockHash)
      val first = state()
      val start = sponsored(first)
      val supported = bundler.call("eth_supportedEntryPoints", JSONArray()) as JSONArray
      check(
        (0 until supported.length()).any { supported.getString(it).equals(EARN_ENTRY_POINT, true) }
      )
      suspend fun active() {
        authorize()
        check(
          System.currentTimeMillis() < terms.getLong("expiresAtMs") &&
            !journal.get(id).optBoolean("cancelled")
        )
      }
      suspend fun simulate(guard: EarnGuardedVaultOperationV3, current: EarnGuardedVaultState) {
        if (
          descriptor.getString("family") != "morpho-v2" ||
            terms.getString("action") == "private-return"
        )
          return
        val calls =
          guard.preparedCalls().map {
            JSONObject().put("to", it.to).put("data", it.data).put("valueWei", it.valueWei)
          }
        simulateGuardedMorphoCalls(
          chain,
          descriptor,
          owner,
          runtime.routerAddress,
          calls,
          current.blockNumber,
          current.blockHash,
          terms,
        )
      }
      val unsigned = JSONObject(op.getJSONObject("unsignedUserOperation").toString())
      check(
        unsigned.getString("sender").equals(owner, true) &&
          unsigned.getString("signature") == "0x" &&
          !unsigned.has("eip7702Auth")
      )
      // The same guarded child is constructed twice so the stub must pass complete Rust
      // call validation before any saved delegation is sent to the paymaster.
      var saved = op
      var auth = saved.optJSONObject("authorization")?.let(::restoredEarnAuthorization)
      makeGuard().use { guard ->
        SponsoredVaultOperationV3(
            guard,
            pins.toString(),
            feeTerms.toString(),
            first,
            start,
            entropy,
          )
          .use { verifier ->
            simulate(guard, first)
            if (start.senderCode == "0x" && auth == null) {
              val review = verifier.prepareDelegation()
              val hash = verifier.reviewHash()
              val current = state()
              val observed = sponsored(current)
              val reference = loader.reference(first, current)
              currentCoroutineContext().ensureActive()
              active()
              verifier.approve(hash)
              val result = verifier.signDelegation(observed, current, reference)
              saved =
                journal.saveAuthorization(
                  id,
                  saved.getInt("revision"),
                  storedEarnAuthorization(result),
                  review,
                  hash,
                )
              auth = result
            }
            val current = state()
            verifier.prepareFinal(
              unsigned.toString(),
              auth,
              sponsored(current),
              current,
              loader.reference(first, current),
            )
          }
      }
      auth?.let { unsigned.put("eip7702Auth", rpcEarnAuthorization(it)) }
      active()
      finalizeEarnPaymaster(bundler, unsigned, 8453uL, token)
      val second = state()
      val secondSponsored = sponsored(second)
      makeGuard().use { guard ->
        SponsoredVaultOperationV3(
            guard,
            pins.toString(),
            feeTerms.toString(),
            second,
            secondSponsored,
            entropy,
          )
          .use { signer ->
            val review =
              signer.prepareFinal(
                unsigned.toString(),
                auth,
                secondSponsored,
                second,
                loader.reference(second, second),
              )
            val hash = signer.reviewHash()
            val current = state()
            val observed = sponsored(current)
            simulate(guard, current)
            val reference = loader.reference(second, current)
            currentCoroutineContext().ensureActive()
            active()
            val job = currentCoroutineContext()
            journal.withSpendSigning(id, saved.getInt("revision")) {
              job.ensureActive()
              signer.approve(hash)
              val result = signer.sign(observed, current, reference)
              check(
                result.operationId == terms.getString("operationId") &&
                  result.revision == terms.getLong("revision").toULong() &&
                  result.reviewHash == hash
              )
              journal.saveSigned(
                id,
                saved.getInt("revision"),
                result.userOperationHash,
                result.rpcUserOperation,
                review,
                hash,
                JSONObject()
                  .put("transportKind", "entrypoint-v0.8")
                  .put("blockHash", current.blockHash)
                  .put("originalEntryPointNonce", observed.entryPointNonce)
                  .put("transactionNonce", observed.transactionNonce.toString())
                  .put("feeTerms", feeTerms),
              )
            }
          }
      }
      // Private backup synchronization and current grant are checked after the durable signature.
      synchronizeRecovery()
      currentCoroutineContext().ensureActive()
      active()
      val signed = journal.get(id)
      val result =
        bundler.call(
          "eth_sendUserOperation",
          JSONArray().put(JSONObject(signed.getString("signedUserOperation"))).put(EARN_ENTRY_POINT),
        ) as String
      check(earnHash(result) == earnHash(signed.getString("userOperationHash")))
      journal.update(id, signed.getInt("revision")) { it.put("status", "submitted") }
    } finally {
      entropy.fill(0)
    }
  }
}

internal fun retryableBaseOperation(journal: EarnSponsoredJournal, id: String): Boolean {
  val op = journal.all().singleOrNull { it.getString("operationId") == id } ?: return false
  return op.optString("status") == "signed" &&
    !op.optBoolean("conflict") &&
    op.has("signedUserOperation") &&
    System.currentTimeMillis() <
      op.getJSONObject("proposal").getJSONObject("guardTerms").getLong("expiresAtMs")
}

internal suspend fun retryBaseOperation(
  journal: EarnSponsoredJournal,
  id: String,
  rpc: TransferRpc,
  authorize: suspend () -> Unit,
) {
  val bundler = EarnSponsoredBundlerRpc(8453)
  reconcileEarnSponsoredOperations(
    journal,
    rpc,
    bundler,
    chainFilter = 8453,
    operationIds = setOf(id),
  )
  if (!retryableBaseOperation(journal, id)) return
  val saved = journal.get(id)
  WalletRecoveryRuntime.beforeSubmission()
  currentCoroutineContext().ensureActive()
  authorize()
  check(retryableBaseOperation(journal, id))
  val hash =
    bundler.call(
      "eth_sendUserOperation",
      JSONArray().put(JSONObject(saved.getString("signedUserOperation"))).put(EARN_ENTRY_POINT),
    ) as String
  check(earnHash(hash) == earnHash(saved.getString("userOperationHash")))
  journal.update(id, saved.getInt("revision")) { it.put("status", "submitted") }
}
