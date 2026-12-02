package io.gizu.storedwallet

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import uniffi.gizu_stored_signer_core.EarnGuardedVaultOperationV3

internal interface GuardedBasePolicy : EarnVaultRuntimePolicy {
  val sponsorPins: JSONObject
  val maximumVaultFeeUsdcAtoms: String
  val retainedReturnGasUsdcAtoms: String
}

internal fun baseChildJournal(
  context: Context,
  r: WalletRecord,
  row: JSONObject,
  slot: Int,
): EarnSponsoredJournal {
  val cycle =
    JSONArray(r.earnCycles).objects().single { it.getInt("cycleIndex") == row.getInt("cycleIndex") }
  check(
    r.verified &&
      !r.earnRecoveryRequired &&
      !r.discoveryRecoveryRequired &&
      row.getString("generation") == r.journalId &&
      row.getString("walletId") == r.id &&
      cycle.getString("intentId") == row.getString("intentId") &&
      nativeJsonEqual(cycle.get("vaultRef"), row.get("vaultRef"))
  )
  return scopedSponsoredJournal(
    context,
    r,
    JSONObject()
      .put("vaultRef", row.get("vaultRef"))
      .put("intentId", row.get("intentId"))
      .put("walletGeneration", r.journalId)
      .put("cycleIndex", row.get("cycleIndex"))
      .put("investmentSlot", slot)
      .put("journeyId", row.get("journeyId"))
      .put("transportKind", "entrypoint-v0.8"),
  )
}

internal fun guardedBaseChildStatus(journal: EarnSponsoredJournal, id: String): String {
  val row = journal.all().singleOrNull { it.getString("operationId") == id } ?: return "prepared"
  return when (row.getString("status")) {
    "planned",
    "authorizationSaved" -> "prepared"
    "pending",
    "submitted" -> "submitted"
    "signed",
    "unknown" -> "uncertain"
    "reverted" -> "failed"
    "finalized" -> {
      check(row.has("guardedReceipt"))
      "complete"
    }
    else -> error("Unsupported sponsored status")
  }
}

internal suspend fun executeGuardedBaseVaultChild(
  context: Context,
  record: WalletRecord,
  policy: GuardedBasePolicy,
  source: JSONObject,
  slot: Int,
  id: String,
  plan: JSONObject,
  frozen: JSONObject,
  maximumFee: String,
  retained: String,
  zeroReset: Boolean,
  grant: suspend () -> Unit,
  returning: GuardedReturnAuthorization? = null,
) {
  val journal = baseChildJournal(context, record, source, slot)
  val scope = checkNotNull(journal.vaultScope)
  val d = source.getJSONObject("descriptor")
  val token = fundingNetwork(8453).token
  val owner = frozen.getString("expectedFrom")
  val kind = frozen.getString("kind")
  val action =
    when (kind) {
      "vault-deposit" -> "deposit"
      "vault-withdraw" -> "redeem"
      "private-return" -> "private-return"
      else -> error("Unknown vault operation")
    }
  check(
    policy.key.chainId == 8453 &&
      nativeJsonEqual(source.get("vaultRef"), plan.get("vault")) &&
      nativeJsonEqual(plan.get("descriptor"), d) &&
      action == plan.getString("action") &&
      owner.equals(plan.getString("owner"), true)
  )
  val cycle =
    JSONArray(record.earnCycles).objects().single {
      it.getInt("cycleIndex") == source.getInt("cycleIndex")
    }
  check(recordForCycle(record, cycle).use { cycleAddresses(it)[slot] }.equals(owner, true))
  val amount =
    if (action == "redeem") frozen.getString("selectedSharesAtoms")
    else frozen.getString("amountAtoms")
  val rev = plan.getInt("revision")
  val provider = plan.getString("operationId")
  val gasToken = fundingNetwork(8453).token
  check(
    (gasToken.equals(d.getJSONObject("asset").getString("address"), true) ||
      policy.gasPayout?.getJSONObject("gasAsset")?.getString("address")?.equals(gasToken, true) ==
        true) &&
      depositAtoms(maximumFee, true) <= depositAtoms(policy.maximumVaultFeeUsdcAtoms, true)
  )
  val fees =
    JSONObject()
      .put("operationId", provider)
      .put("revision", rev)
      .put("walletGeneration", record.journalId)
      .put("intentId", scope.get("intentId"))
      .put("cycleIndex", scope.get("cycleIndex"))
      .put("investmentSlot", slot)
      .put("maximumFeeAtoms", maximumFee)
      .put("retainedGasTokenAtoms", retained)
  var op = journal.all().singleOrNull { it.getString("operationId") == id }
  if (
    op == null ||
      !op.has("signedUserOperation") &&
        op.getJSONObject("proposal").getLong("deadline") * 1000 <= System.currentTimeMillis()
  ) {
    val state =
      GuardedVaultRpc(
          policy.runtimeRpc,
          policy,
          sealedRegistry = source.getString("sealedRegistry"),
        )
        .load(d, owner, action, amount)
    val payload = plan.optJSONObject("proposal")
    val gasPlan =
      if (returning != null) checkNotNull(payload).getJSONObject("transfer")
      else
        GuardedVaultGateway()
          .plan(
            JSONObject()
              .put("earnContractVersion", 3)
              .put("vault", plan.get("vault"))
              .put("owner", owner)
              .put("action", "gas-bootstrap")
              .also {
                if (action == "redeem")
                  it.put("sealedRegistryJson", source.getString("sealedRegistry"))
              }
              .put("operationId", provider)
              .put("revision", rev)
              .put("deadline", plan.get("deadline"))
              .put("gasMode", "base-usdc-sponsored-vault")
              .put("vaultCallEnvelope", plan.get("vaultCallEnvelope"))
              .put("maxFeeUsdcAtoms", maximumFee),
            d,
          )
    val sponsor = if (returning != null) gasPlan else gasPlan.getJSONObject("proposal")
    check(sponsor.getString("paymasterDataStatus") == "stub")
    if (returning == null)
      check(
        sponsor.getString("kind") == "base-usdc-sponsored-vault" &&
          sponsor.getString("gasToken").equals(token, true) &&
          sponsor.getString("maxFeeUsdcAtoms") == maximumFee &&
          depositAtoms(sponsor.getString("estimatedFeeUsdcAtoms"), true) <=
            depositAtoms(maximumFee, true)
      )
    val stub = sponsor.getJSONObject("operation")
    val finalCall =
      if (returning == null) plan.getJSONArray("calls").objects().last()
      else JSONObject().put("to", sponsor.get("to")).put("data", sponsor.get("data"))
    val allowance = depositAtoms(state.allowanceAtoms)
    val limits = JSONArray()
    if (returning == null)
      for (approval in
        guardedApprovalAmounts(allowance, depositAtoms(amount, true), zeroReset)) limits.put(100000)
    limits.put(if (returning != null) 100000 else 3000000)
    val gasPrice = quantity(stub.getString("maxFeePerGas"))
    val terms =
      JSONObject()
        .put("operationId", provider)
        .put("revision", rev)
        .put("action", action)
        .put("assetsAtoms", if (action == "redeem") "0" else amount)
        .put("sharesAtoms", if (action == "redeem") amount else "0")
        .put(
          "minimumSharesAtoms",
          if (action == "deposit") frozen.get("minimumSharesAtoms") else "0",
        )
        .put(
          "minimumAssetsAtoms",
          if (action == "redeem") frozen.get("minimumAssetsAtoms") else "0",
        )
        .put("maximumSharesAtoms", "0")
        .put("nonce", quantity(stub.getString("nonce")).longValueExact())
        .put("gasLimits", limits)
        .put("maxFeePerGasWei", gasPrice.toString())
        .put("priorityFeePerGasWei", quantity(stub.getString("maxPriorityFeePerGas")).toString())
        .put(
          "maximumGasCostWei",
          (gasPrice * (0 until limits.length()).sumOf { limits.getLong(it) }.toBigInteger())
            .toString(),
        )
        .put("withdrawalReserveWei", "0")
        .put("expiresAtMs", Math.multiplyExact(plan.getString("deadline").toLong(), 1000))
    grant()
    val proposal =
      JSONObject()
        .put("operationId", id)
        .put("revision", rev)
        .put("chainId", 8453)
        .put("profileChainId", 8453)
        .put("kind", "guardedVaultUserOperationV3")
        .put("cycleIndex", scope.get("cycleIndex"))
        .put("investmentSlot", slot)
        .put("nonce", stub.get("nonce"))
        .put("deadline", plan.get("deadline"))
        .put("expectedFrom", owner)
        .put("transportKind", "entrypoint-v0.8")
        .put("gasToken", token)
        .put("token", token)
        .put("maximumTokenFeeAtoms", maximumFee)
        .put("vaultPlan", plan)
        .put("feeTerms", fees)
        .put("guardTerms", terms)
        .put("guardedPortion", frozen)
        .put("finalEconomicCall", finalCall)
        .put("receiptEnvelope", plan.opt("receiptEnvelope"))
        .put("exitSponsorEnvelope", gasPlan.opt("recoveryEnvelope"))
    op =
      if (op == null) journal.create(proposal, stub)
      else journal.renewGuarded(id, op.getInt("revision"), proposal, stub)
  }
  val stored = op.getJSONObject("proposal")
  val terms = stored.getJSONObject("guardTerms")
  check(
    nativeJsonEqual(stored.get("guardedPortion"), frozen) &&
      nativeJsonEqual(stored.get("feeTerms"), fees)
  )
  val runtime =
    JSONObject()
      .put("executionPolicyId", policy.policyId)
      .put("chainId", 8453)
      .put("family", policy.key.family)
      .put("router", policy.routerAddress)
      .put("zeroReset", zeroReset)
      .put("routerCodeHash", policy.codeHashes.getValue(policy.routerAddress))
      .put(
        "tokenCodeHash",
        policy.codeHashes.getValue(d.getJSONObject("asset").getString("address")),
      )
  val slotCycle = JSONObject(cycle.toString()).put("investmentSlot", slot).toString()
  GuardedBaseTransport(
      journal,
      policy,
      policy.sponsorPins,
      policy.runtimeRpc,
      sealedRegistry = source.getString("sealedRegistry"),
    )
    .execute(
      id,
      d,
      terms,
      fees,
      {
        if (returning == null)
          EarnGuardedVaultOperationV3(
            source.getString("sealedRegistry"),
            slotCycle,
            runtime.toString(),
            terms.toString(),
            record.entropy,
          )
        else
          EarnGuardedVaultOperationV3.newReturn(
            source.getString("sealedRegistry"),
            slotCycle,
            runtime.toString(),
            terms.toString(),
            returning.scope.toString(),
            returning.binding,
            record.entropy,
          )
      },
      record.entropy.copyOf(),
      grant,
    )
}

internal suspend fun guardBaseDepositPlan(
  row: JSONObject,
  id: String,
  owner: String,
  assets: String,
  minimumShares: String,
  deadline: Long,
  revision: Int = 1,
): JSONObject =
  GuardedVaultGateway()
    .plan(
      JSONObject()
        .put("earnContractVersion", 3)
        .put("vault", row.get("vaultRef"))
        .put("owner", owner)
        .put("operationId", id)
        .put("revision", revision)
        .put("deadline", (deadline / 1000).toString())
        .put("action", "deposit")
        .put("assetsAtoms", assets)
        .put("minSharesAtoms", minimumShares),
      row.getJSONObject("descriptor"),
    )
    .also {
      check(
        it.getString("assetsAtoms") == assets &&
          depositAtoms(it.getString("minSharesAtoms"), true) >= depositAtoms(minimumShares, true)
      )
    }

internal suspend fun requireBaseSponsorPlan(
  policy: GuardedBasePolicy,
  row: JSONObject,
  slot: Int,
  assets: String,
  minimumShares: String,
) {
  val owner = row.getJSONArray("destinations").getJSONObject(slot).getString("address")
  val id = "preview_" + java.util.UUID.randomUUID().toString().replace("-", "")
  val plan =
    guardBaseDepositPlan(row, id, owner, assets, minimumShares, System.currentTimeMillis() + 45000)
  val out =
    GuardedVaultGateway()
      .plan(
        JSONObject()
          .put("earnContractVersion", 3)
          .put("vault", row.get("vaultRef"))
          .put("owner", owner)
          .put("operationId", id)
          .put("revision", 1)
          .put("deadline", plan.get("deadline"))
          .put("action", "gas-bootstrap")
          .put("gasMode", "base-usdc-sponsored-vault")
          .put("vaultCallEnvelope", plan.get("vaultCallEnvelope"))
          .put("maxFeeUsdcAtoms", policy.maximumVaultFeeUsdcAtoms),
        row.getJSONObject("descriptor"),
      )
      .getJSONObject("proposal")
  check(
    out.getString("kind") == "base-usdc-sponsored-vault" &&
      out.getString("gasToken").equals(fundingNetwork(8453).token, true) &&
      depositAtoms(out.getString("estimatedFeeUsdcAtoms"), true) <=
        depositAtoms(policy.maximumVaultFeeUsdcAtoms, true)
  )
}

internal fun guardedBaseWithdrawalJournal(
  context: Context,
  record: WalletRecord,
  portion: JSONObject,
): EarnSponsoredJournal {
  val source = earnDepositJournal(context, record).get(portion.getString("journeyId"))
  check(
    nativeJsonEqual(portion.get("vault"), source.get("vaultRef")) &&
      source.getString("intentId") == portion.getString("intentId")
  )
  return baseChildJournal(context, record, source, portion.getInt("investmentSlot"))
}

internal suspend fun canonicalBaseReceipt(
  journal: EarnSponsoredJournal,
  id: String,
  rpc: TransferRpc,
): JSONObject {
  reconcileEarnSponsoredOperations(
    journal,
    rpc,
    EarnSponsoredBundlerRpc(8453),
    chainFilter = 8453,
    operationIds = setOf(id),
  )
  check(guardedBaseChildStatus(journal, id) == "complete")
  return journal.get(id).getJSONObject("guardedReceipt")
}

/**
 * Indicative review uses only the approved future slot deliveries. Live sponsorship follows
 * settlement.
 */
internal fun projectedBaseAssetCost(
  asset: String,
  underlyingMinimum: java.math.BigInteger,
  gasMinimum: java.math.BigInteger?,
  maximumFee: String,
  retained: String,
): java.math.BigInteger {
  val total = depositAtoms(maximumFee, true) + depositAtoms(retained, true)
  val cost =
    if (gasMinimum == null) {
      check(asset.equals(fundingNetwork(8453).token, true))
      total
    } else {
      check(gasMinimum >= total)
      java.math.BigInteger.ZERO
    }
  check(underlyingMinimum > cost)
  return cost
}

internal fun baseReturnTransferAmount(
  received: String,
  asset: String,
  maximumFeeUsdcAtoms: String,
): String {
  val gross = depositAtoms(received, true)
  val fee = depositAtoms(maximumFeeUsdcAtoms, true)
  return (if (asset.equals(fundingNetwork(8453).token, true)) gross - fee else gross)
    .also { check(it.signum() > 0) }
    .toString()
}

/** Review projects approved deliveries; only a canonical payout can enter funded estimation. */
internal class GuardedBaseDepositReadiness(
  private val maximumFee: String,
  private val retained: String,
  private val estimateFunded: suspend (Int, String, String) -> Unit,
) {
  suspend fun review(
    asset: String,
    underlyingMinimum: java.math.BigInteger,
    gasMinimum: java.math.BigInteger?,
  ): java.math.BigInteger {
    return projectedBaseAssetCost(asset, underlyingMinimum, gasMinimum, maximumFee, retained)
  }

  suspend fun funded(slot: Int, bound: JSONObject, canonicalPayoutAtoms: String?) {
    val paid = depositAtoms(checkNotNull(canonicalPayoutAtoms), true)
    check(
      paid - depositAtoms(bound.getString("assetCostAtoms")) >=
        depositAtoms(bound.getString("minimumAssetsAtoms"), true)
    )
    check(
      bound.getString("maximumFeeAtoms") == maximumFee &&
        bound.getString("withdrawalReserveAtoms") == retained
    )
    estimateFunded(
      slot,
      bound.getString("minimumAssetsAtoms"),
      bound.getString("minimumSharesAtoms"),
    )
  }
}

internal fun baseDepositReadiness(policy: GuardedBasePolicy, row: JSONObject) =
  GuardedBaseDepositReadiness(policy.maximumVaultFeeUsdcAtoms, policy.retainedReturnGasUsdcAtoms) {
    slot,
    assets,
    minimumShares ->
    requireBaseSponsorPlan(policy, row, slot, assets, minimumShares)
  }
