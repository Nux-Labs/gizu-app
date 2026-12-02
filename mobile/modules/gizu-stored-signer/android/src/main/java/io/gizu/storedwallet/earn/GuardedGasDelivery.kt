package io.gizu.storedwallet

import org.json.JSONArray
import org.json.JSONObject

/** Re-read the provider-linked finalized destination transaction and its exact delivery. */
internal suspend fun verifyGuardedGasDelivery(
  rpc: TransferRpc,
  quote: JSONObject,
  asset: JSONObject,
  proof: JSONObject,
): String {
  val owner = quote.getString("destinationRecipient")
  val chain = asset.getInt("chainId")
  check(
    quote.getInt("destinationChainId") == chain &&
      quote.getString("destinationToken").equals(asset.getString("address"), true) &&
      quantity(rpc.text("eth_chainId")) == chain.toBigInteger()
  )
  suspend fun read(method: String, vararg args: Any) =
    rpc.call(method, JSONArray(args.toList())) as JSONObject
  suspend fun block(number: String) = read("eth_getBlockByNumber", number, false)
  val anchor = depositAtoms(quote.getString("referenceBlock"))
  val anchorTag = "0x" + anchor.toString(16)
  check(earnHash(block(anchorTag).getString("hash")) == earnHash(quote.getString("referenceHash")))
  val hash = earnHash(proof.getString("transactionHash"))
  val r = read("eth_getTransactionReceipt", hash)
  val n = quantity(r.getString("blockNumber"))
  val tag = "0x" + n.toString(16)
  val canonical = block(tag)
  val blockHash = earnHash(canonical.getString("hash"))
  check(
    n > anchor &&
      n == depositAtoms(proof.getString("blockNumber")) &&
      quantity(block("finalized").getString("number")) >= n &&
      quantity(r.getString("status")) == 1.toBigInteger()
  )
  check(
    earnHash(r.getString("blockHash")) == blockHash &&
      blockHash == earnHash(proof.getString("blockHash")) &&
      earnHash(r.getString("transactionHash")) == hash
  )
  val quoted =
    if (quote.has("quoteCreatedAtMs")) quote.getLong("quoteCreatedAtMs")
    else quote.getLong("observedAtMs")
  val blockMs =
    Math.multiplyExact(quantity(canonical.getString("timestamp")).longValueExact(), 1000)
  check(blockMs >= quoted - 1000 && blockMs <= System.currentTimeMillis() + 5000)
  val txs = canonical.getJSONArray("transactions")
  check((0 until txs.length()).count { txs.getString(it).equals(hash, true) } == 1)
  val amount = depositAtoms(proof.getString("receivedAtoms"), true)
  check(amount >= depositAtoms(quote.getString("minimumDestinationAtoms"), true))
  quote
    .optString("maximumDestinationAtoms")
    .takeIf { it.isNotBlank() }
    ?.let { check(amount <= depositAtoms(it, true)) }
  if (asset.optString("kind") == "native") {
    check(
      proof.getString("kind") == "direct-native" && asset.getString("delivery") == "direct-native"
    )
    val tx = read("eth_getTransactionByHash", hash)
    check(
      earnHash(tx.getString("hash")) == hash &&
        earnHash(tx.getString("blockHash")) == blockHash &&
        quantity(tx.getString("blockNumber")) == n &&
        tx.getString("to").equals(owner, true) &&
        r.getString("to").equals(owner, true) &&
        r.getString("from").equals(tx.getString("from"), true) &&
        tx.getString("input") == "0x" &&
        quantity(tx.getString("value")) == amount
    )
    val trace =
      read(
        "debug_traceTransaction",
        hash,
        JSONObject().put("tracer", "callTracer").put("timeout", "5s"),
      )
    check(
      trace.getString("type") == "CALL" &&
        !trace.has("error") &&
        trace.getString("input") == "0x" &&
        (!trace.has("calls") || trace.getJSONArray("calls").length() == 0) &&
        trace.getString("to").equals(owner, true) &&
        trace.getString("from").equals(tx.getString("from"), true) &&
        quantity(trace.getString("value")) == amount
    )
  } else {
    check(proof.getString("kind") == "erc20-transfer")
    val log =
      r.getJSONArray("logs").objects().single {
        quantity(it.getString("logIndex")) == proof.getInt("logIndex").toBigInteger()
      }
    check(
      !log.optBoolean("removed") &&
        log.getString("address").equals(asset.getString("address"), true) &&
        earnHash(log.getString("transactionHash")) == hash &&
        earnHash(log.getString("blockHash")) == blockHash
    )
    val topics = log.getJSONArray("topics")
    check(
      topics.length() == 3 &&
        topics.getString(0).equals(earnEventTopic("Transfer(address,address,uint256)"), true) &&
        topics.getString(2).equals("0x" + earnAddressWord(owner), true) &&
        earnAbiWord(log.getString("data")) == amount
    )
  }
  check(
    earnHash(block(tag).getString("hash")) == blockHash &&
      earnHash(block(anchorTag).getString("hash")) == earnHash(quote.getString("referenceHash"))
  )
  return amount.toString()
}

internal suspend fun reconcileGuardedGasPayouts(
  journal: EarnPayoutJournal,
  row: JSONObject,
  policy: EarnVaultRuntimePolicy,
  read: () -> Unit,
) {
  val review = row.getJSONObject("review")
  val reserve = checkNotNull(policy.gasPayout)
  check(nativeJsonEqual(review.get("gasReserve"), reserve))
  val legs = guardedPayoutLegs(review)
  val saved = journal.all().associateBy { it.getString("operationId") }
  if (legs.any { saved[it.id]?.has("signedData") != true }) return
  val proofs = mutableMapOf<String, JSONObject>()
  for (leg in legs) {
    val child = saved.getValue(leg.id)
    val p = child.getJSONObject("proposal")
    val prepared = JSONObject(child.getString("preparedText"))
    val q = prepared.optJSONObject("quote") ?: prepared
    val split = leg.allocation.getJSONObject("suballocation")
    val owner = leg.allocation.getString("recipient")
    val member =
      JSONObject()
        .put("operationId", p.getString("operationId"))
        .put("leg", "invest:" + leg.slot)
        .put("kind", if (p.getString("kind") == "privateEarnPayout") "private" else "funded")
        .put("recipient", owner)
        .put("suballocation", split)
    check(
      nativeJsonEqual(split, p.get("suballocation")) &&
        p.getString("expectedRecipient").equals(owner, true)
    )
    val signed = JSONObject(child.getString("signedData"))
    check(signed.getString("payload") == prepared.getJSONObject("intent").getString("payload"))
    val request =
      JSONObject()
        .put("earnContractVersion", 3)
        .put("vault", row.get("vaultRef"))
        .put("sealedRegistryJson", row.get("sealedRegistry"))
        .put("journeyId", row.get("journeyId"))
        .put("cycleIndex", row.get("cycleIndex"))
        .put("distribution", row.get("distribution"))
        .put("member", member)
        .put(
          "child",
          JSONObject()
            .put("revision", p.getInt("revision"))
            .put("recoveryEnvelope", prepared.getString("recoveryEnvelope"))
            .put("submittedIntent", signed),
        )
    read()
    val out =
      JSONObject(
        NativeRpcTransport(
            EARN_NATIVE_BACKEND.removeSuffix("/native") + "/v3/payout-subleg-settlement"
          )
          .post(request.toString())
      )
    val asset =
      if (split.getString("purpose") == "gas-reserve") reserve.getJSONObject("gasAsset")
      else policy.payoutAsset
    check(
      out.getInt("earnContractVersion") == 3 &&
        nativeJsonEqual(out.get("vault"), row.get("vaultRef")) &&
        nativeJsonEqual(out.get("suballocation"), split) &&
        out.getInt("chainId") == policy.key.chainId &&
        out.getString("recipient").equals(owner, true) &&
        out.getString("assetId") == asset.getString("assetId") &&
        out.getString("minimumDestinationAtoms") == p.getString("minimumDestinationAtoms")
    )
    if (out.getString("status") == "pending") return
    check(out.getString("status") == "confirmed")
    val receipt = out.getJSONObject("receipt")
    check(
      verifyGuardedGasDelivery(policy.runtimeRpc, q, asset, receipt) ==
        out.getString("receivedAtoms")
    )
    proofs[leg.id] = receipt
  }
  read()
  journal.saveSplitGroup(row.getString("journeyId"), row.getJSONObject("vaultRef"), proofs)
}
