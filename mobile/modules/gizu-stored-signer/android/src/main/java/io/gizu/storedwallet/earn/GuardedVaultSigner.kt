package io.gizu.storedwallet

import org.json.JSONObject
import uniffi.gizu_stored_signer_core.EarnGuardedVaultOperationV3
import uniffi.gizu_stored_signer_core.resolveSealedEarnVault

/**
 * Native policy entry point for one remaining call. Inputs come from the encrypted child and the
 * selected native chain policy. All transaction bytes originate in the Rust signer.
 */
internal class GuardedVaultSigner(
  private val journal: EarnVaultJournal,
  private val policy: EarnVaultRuntimePolicy,
  private val zeroReset: Boolean,
  private val rpc: TransferRpc = guardedEoaRpc(policy.key.chainId),
) {
  private val transport = GuardedEoaTransport(journal, rpc)

  suspend fun signNext(
    registry: String,
    savedCycle: JSONObject,
    frozen: JSONObject,
    terms: JSONObject,
    entropy: ByteArray,
    authorize: suspend (String, String) -> Unit,
    requireActive: suspend () -> Unit,
    beforeBroadcast: suspend () -> Unit,
    evidence: (List<JSONObject>) -> JSONObject? = { null },
    returning: GuardedReturnAuthorization? = null,
  ) {
    try {
      val id = frozen.getString("operationId")
      transport.reconcile(id)
      check(transport.status(id) == "prepared")
      val ref = savedCycle.getJSONObject("vaultRef")
      val snapshot = JSONObject(resolveSealedEarnVault(registry, ref.toString()))
      val descriptor = snapshot.getJSONObject("descriptor")
      check(
        nativeJsonEqual(descriptor, savedCycle.getJSONObject("descriptor")) &&
          nativeJsonEqual(ref, frozen.getJSONObject("vaultRef"))
      )
      policy.requireTuple(descriptor, snapshot.getJSONObject("policy"))
      if (returning == null) policy.requireRuntime(descriptor)
      val asset = descriptor.getJSONObject("asset").getString("address")
      val owner = frozen.getString("expectedFrom")
      val action = terms.getString("action")
      check(
        frozen.getInt("chainId") == policy.key.chainId &&
          frozen.getString("router") == policy.routerAddress &&
          frozen.getString("vaultAddress") == descriptor.getString("address") &&
          frozen.getString("assetAddress") == asset &&
          terms.getString("operationId") == frozen.optString("signerOperationId", id) &&
          frozen.getString("recipient").equals(owner, true)
      )
      val amount =
        when (action) {
          "deposit" -> {
            check(
              frozen.getString("kind") == "vault-deposit" &&
                terms.getString("minimumSharesAtoms") == frozen.getString("minimumSharesAtoms")
            )
            frozen.getString("amountAtoms").also { check(it == terms.getString("assetsAtoms")) }
          }
          "redeem" -> {
            check(
              frozen.getString("kind") == "vault-withdraw" &&
                depositAtoms(terms.getString("minimumAssetsAtoms"), true) >=
                  depositAtoms(frozen.getString("minimumAssetsAtoms"), true)
            )
            frozen.getString("selectedSharesAtoms").also {
              check(it == terms.getString("sharesAtoms"))
            }
          }
          "private-return" -> {
            check(
              returning != null &&
                frozen.getString("kind") == "private-return" &&
                returning.binding.recipient.equals(frozen.getString("depositAddress"), true)
            )
            frozen.getString("amountAtoms").also { check(it == terms.getString("assetsAtoms")) }
          }
          else -> error("Unsupported child action")
        }
      val usedGas =
        journal
          .guarded(id)
          ?.steps()
          ?.filter { it.getString("status") == "finalized" }
          ?.fold(java.math.BigInteger.ZERO) { total, step ->
            total + depositAtoms(step.getString("actualFeeWei"))
          } ?: java.math.BigInteger.ZERO
      check(
        usedGas + depositAtoms(terms.getString("maximumGasCostWei"), true) <=
          depositAtoms(frozen.getString("maximumGasFeeAtoms"), true)
      )
      val runtime =
        JSONObject()
          .put("executionPolicyId", policy.key.policyId)
          .put("family", policy.key.family)
          .put("chainId", policy.key.chainId)
          .put("router", policy.routerAddress)
          .put("zeroReset", zeroReset)
          .put("routerCodeHash", policy.codeHashes.getValue(policy.routerAddress))
          .put("tokenCodeHash", policy.codeHashes.getValue(asset))
      val core =
        if (returning != null)
          EarnGuardedVaultOperationV3.newReturn(
            registry,
            savedCycle.toString(),
            runtime.toString(),
            terms.toString(),
            returning.scope.toString(),
            returning.binding,
            entropy,
          )
        else
          EarnGuardedVaultOperationV3(
            registry,
            savedCycle.toString(),
            runtime.toString(),
            terms.toString(),
            entropy,
          )
      try {
        check(core.owner().equals(owner, true))
        val loader = GuardedVaultRpc(rpc, policy, sealedRegistry = registry)
        val first = loader.load(descriptor, owner, action, amount)
        val text = core.prepare(first)
        val hash = core.reviewHash()
        val calls =
          core.preparedCalls().map { call ->
            JSONObject()
              .put("to", call.to)
              .put("data", call.data)
              .put("valueWei", call.valueWei)
              .put("nonce", call.nonce.toString())
              .put("gasLimit", call.gasLimit.toString())
              .put("maxFeePerGasWei", call.maxFeePerGasWei)
              .put("priorityFeePerGasWei", call.priorityFeePerGasWei)
          }
        simulateGuardedMorphoCalls(
          rpc,
          descriptor,
          owner,
          policy.routerAddress,
          calls,
          first.blockNumber,
          first.blockHash,
          terms,
        )
        val reviewed = journal.prepareGuarded(frozen, calls, hash, evidence(calls))
        authorize(hash, text)
        requireActive()
        val revision = terms.getLong("revision").toULong()
        core.approve(revision, hash)
        val current = loader.load(descriptor, owner, action, amount)
        simulateGuardedMorphoCalls(
          rpc,
          descriptor,
          owner,
          policy.routerAddress,
          calls,
          current.blockNumber,
          current.blockHash,
          terms,
        )
        val reference = loader.reference(first, current)
        requireActive()
        val signed = core.signNextWithCanonicalReference(revision, current, reference)
        transport.submit(reviewed, signed, revision, terms.getLong("expiresAtMs"), beforeBroadcast)
      } finally {
        core.invalidate()
        core.close()
      }
    } finally {
      entropy.fill(0)
    }
  }
}
