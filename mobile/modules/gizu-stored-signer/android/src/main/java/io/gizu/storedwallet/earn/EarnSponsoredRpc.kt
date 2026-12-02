package io.gizu.storedwallet

import org.json.JSONArray
import org.json.JSONObject
import uniffi.gizu_stored_signer_core.*

internal const val EARN_ENTRY_POINT = "0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108"
internal const val EARN_IMPLEMENTATION = "0xe6Cae83BdE06E4c305530e199D7217f42808555B"
internal const val EARN_PAYMASTER = "0x888888888888Ec68A58AB8094Cc1AD20Ba3D2402"
internal const val MONAD_EARN_USDC = "0x754704Bc059F8C67012fEd69BC8A327a5aafb603"
internal const val HOOD_EARN_USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168"
internal const val HOOD_EARN_VAULT = "0xBeEff033F34C046626B8D0A041844C5d1A5409dd"
internal const val HOOD_EARN_ROUTER = "0xcC108538f36242D6E0d6B9255f6D9Ccd137D70Fe"
internal const val EARN_PRIVATE_ASSET = PRIVATE_USDC_ASSET
internal const val EARN_HOOD_ASSET =
  "nep141:hood-0x5fc5360d0400a0fd4f2af552add042d716f1d168.omft.near"

internal class EarnSponsoredChainRpc(chain: Int) : TransferRpc {
  private val transport =
    NativeRpcTransport(
      when (chain) {
        143,
        8453,
        42161,
        43114 -> fundingNetwork(chain).rpc
        4663 -> "https://rpc.mainnet.chain.robinhood.com"
        else -> error("Unsupported chain")
      }
    )

  override suspend fun call(method: String, params: JSONArray): Any =
    nativeEarnRpc(transport, method, params)
}

internal class EarnSponsoredBundlerRpc(private val chain: Int) : TransferRpc {
  init {
    check(chain in setOf(143, 8453, 42161, 43114, 4663))
  }

  private val transport = NativeRpcTransport("$EARN_NATIVE_BACKEND/bundler/$chain")

  override suspend fun call(method: String, params: JSONArray): Any {
    if (chain == 43114) {
      check(method in setOf("gizu_submitPermit", "gizu_getPermitReceipt") && params.length() == 1)
      val route = if (method == "gizu_submitPermit") "submit" else "receipt"
      return JSONObject(
        NativeRpcTransport(
            EARN_NATIVE_BACKEND.removeSuffix("/earn/native") + "/funding/43114/$route"
          )
          .post(params.getJSONObject(0).toString())
      )
    }
    check(
      method in
        setOf(
          "pm_getPaymasterData",
          "eth_sendUserOperation",
          "eth_getUserOperationReceipt",
          "eth_getUserOperationByHash",
          "eth_supportedEntryPoints",
        )
    )
    return nativeEarnRpc(transport, method, params)
  }
}

internal class EarnRpcRejection(val method: String, val rpcCode: Long, val hint: String) :
  Exception("Native RPC rejected a request")

internal suspend fun nativeEarnRpc(
  transport: NativeRpcTransport,
  method: String,
  params: JSONArray,
): Any {
  val response =
    JSONObject(
      transport.post(
        JSONObject()
          .put("jsonrpc", "2.0")
          .put("id", 1)
          .put("method", method)
          .put("params", params)
          .toString()
      )
    )
  check(response.getString("jsonrpc") == "2.0" && response.getInt("id") == 1)
  response.optJSONObject("error")?.let { error ->
    val code = error.optLong("code", 0)
    val message = error.optString("message").lowercase(java.util.Locale.ROOT)
    val aa = Regex("""\baa[0-9]{2}\b""").find(message)?.value?.uppercase(java.util.Locale.ROOT)
    val hint =
      when {
        code == -32005L || "rate limit" in message || "too many requests" in message ->
          "RATE_LIMITED"
        code == -32601L -> "UNSUPPORTED_METHOD"
        code == -32602L -> "INVALID_PARAMS"
        "block not found" in message ||
          "header not found" in message ||
          "unknown block" in message -> "BLOCK_UNAVAILABLE"
        aa != null -> aa
        else -> "REJECTED"
      }
    throw EarnRpcRejection(method, code, hint)
  }
  check(!response.has("error"))
  return response.get("result")
}

internal fun utf8EarnHash(value: String): String =
  earnContractCodeHash("0x" + value.toByteArray().joinToString("") { "%02x".format(it) })

internal data class NativeEarnRouteProof(
  val binding: NativeEarnQuoteBinding,
  val minimumCreditAtoms: String,
  val originAsset: String,
  val recoveryEnvelope: String? = null,
  val maximumCreditAtoms: String? = null,
)

/**
 * Native TLS fetch of the server's previously verified executable quote registry; JS is never
 * proof.
 */
internal class NativeEarnQuoteGateway(
  private val post: suspend (String, String) -> String = { endpoint, body ->
    NativeRpcTransport("$EARN_NATIVE_BACKEND/$endpoint").post(body)
  },
  private val hashBody: (String) -> String = ::utf8EarnHash,
  private val now: () -> Long = { System.currentTimeMillis() / 1000 },
  private val quotes: EarnQuoteJournal? = null,
) {
  private val routeFields =
    listOf(
      "operationId",
      "revision",
      "quoteId",
      "chainId",
      "token",
      "amountAtoms",
      "confidentialAccount",
      "refundOwner",
      "recipient",
    )
  private val routeAddresses = setOf("token", "confidentialAccount", "refundOwner", "recipient")

  private suspend fun scopedSource(
    scope: JSONObject,
    request: JSONObject,
    profile: Int,
  ): Pair<String, JSONObject> {
    val body = JSONObject(scope.toString()).put("quote", request)
    val text =
      NativeRpcTransport(EARN_NATIVE_BACKEND.removeSuffix("/native") + "/v3/source-quote")
        .post(body.toString())
    val envelope = JSONObject(text)
    for (field in scope.keys()) check(nativeJsonEqual(envelope.get(field), scope.get(field)))
    check(envelope.getInt("profileChainId") == profile)
    val quote = envelope.getJSONObject("quote")
    check(quote.getString("settlementQuoteEnvelope").isNotBlank())
    return text to quote
  }

  suspend fun create(
    chain: Int,
    operationId: String,
    revision: Int,
    owner: String,
    confidential: String,
    amount: String,
    returning: Boolean,
    returnAsset: String = "usdc",
    sourceChainId: Int = 143,
    sourceScope: JSONObject? = null,
  ): Map<String, Any> {
    val funding = fundingNetwork(sourceChainId)
    check(!returning || sourceChainId == 143)
    check(
      (chain in setOf(1, 4663) || sourceScope != null && !returning) &&
        returnAsset in setOf("usdc", "native") &&
        (chain == 1 || returnAsset == "usdc")
    )
    earnAddressWord(owner)
    earnAddressWord(confidential)
    earnNumberWord(amount)
    val body =
      JSONObject()
        .put("operationId", operationId)
        .put("revision", revision)
        .put("profileChainId", chain)
        .put("sourceOwner", owner)
        .put("confidentialAccount", confidential)
        .put("amountAtoms", amount)
        .put("settlementMode", "balance-delta-v1")
    if (returning && chain == 1) body.put("returnAsset", returnAsset)
    if (!returning && sourceChainId != 143) body.put("sourceChainId", sourceChainId)
    val saved = quotes?.get(operationId, revision)
    val response =
      if (sourceScope != null) {
        check(!returning && sourceScope.getInt("sourceAccountIndex") == 1)
        body.remove("profileChainId")
        body.put("sourceChainId", sourceChainId)
        saved?.let { body.put("recoveryEnvelope", it.getString("recoveryEnvelope")) }
        scopedSource(sourceScope, body, chain).second
      } else if (saved != null) {
        val expectedChain = if (returning) chain else sourceChainId
        val expectedToken =
          if (!returning) funding.token
          else if (chain == 4663) HOOD_EARN_USDG
          else if (returnAsset == "native") ETH_NATIVE_TOKEN else ETH_EARN_USDC
        check(
          saved.getString("amountAtoms") == amount &&
            saved.getInt("chainId") == expectedChain &&
            saved.getString("token").equals(expectedToken, true)
        )
        check(
          saved.getString("confidentialAccount").equals(confidential, true) &&
            saved.getString("refundOwner").equals(owner, true)
        )
        val request = JSONObject()
        for (field in routeFields) request.put(field, saved.get(field))
        request.put("recoveryEnvelope", saved.getString("recoveryEnvelope"))
        JSONObject(post("quote-binding", request.toString()))
      } else JSONObject(post(if (returning) "return-quote" else "source-quote", body.toString()))
    check(
      response.getString("operationId") == operationId && response.getInt("revision") == revision
    )
    val feePolicy =
      nativeEarnFeePolicy(
        response,
        "providerFeeBps",
        if (!returning) "source"
        else if (chain == 4663) "returnRobinhood"
        else if (returnAsset == "native") "returnEth" else "returnUsdc",
      )
    val expectedChain = if (returning) chain else sourceChainId
    val token =
      if (!returning) funding.token
      else if (chain == 4663) HOOD_EARN_USDG
      else if (returnAsset == "native") ETH_NATIVE_TOKEN else ETH_EARN_USDC
    check(
      response.getInt("chainId") == expectedChain &&
        response.getString("token").equals(token, true) &&
        response.getString("amountAtoms") == amount
    )
    check(
      response.getString("confidentialAccount").equals(confidential, true) &&
        response.getString("refundOwner").equals(owner, true)
    )
    earnAddressWord(response.getString("recipient"))
    earnHash(response.getString("authenticatedBodyHash"))
    val expires = response.getLong("expiresAt")
    check(expires > now() && expires <= now() + 600)
    val minimum = response.getString("minimumCreditAtoms")
    earnNumberWord(minimum)
    check(minimum.toBigInteger().signum() > 0)
    check(
      response.getString("originAsset") ==
        if (!returning) funding.originAsset
        else if (chain == 4663) EARN_HOOD_ASSET
        else if (returnAsset == "native") ETH_NATIVE_ORIGIN_ASSET else ETH_USDC_ORIGIN_ASSET
    )
    if (sourceScope == null || saved == null)
      quotes?.save(response) // A failed durable commit must never release a public quote.
    val result =
      mutableMapOf<String, Any>(
        "operationId" to operationId,
        "revision" to revision,
        "quoteId" to response.getString("quoteId"),
        "recipient" to response.getString("recipient"),
        "chainId" to expectedChain,
        "token" to token,
        "amountAtoms" to amount,
        "confidentialAccount" to confidential,
        "refundOwner" to owner,
        "expiresAt" to expires,
        "expiresAtMs" to expires * 1000,
        "quotedAtMs" to System.currentTimeMillis(),
        "minimumCreditAtoms" to minimum,
        "providerFeeBps" to response.getInt("providerFeeBps"),
        "originAsset" to response.getString("originAsset"),
      )
    if (feePolicy != null) result["feePolicy"] = nativeEarnFeeMap(JSONObject(feePolicy))
    return result
  }

  suspend fun binding(
    proposal: JSONObject,
    sourceScope: JSONObject? = null,
  ): NativeEarnRouteProof? {
    val proposal = JSONObject(proposal.toString())
    val kind = proposal.getString("kind")
    if (kind !in setOf("sourceFunding", "hoodTokenReturn", "returnUsdc", "returnEth")) return null
    if (kind in setOf("returnUsdc", "returnEth"))
      proposal.put("token", if (kind == "returnEth") ETH_NATIVE_TOKEN else ETH_EARN_USDC)
    val fields = routeFields
    val request = JSONObject()
    for (field in fields) request.put(field, proposal.get(field))
    val saved = quotes?.get(proposal.getString("operationId"), proposal.getInt("revision"))
    if (saved != null) {
      for (field in fields) check(
        if (field in routeAddresses)
          saved.get(field).toString().equals(proposal.get(field).toString(), true)
        else saved.get(field).toString() == proposal.get(field).toString()
      ) {
        "Protected quote changed"
      }
      request.put("recoveryEnvelope", saved.getString("recoveryEnvelope"))
    }
    val text: String
    val response: JSONObject
    if (sourceScope == null) {
      text = post("quote-binding", request.toString())
      response = JSONObject(text)
    } else {
      check(kind == "sourceFunding" && proposal.getInt("sourceAccountIndex") == 1)
      val source =
        JSONObject()
          .put("operationId", proposal.get("operationId"))
          .put("revision", proposal.get("revision"))
          .put("sourceChainId", proposal.get("chainId"))
          .put("sourceOwner", proposal.get("refundOwner"))
          .put("confidentialAccount", proposal.get("confidentialAccount"))
          .put("amountAtoms", proposal.get("amountAtoms"))
          .put("settlementMode", "balance-delta-v1")
      saved?.let { source.put("recoveryEnvelope", it.getString("recoveryEnvelope")) }
      val recovered = scopedSource(sourceScope, source, proposal.getInt("profileChainId"))
      text = recovered.first
      response = recovered.second
    }
    val feePolicy =
      nativeEarnFeePolicy(
        response,
        "providerFeeBps",
        when (kind) {
          "sourceFunding" -> "source"
          "hoodTokenReturn" -> "returnRobinhood"
          "returnEth" -> "returnEth"
          else -> "returnUsdc"
        },
      )
    val addresses = routeAddresses
    for (field in fields) {
      val received = response.get(field).toString()
      val expected = proposal.get(field).toString()
      check(if (field in addresses) received.equals(expected, true) else received == expected) {
        "Native quote binding changed"
      }
    }
    val expires = response.getLong("expiresAt")
    check(expires >= proposal.getLong("deadline") && expires > now() && expires <= now() + 600)
    // Local hash commits the independently obtained native TLS body, not a JS claimed hash.
    val minimum = response.getString("minimumCreditAtoms")
    earnNumberWord(minimum)
    check(minimum.toBigInteger().signum() > 0)
    val origin = response.getString("originAsset")
    check(
      origin ==
        when (kind) {
          "sourceFunding" -> fundingNetwork(proposal.getInt("chainId")).originAsset
          "hoodTokenReturn" -> EARN_HOOD_ASSET
          "returnEth" -> ETH_NATIVE_ORIGIN_ASSET
          else -> ETH_USDC_ORIGIN_ASSET
        }
    )
    val binding =
      NativeEarnQuoteBinding(
        response.getString("operationId"),
        response.getLong("revision").toULong(),
        response.getString("quoteId"),
        response.getLong("chainId").toULong(),
        response.getString("token"),
        response.getString("recipient"),
        response.getString("amountAtoms"),
        response.getString("confidentialAccount"),
        response.getString("refundOwner"),
        expires.toULong(),
        hashBody(text),
        feePolicy,
      )
    if (sourceScope == null || saved == null) quotes?.save(response)
    return NativeEarnRouteProof(
      binding,
      minimum,
      origin,
      response
        .optString(if (sourceScope == null) "recoveryEnvelope" else "settlementQuoteEnvelope")
        .takeIf { it.isNotEmpty() },
      response.optString("maximumCreditAtoms").takeIf { it.isNotEmpty() },
    )
  }
}

internal class EarnSponsoredStateLoader(
  private val rpc: TransferRpc,
  private val hashCode: (String) -> String = ::earnContractCodeHash,
) {
  /** Fixed native RPC reads bind the existing ceremony to Circle USDC and the pinned MEE suite. */
  suspend fun loadPermit(p: JSONObject, prepared: JSONObject? = null): JSONObject {
    check(
      p.getInt("chainId") == 43114 &&
        p.getString("kind") == "sourceFunding" &&
        p.getString("token").equals(fundingNetwork(43114).token, true)
    )
    check(quantity(rpc.text("eth_chainId")) == 43114.toBigInteger())
    val owner = p.getString("expectedFrom")
    val token = fundingNetwork(43114).token
    val block = rpc.call("eth_getBlockByNumber", JSONArray().put("latest").put(false)) as JSONObject
    requireFreshEarnBlock(block)
    val blockHash = earnHash(block.getString("hash"))
    val pinned = earnPinnedBlock(blockHash)
    suspend fun read(method: String, first: Any) =
      rpc.call(method, JSONArray().put(first).put(pinned)) as String
    suspend fun call(to: String, data: String) =
      read("eth_call", JSONObject().put("to", to).put("data", data))
    val query = JSONObject(avalanchePermitCompanionQuery(owner))
    val companion =
      "0x" +
        call(query.getString("to"), query.getString("data")).also { earnAbiWord(it) }.takeLast(40)
    val code = read("eth_getCode", companion)
    val word = earnAddressWord(owner)
    val hashes = JSONObject()
    for ((name, address) in
      mapOf(
        "implementation" to "0x0000B1c01cB3b5770D8806f0D214d50131a08a5B",
        "factory" to "0x0000b1C08f1418dA76B5E99c1Bf5718486cf8c53",
        "bootstrap" to "0x0000B1c0A80cb7DD166a15e7390b8A4Ced4500C6",
        "validator" to "0x0000B1C0790E5a28293276C320d2B95D651dBaD6",
        "entryPoint" to "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
        "paymaster" to "0x00e13d60ac6d8DBC9786f77ef9F6696e8E2a075F",
      )) {
      hashes.put(name, hashCode(read("eth_getCode", address).also { check(it != "0x") }))
    }
    val result =
      JSONObject()
        .put("chainId", 43114)
        .put("owner", owner)
        .put("observedAt", System.currentTimeMillis() / 1000)
        .put("blockNumber", quantity(block.getString("number")).longValueExact())
        .put("blockHash", blockHash)
        .put("parentHash", earnHash(block.getString("parentHash")))
        .put("tokenBalanceAtoms", earnAbiWord(call(token, "0x70a08231$word")).toString())
        .put("tokenDecimals", earnAbiWord(call(token, "0x313ce567")).intValueExact())
        .put(
          "permitNonce",
          earnAbiWord(call(token, earnEventTopic("nonces(address)").take(10) + word)).toString(),
        )
        .put("domainSeparator", earnHash(call(token, "0x3644e515")))
        .put("companion", companion)
        .put("companionCode", code)
        .put(
          "factoryImplementation",
          "0x" +
            call(query.getString("to"), earnEventTopic("ACCOUNT_IMPLEMENTATION()").take(10))
              .also { earnAbiWord(it) }
              .takeLast(40),
        )
        .put("contractCodeHashes", hashes)
    if (code != "0x") {
      val slot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"
      val implementation =
        rpc.call("eth_getStorageAt", JSONArray().put(companion).put(slot).put(pinned)) as String
      result.put(
        "companionImplementation",
        "0x" + implementation.also { earnAbiWord(it) }.takeLast(40),
      )
      result.put(
        "validatorOwner",
        "0x" +
          call(
              "0x0000B1C0790E5a28293276C320d2B95D651dBaD6",
              earnEventTopic("getOwner(address)").take(10) + earnAddressWord(companion),
            )
            .also { earnAbiWord(it) }
            .takeLast(40),
      )
    }
    val nonces = JSONArray()
    if (prepared != null) {
      val ops = prepared.getJSONObject("quote").getJSONArray("userOps")
      check(ops.length() == 3)
      for (i in 0 until ops.length()) {
        val nonce = ops.getJSONObject(i).getJSONObject("userOp").getString("nonce").toBigInteger()
        check(nonce.signum() >= 0 && nonce.bitLength() <= 256)
        val key = nonce.shiftRight(64).toString()
        nonces.put(
          earnAbiWord(
              call(
                "0x0000000071727De22E5E9d8BAf0edAc6f37da032",
                "0x35567e1a" + earnAddressWord(companion) + earnNumberWord(key),
              )
            )
            .toString()
        )
      }
    }
    result.put("userOperationNonces", nonces)
    val checked =
      rpc.call("eth_getBlockByNumber", JSONArray().put(block.getString("number")).put(false))
        as JSONObject
    check(earnHash(checked.getString("hash")) == blockHash)
    return result
  }

  suspend fun load(p: JSONObject): NativeSponsoredState = loadAt(p, null)

  suspend fun loadAt(p: JSONObject, canonicalHash: String?): NativeSponsoredState {
    val chain = p.getLong("chainId")
    if (chain == 43114L) return permitSponsoredState(loadPermit(p))
    check(
      chain in setOf(143L, 8453L, 42161L, 4663L) &&
        quantity(rpc.text("eth_chainId")) == chain.toBigInteger()
    )
    val owner = p.getString("expectedFrom")
    val token = if (chain == 4663L) HOOD_EARN_USDG else fundingNetwork(chain.toInt()).token
    check(p.getString("token").equals(token, true))
    val block =
      if (canonicalHash == null)
        rpc.call("eth_getBlockByNumber", JSONArray().put("latest").put(false)) as JSONObject
      else
        (rpc.call("eth_getBlockByHash", JSONArray().put(earnHash(canonicalHash)).put(false))
            as JSONObject)
          .also { check(earnHash(it.getString("hash")) == earnHash(canonicalHash)) }
    requireFreshEarnBlock(block)
    val blockHash = earnHash(block.getString("hash"))
    val pinned = earnPinnedBlock(blockHash)
    suspend fun read(method: String, first: Any) =
      rpc.call(method, JSONArray().put(first).put(pinned)) as String
    suspend fun call(to: String, data: String) =
      read("eth_call", JSONObject().put("to", to).put("data", data))
    suspend fun uint(to: String, data: String) = earnAbiWord(call(to, data)).toString()
    val word = earnAddressWord(owner)
    val zero = "0".repeat(64)
    val epNonce = earnAbiWord(call(EARN_ENTRY_POINT, "0x35567e1a$word$zero"))
    val pending = quantity(rpc.text("eth_getTransactionCount", owner, "pending"))
    val latest = quantity(read("eth_getTransactionCount", owner))
    check(pending == latest && pending.bitLength() <= 63)
    val held = uint(token, "0x70a08231$word")
    val allowance = uint(token, "0xdd62ed3e$word${earnAddressWord(EARN_PAYMASTER)}")
    val decimals = earnAbiWord(call(token, "0x313ce567"))
    check(decimals == 6.toBigInteger())
    val ownerCode = read("eth_getCode", owner)
    val recipientCode =
      if (p.has("recipient")) read("eth_getCode", p.getString("recipient")) else "0x"
    suspend fun code(address: String): String =
      read("eth_getCode", address).also { check(it != "0x") }.let(hashCode)
    val tokenHash = code(token)
    val pmHash = code(EARN_PAYMASTER)
    val implementationHash = code(EARN_IMPLEMENTATION)
    val epHash = code(EARN_ENTRY_POINT)
    var shares = "0"
    var preview = "0"
    var maxRedeem = "0"
    var asset = token
    var vaultHash = "0x" + "0".repeat(64)
    var routerHash = vaultHash
    if (chain == 4663L) {
      shares = uint(HOOD_EARN_VAULT, "0x70a08231$word")
      preview =
        uint(
          HOOD_EARN_VAULT,
          "${if (p.has("requestedWithdrawalAtoms")) "0x4cdad506" else "0xef8b30f7"}${earnNumberWord(p.getString("amountAtoms"))}",
        )
      maxRedeem = uint(HOOD_EARN_VAULT, "0xd905777e$word")
      val value = call(HOOD_EARN_VAULT, "0x38d52e0f")
      earnAbiWord(value)
      check(value.substring(2, 26) == "0".repeat(24))
      asset = "0x" + value.takeLast(40)
      vaultHash = code(HOOD_EARN_VAULT)
      routerHash = code(HOOD_EARN_ROUTER)
    }
    val canonical =
      rpc.call("eth_getBlockByNumber", JSONArray().put(block.getString("number")).put(false))
        as JSONObject
    check(earnHash(canonical.getString("hash")) == blockHash)
    return NativeSponsoredState(
      chain.toULong(),
      owner,
      (System.currentTimeMillis() / 1000).toULong(),
      quantity(block.getString("number")).longValueExact().toULong(),
      blockHash,
      earnHash(block.getString("parentHash")),
      "0x" + epNonce.toString(16),
      pending.toLong().toULong(),
      latest.toLong().toULong(),
      held,
      allowance,
      shares,
      preview,
      maxRedeem,
      asset,
      6u,
      ownerCode,
      recipientCode,
      quantity(block.getString("baseFeePerGas")).toString(),
      tokenHash,
      pmHash,
      implementationHash,
      epHash,
      vaultHash,
      routerHash,
    )
  }
}

/** Server policy is obtained over fixed native TLS; JS never supplies this proof. */
internal fun nativeEarnFeePolicy(response: JSONObject, totalField: String, route: String): String? {
  val total = response.getInt(totalField)
  val p =
    if (response.has("feePolicy") && !response.isNull("feePolicy"))
      response.getJSONObject("feePolicy")
    else null
  if (p == null) {
    check(total == 2)
    return null
  }
  val identity = Regex("[a-zA-Z0-9_.:-]{1,128}")
  check(
    identity.matches(p.getString("version")) &&
      p.getString("route") == route &&
      p.getInt("totalBps") == total &&
      total in 0..100
  )
  check(p.getInt("integratorFeeBps") == 0 && p.getString("applicationFeeAtoms") == "0")
  check(p.isNull("referral") || identity.matches(p.getString("referral")))
  val fees = p.getJSONArray("appFees")
  check(fees.length() <= 8)
  var sum = 0
  val recipients = mutableSetOf<String>()
  for (i in 0 until fees.length()) {
    val f = fees.getJSONObject(i)
    val recipient = f.getString("recipient")
    val fee = f.getInt("fee")
    check(identity.matches(recipient) && recipients.add(recipient) && fee in 0..100)
    sum += fee
  }
  check(sum == total)
  return p.toString()
}

internal fun nativeEarnFeeMap(p: JSONObject): Map<String, Any?> =
  mapOf(
    "version" to p.getString("version"),
    "route" to p.getString("route"),
    "totalBps" to p.getInt("totalBps"),
    "integratorFeeBps" to 0,
    "applicationFeeAtoms" to "0",
    "referral" to if (p.isNull("referral")) null else p.getString("referral"),
    "appFees" to
      (0 until p.getJSONArray("appFees").length()).map {
        val f = p.getJSONArray("appFees").getJSONObject(it)
        mapOf("recipient" to f.getString("recipient"), "fee" to f.getInt("fee"))
      },
  )

/** Existing journey witnesses consume public source state; permit-only details stay native. */
internal fun permitSponsoredState(s: JSONObject) =
  NativeSponsoredState(
    43114uL,
    s.getString("owner"),
    s.getLong("observedAt").toULong(),
    s.getLong("blockNumber").toULong(),
    s.getString("blockHash"),
    s.getString("parentHash"),
    "0x" + s.getString("permitNonce").toBigInteger().toString(16),
    0uL,
    0uL,
    s.getString("tokenBalanceAtoms"),
    "0",
    "0",
    "0",
    "0",
    fundingNetwork(43114).token,
    6u,
    "0x",
    "0x",
    "0",
    zeroPermitHash,
    zeroPermitHash,
    zeroPermitHash,
    zeroPermitHash,
    zeroPermitHash,
    zeroPermitHash,
  )

private val zeroPermitHash = "0x" + "0".repeat(64)

/** The encrypted journal keeps one opaque source preparation, qualified by its proposal chain. */
internal fun requireUnsignedSponsoredSource(p: JSONObject, unsigned: JSONObject) {
  check(
    !unsigned.has("eip7702Auth") &&
      (!unsigned.has("signature") || unsigned.getString("signature") == "0x")
  )
  if (p.getInt("chainId") != 43114) return
  check(p.getString("kind") == "sourceFunding" && p.getInt("sourceAccountIndex") == 1)
  val source = fundingNetwork(43114)
  check(
    unsigned.getInt("version") == 3 &&
      unsigned.getString("transport") == "biconomy-permit" &&
      unsigned.getInt("chainId") == 43114
  )
  check(
    unsigned.getString("owner").equals(p.getString("expectedFrom"), true) &&
      unsigned.getString("refundOwner").equals(p.getString("expectedFrom"), true)
  )
  check(
    unsigned.getString("token").equals(source.token, true) &&
      p.getString("token").equals(source.token, true) &&
      unsigned.getString("originAsset") == source.originAsset
  )
  check(
    unsigned.getString("depositAddress").equals(p.getString("recipient"), true) &&
      unsigned.getString("principalAtoms") == p.getString("amountAtoms") &&
      unsigned.getString("budgetAtoms") == p.getString("budgetAtoms")
  )
  check(quantity(p.getString("nonce")) == unsigned.getString("permitNonce").toBigInteger())
  val principal = depositAtoms(unsigned.getString("principalAtoms"), true)
  val fee = depositAtoms(unsigned.getString("maximumFeeAtoms"), true)
  val debit = depositAtoms(unsigned.getString("maximumSourceDebitAtoms"), true)
  check(
    principal.signum() > 0 &&
      fee.signum() > 0 &&
      fee <= depositAtoms(p.getString("maximumTokenFeeAtoms"), true) &&
      principal + fee == debit &&
      debit + depositAtoms(p.getString("withdrawalReserveAtoms"), true) <=
        depositAtoms(p.getString("budgetAtoms"), true)
  )
}
