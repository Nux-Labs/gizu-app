package io.gizu.storedwallet

import android.content.Context
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONArray
import org.json.JSONObject
import uniffi.gizu_stored_signer_core.EarnPayoutOperation
import uniffi.gizu_stored_signer_core.PrivateEarnPayoutOperation
import uniffi.gizu_stored_signer_core.resolveSealedEarnVault

/**
 * The encrypted parent identifies the source and investment slot; the source ledger supplies
 * independently settled Account 1 credits. Neither comes from a UI request.
 */
internal class GuardedPayoutExecutor(
  private val context: Context,
  private val policy: EarnVaultRuntimePolicy,
  private val maximumProviderFeeBps: Int,
  private val readAuthority: (WalletRecord) -> Unit,
  private val sourceLedger: (String) -> JSONObject,
  private val gateway: GuardedVaultGateway = GuardedVaultGateway(),
  private val funded: NativePayoutGateway = NativePayoutGateway(),
) {
  suspend fun execute(
    record: WalletRecord,
    binding: EarnVaultDepositBinding,
    id: String,
    grant: suspend () -> Unit,
  ) {
    check(
      record.verified &&
        !record.earnRecoveryRequired &&
        record.journalId == binding.generation &&
        maximumProviderFeeBps in 0..100
    )
    val parents = earnDepositJournal(context, record)
    val row = parents.get(binding.journeyId)
    check(row.getString("walletId") == record.id && binding == EarnVaultDepositBinding.fromRow(row))
    val review = row.getJSONObject("review")
    requireVaultReviewBounds(row, review)
    val destinations = row.getJSONArray("destinations")
    val sources = review.getJSONArray("sources").objects()
    val legEntry = guardedPayoutLegs(review).single { it.id == id }
    val slot = legEntry.slot
    val source = sources[legEntry.sourceIndex]
    val allocation = legEntry.allocation
    val split = allocation.optJSONObject("suballocation")
    val sourceId = source.getString("operationId")
    val leg = "invest:$slot"
    val cycle =
      JSONArray(record.earnCycles).objects().single { it.getInt("cycleIndex") == binding.cycle }
    val owner = recordForCycle(record, cycle).use { cycleAddresses(it)[slot] }
    val descriptor = row.getJSONObject("descriptor")
    val ref = row.getJSONObject("vaultRef")
    val registry = row.getString("sealedRegistry")
    val signed = JSONObject(resolveSealedEarnVault(registry, ref.toString()))
    check(
      nativeJsonEqual(signed.get("descriptor"), descriptor) &&
        nativeJsonEqual(cycle.get("vaultRef"), ref) &&
        cycle.getString("depositJourneyId") == binding.journeyId &&
        nativeJsonEqual(cycle.get("descriptor"), descriptor)
    )
    policy.requireTuple(descriptor, signed.getJSONObject("policy"))
    policy.requireRuntime(descriptor)
    check(
      owner.equals(allocation.getString("recipient"), true) &&
        destinations.getJSONObject(slot).getString("address").equals(owner, true)
    )
    val journal = guardedPayoutJournal(context, record)
    var op = journal.all().singleOrNull { it.getString("operationId") == id }
    val isPrivate = source.optString("kind") == "private"
    val pairSource =
      if (isPrivate)
        review
          .getJSONArray("fundingRows")
          .objects()
          .single { it.getString("operationId") == sourceId }
          .getJSONObject("proposal")
          .getJSONObject("source")
      else null
    val shared = sharedConfidential(record)
    val confidential = pairSource?.let { privateDepositAddress(record, it) } ?: shared
    suspend fun readProof() =
      pairSource?.let { privateDepositReadAuth(record, it) { readAuthority(record) } }
        ?: guardedPrivateRead(record, shared)
    val profile = binding.chainId
    fun sourceEvidence(s: JSONObject): JSONObject {
      val r = sourceLedger(s.getString("operationId"))
      val p = r.getJSONObject("proposal")
      check(
        p.getString("operationId") == s.getString("operationId") &&
          p.getInt("sourceAccountIndex") == 1 &&
          p.getString("expectedFrom").equals(publicAccountAddress(record, 1), true) &&
          p.getString("confidentialAccount").equals(shared, true)
      )
      return nativePayoutSource(
        r,
        r.getInt("revision"),
        PayoutIdentities(publicAccountAddress(record, 1), shared, owner),
        p.getInt("profileChainId"),
      )
    }
    fun input(s: JSONObject): String =
      if (s.optString("kind") == "private") s.getString("amountAtoms")
      else {
        sourceEvidence(s)
        sourceLedger(s.getString("operationId"))
          .getJSONObject("settlement")
          .getString("creditedAtoms")
      }
    val gross = input(source)
    val offset =
      sources.take(legEntry.sourceIndex).sumOf { depositAtoms(input(it), true) }.toString()
    val distribution = row.getJSONObject("distribution")
    if (split != null) {
      val expected =
        guardedGasSlice(
          distribution,
          slot,
          split.getString("distributionBudgetAtoms"),
          split.getString("slotGasInputUsdcAtoms"),
          offset,
          gross,
        )
      val siblings =
        source.getJSONArray("allocations").getJSONObject(slot).getJSONArray("sublegs").objects()
      check(
        (expected.getString("gasAtoms") != "0") ==
          siblings.any { it.getJSONObject("suballocation").getString("purpose") == "gas-reserve" }
      )
      check(
        (expected.getString("underlyingAtoms") != "0") ==
          siblings.any {
            it.getJSONObject("suballocation").getString("purpose") == "vault-underlying"
          }
      )
    }
    val amount =
      split?.let { guardedGasInput(distribution, slot, it, offset, gross) }
        ?: nativePayoutAmount(gross, offset, leg, distribution)
    check(depositAtoms(amount, true) >= depositAtoms(allocation.getString("inputAtoms"), true))
    val cap = minOf(maximumProviderFeeBps, allocation.getInt("providerFeeBps"))
    val cycleJson = JSONObject(cycle.toString()).put("investmentSlot", slot).toString()
    val runtime =
      JSONObject()
        .put("executionPolicyId", policy.key.policyId)
        .put("chainId", profile)
        .put("family", policy.key.family)
        .put("actions", JSONArray(policy.requiredActions.sorted()))
        .put("maximumProviderFeeBps", maximumProviderFeeBps)
        .put("payoutAsset", policy.payoutAsset)
        .put("gasAsset", policy.gasPayout?.getJSONObject("gasAsset"))
    val funding = if (isPrivate) null else sourceEvidence(source)
    val revision = funding?.getInt("revision") ?: 1
    val scope =
      JSONObject()
        .put("walletGeneration", record.journalId)
        .put("intentId", cycle.getString("intentId"))
        .put("vaultRef", ref)
        .put("journeyId", binding.journeyId)
        .put("cycleIndex", binding.cycle)
        .put("investmentSlot", slot)
        .put("operationId", sourceId)
        .put("revision", revision)
        .put("suballocation", split)
    val expiry = guardedDepositDeadline(row)
    suspend fun active() {
      check(
        System.currentTimeMillis() < expiry &&
          EarnVaultDepositBinding.fromRow(parents.get(binding.journeyId)) == binding
      )
      currentCoroutineContext().ensureActive()
      grant()
    }
    active()
    val previous = op
    val expired =
      previous != null &&
        previous.getJSONObject("proposal").getLong("deadlineMs") <= System.currentTimeMillis()
    if (previous == null || expired) {
      if (previous != null)
        check(
          nativeJsonEqual(previous.get("vaultScope"), scope) &&
            previous.getString("status") == "planned" &&
            !previous.has("signedData") &&
            !previous.optBoolean("signingAuthorizationPending")
        )
      readAuthority(record)
      val auth = readProof()
      val signedRead =
        JSONObject()
          .put("standard", "erc191")
          .put("payload", auth.payload)
          .put("signature", auth.signature)
      val requestFunding =
        JSONObject()
          .put("cycleIndex", binding.cycle)
          .put("journeyId", binding.journeyId)
          .put("distribution", distribution)
          .put("leg", leg)
          .put("splitOffsetAtoms", offset)
          .put("signedData", signedRead)
      if (isPrivate)
        requestFunding.put("kind", "private-balance").put("sourceOperationId", sourceId)
      else
        requestFunding
          .put("earnContractVersion", 3)
          .put("vault", ref)
          .put("sourceAccountIndex", 1)
          .put("source", funding)
          .put("operationId", sourceId)
          .put("revision", revision)
          .put("recipient", owner)
          .put("profileChainId", profile)
      if (previous != null && !isPrivate)
        requestFunding
          .put("replaceExpiredUnsigned", true)
          .put(
            "recoveryEnvelope",
            JSONObject(previous.getString("preparedText")).getString("recoveryEnvelope"),
          )
      val plan =
        gateway.plan(
          JSONObject()
            .put("earnContractVersion", 3)
            .put("vault", ref)
            .put("owner", owner)
            .put(
              "operationId",
              if (isPrivate) sourceId + "_" + slot + guardedGasSuffix(split) else sourceId,
            )
            .put("revision", revision)
            .put("deadline", (expiry / 1000).toString())
            .put("action", "private-payout")
            .put("grossUsdcAtoms", gross)
            .put("minAssetsAtoms", allocation.getString("minimumOutputAtoms"))
            .put("maxProviderFeeBps", cap)
            .put("suballocation", split)
            .put("funding", requestFunding),
          descriptor,
        )
      val content = plan.getJSONObject("proposal")
      val q = if (isPrivate) content else content.getJSONObject("quote")
      check(
        q.getString("amountAtoms") == amount &&
          q.getString("destinationRecipient").equals(owner, true) &&
          depositAtoms(q.getString("minimumDestinationAtoms"), true) >=
            depositAtoms(allocation.getString("minimumOutputAtoms"), true)
      )
      val payload = content.getJSONObject("intent").getString("payload")
      val proposal =
        JSONObject()
          .put("kind", if (isPrivate) "privateEarnPayout" else "confidentialPayoutV3")
          .put("suballocation", split)
          .put("operationId", sourceId)
          .put("revision", revision)
          .put("profileChainId", profile)
          .put("cycleIndex", binding.cycle)
          .put("leg", leg)
          .put("splitOffsetAtoms", offset)
          .put("distribution", distribution)
          .put("creditedAtoms", gross)
          .put("amountAtoms", amount)
          .put("expectedSigner", confidential)
          .put("expectedRecipient", owner)
          .put("minimumDestinationAtoms", q.getString("minimumDestinationAtoms"))
          .put("deadlineMs", if (isPrivate) q.getLong("expiresAtMs") else q.getLong("deadlineMs"))
      if (isPrivate) proposal.put("version", 3).put("source", checkNotNull(pairSource))
      else
        proposal
          .put("sourceAccountIndex", 1)
          .put("sourceOwner", funding!!.getString("sourceOwner"))
          .put("sourceQuoteId", q.getString("sourceQuoteId"))
          .put("sourceTransactionHash", q.getString("sourceTransactionHash"))
          .put("sourceHistoryId", q.getString("sourceHistoryId"))
          .put("quoteId", q.getString("quoteId"))
      op =
        if (previous != null)
          journal.refreshUnsigned(
            id,
            previous.getInt("revision"),
            proposal,
            content.toString(),
            JSONObject(payload).getString("nonce"),
            utf8EarnHash(payload),
          )
        else
          journal.create(
            proposal,
            content.toString(),
            JSONObject(payload).getString("nonce"),
            utf8EarnHash(payload),
            "0x" +
              ByteArray(32).also(java.security.SecureRandom()::nextBytes).joinToString("") {
                "%02x".format(it)
              },
            vaultScope = scope,
            manifestChildId = id,
          )
    }
    val operation = checkNotNull(op)
    check(
      nativeJsonEqual(operation.get("vaultScope"), scope) &&
        !operation.has("signedData") &&
        operation.getString("status") == "planned"
    )
    val p = operation.getJSONObject("proposal")
    check(
      p.getString("amountAtoms") == amount && p.getString("expectedRecipient").equals(owner, true)
    )
    val terms =
      JSONObject()
        .put("walletGeneration", record.journalId)
        .put("intentId", cycle.getString("intentId"))
        .put("version", 3)
        .put("vaultRef", ref)
        .put("journeyId", binding.journeyId)
        .put("maximumProviderFeeBps", cap)
        .put("proposal", p)
    val prepared = operation.getString("preparedText")
    val localRev = operation.getInt("revision")
    val payload = JSONObject(prepared).getJSONObject("intent").getString("payload")
    val saved =
      if (isPrivate) {
        readAuthority(record)
        val balance = JSONObject(ConfidentialBalance().read(readProof(), confidential))
        val debited =
          journal
            .all()
            .filter {
              it.has("signedData") &&
                it.getJSONObject("proposal").getString("operationId") == sourceId
            }
            .sumOf { depositAtoms(it.getJSONObject("proposal").getString("amountAtoms"), true) }
        val otherPending =
          journal
            .all()
            .filter { other ->
              val child = other.getJSONObject("proposal")
              child.getString("operationId") != sourceId &&
                child.getString("expectedSigner").equals(confidential, true) &&
                other.has("signedData") &&
                other.getString("status") != "paid"
            }
            .sumOf { depositAtoms(it.getJSONObject("proposal").getString("amountAtoms"), true) }
        requireAvailableFunds(
          depositAtoms(balance.getString("available")),
          depositAtoms(gross, true) - debited + otherPending,
        )
        val evidence =
          JSONObject(scope.toString())
            .put("nonce", operation.getString("nonce"))
            .put("payloadHash", operation.getString("payloadHash"))
            .put("reservationId", operation.getString("reservationId"))
            .put("reservedAtoms", amount)
            .put("unresolved", false)
        PrivateEarnPayoutOperation.newV3(
            registry,
            cycleJson,
            runtime.toString(),
            terms.toString(),
            record.entropy,
          )
          .use { core ->
            val text = core.prepare(prepared, balance.toString(), evidence.toString())
            val hash = core.reviewHash()
            requireDistributionPayoutSigningStorage(operation, payload, text, hash)
            active()
            core.approve(hash)
            journal.saveSigned(id, leg, localRev, core.sign(evidence.toString()), text, hash)
          }
      } else {
        val parsed =
          funded.decodeGuarded(
            prepared,
            (if (split?.optString("purpose") == "gas-reserve")
                checkNotNull(policy.gasPayout).getJSONObject("gasAsset")
              else policy.payoutAsset)
              .getString("feeRoute"),
          )
        val evidence = journal.evidence(id, leg, localRev, System.currentTimeMillis())
        EarnPayoutOperation.newV3(
            registry,
            cycleJson,
            runtime.toString(),
            terms.toString(),
            record.entropy,
          )
          .use { core ->
            val text =
              core.prepareV3(
                revision.toULong(),
                parsed.credit,
                parsed.quote,
                payload,
                evidence,
                JSONObject(prepared).getJSONObject("quote").toString(),
                scope.toString(),
              )
            val hash = core.reviewHash()
            requireDistributionPayoutSigningStorage(operation, payload, text, hash)
            active()
            core.approve(revision.toULong(), hash)
            val result = core.signV3(revision.toULong(), evidence, scope.toString())
            check(
              result.payload == payload &&
                result.payloadHash == operation.getString("payloadHash") &&
                result.reviewHash == hash &&
                result.nonce == operation.getString("nonce")
            )
            journal.saveSigned(id, leg, localRev, payoutSignedData(result), text, hash)
          }
      }
    active()
    val signedData = saved.getString("signedData")
    val response =
      if (isPrivate)
        NativeCashoutGateway(auth = { error("Submission does not require a new auth payload") })
          .submit(signedData)
      else
        funded.submit(
          JSONObject()
            .put("recoveryEnvelope", JSONObject(prepared).getString("recoveryEnvelope"))
            .put("operationId", sourceId)
            .put("revision", revision)
            .put("leg", leg)
            .put("distribution", distribution)
            .put("quoteId", p.getString("quoteId"))
            .put("signedData", JSONObject(signedData))
        )
    requireDistributionPayoutResponseStorage(p, "submission", response)
    journal.update(id, leg, saved.getInt("revision")) {
      it.put("submission", response).put("status", "submitted")
      if (response.has("intentHash")) it.put("intentHash", response.getString("intentHash"))
    }
  }
}

/** Uses the independently compiled provider assets; signed metadata cannot install a new token. */
internal fun guardedPayoutAsset(chain: Int): JSONObject {
  val (token, asset) =
    when (chain) {
      1 -> ETH_EARN_USDC.lowercase() to ETH_USDC_ORIGIN_ASSET
      4663 -> HOOD_EARN_USDG.lowercase() to EARN_HOOD_ASSET
      else -> fundingNetwork(chain).let { it.token.lowercase() to it.originAsset }
    }
  val route =
    mapOf(
        1 to "payoutEthereum",
        4663 to "payoutRobinhood",
        143 to "payoutMonadUsdc",
        8453 to "payoutBaseUsdc",
        42161 to "payoutArbitrumUsdc",
        43114 to "payoutAvalancheUsdc",
      )
      .getValue(chain)
  return JSONObject()
    .put("chainId", chain)
    .put("address", token)
    .put("assetId", asset)
    .put("symbol", if (chain == 4663) "USDG" else "USDC")
    .put("decimals", 6)
    .put("feeRoute", route)
}

internal suspend fun reconcileGuardedPayouts(
  context: Context,
  record: WalletRecord,
  row: JSONObject,
  policy: EarnVaultRuntimePolicy,
  readAuthority: (WalletRecord) -> Unit,
) {
  val review = row.getJSONObject("review")
  val ref = row.getJSONObject("vaultRef")
  val chain = row.getInt("chainId")
  val group = earnPayoutGroup(review)
  val journal = guardedPayoutJournal(context, record)
  val children = earnPayoutGroupChildren(group, journal.all(), chain, ref)
  if (children.none { it?.has("signedData") == true }) return
  val id = depositDigest(depositCanonical(group))
  val old = journal.group(id) ?: JSONObject()
  if (old.optString("status") == "paid") return
  val asset = policy.payoutAsset
  val chainPolicy =
    GroupReceiptChainPolicy.finalized(FundingNetwork(chain, asset.getString("address"), "", ""))
  val gateway =
    EarnPayoutGroupGateway(
      guardedEoaRpc(chain),
      owners = {
        readAuthority(record)
        val all = review.getJSONArray("fundingRows").objects()
        val owners = JSONArray()
        fun add(a: uniffi.gizu_stored_signer_core.EarnReadAuthentication) {
          owners.put(
            JSONObject()
              .put("standard", "erc191")
              .put("payload", a.payload)
              .put("signature", a.signature)
          )
        }
        if (all.any { !isPrivateDepositSource(it) })
          add(guardedPrivateRead(record, sharedConfidential(record)))
        all
          .filter(::isPrivateDepositSource)
          .map { it.getJSONObject("proposal").getJSONObject("source") }
          .distinctBy { it.getString("address").lowercase() }
          .forEach {
            if (
              !(all.any { r -> !isPrivateDepositSource(r) } &&
                it.getString("address").equals(sharedConfidential(record), true))
            )
              add(privateDepositReadAuth(record, it) { readAuthority(record) })
          }
        owners
      },
      post = { proof ->
        val request =
          JSONObject()
            .put("earnContractVersion", 3)
            .put("action", "payout-group")
            .put("proof", proof)
            .put("vault", ref)
            .put("sealedRegistryJson", row.getString("sealedRegistry"))
        val res =
          JSONObject(
            NativeRpcTransport(EARN_NATIVE_BACKEND.removeSuffix("/native") + "/v3/settlement")
              .post(request.toString())
          )
        check(nativeJsonEqual(res.get("vault"), ref) && res.getInt("chainId") == chain)
        res
      },
      persistCandidates = { proof -> journal.saveGroup(group, children, proof, chain, ref) },
      beforeCandidatePost = {
        readAuthority(record)
        WalletRecoveryRuntime.beforeSubmission()
      },
      chainPolicy = chainPolicy,
    )
  val result = gateway.status(group, children, old)
  readAuthority(record)
  journal.saveGroup(group, children, result, chain, ref)
}
