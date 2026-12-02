package io.gizu.storedwallet

import org.json.JSONObject
import uniffi.gizu_stored_signer_core.*

internal data class NativePreparedWithdrawal(
  val text: String,
  val credit: NativeEarnReturnedCreditProof,
  val quote: NativeEarnWithdrawalQuoteBinding,
  val payload: String,
  val nonce: String,
  val reference: JSONObject,
  val recoveryEnvelope: String,
)

internal interface WithdrawalGateway {
  fun decode(text: String, fresh: Boolean = true): NativePreparedWithdrawal

  suspend fun prepare(request: JSONObject): NativePreparedWithdrawal

  suspend fun submit(request: JSONObject): JSONObject

  suspend fun settlement(request: JSONObject): JSONObject
}

internal class NativeWithdrawalGateway(
  private val post: suspend (String, String) -> String = { endpoint, body ->
    NativeRpcTransport("$EARN_NATIVE_BACKEND/withdrawal/$endpoint").post(body)
  },
  private val bodyHash: (String) -> String = ::utf8EarnHash,
  private val now: () -> Long = System::currentTimeMillis,
) : WithdrawalGateway {
  override fun decode(text: String, fresh: Boolean): NativePreparedWithdrawal {
    check(text.toByteArray().size <= 1048576)
    val root = JSONObject(text)
    check(root.getBoolean("executionAvailable") && root.getBoolean("nativeJournalRequired"))
    val envelope = root.getString("recoveryEnvelope")
    check(envelope.startsWith("v1.") && envelope.length <= 180000)
    val returned = root.getJSONObject("sourceCredit")
    val wrapper = root.getJSONObject("quote")
    val c = returned.getJSONObject("credit")
    val q = wrapper.getJSONObject("quote")
    val intent = root.getJSONObject("intent")
    check(intent.getString("standard") == "erc191")
    val payload = intent.getString("payload")
    check(payload.toByteArray().size <= 32768)
    val m = JSONObject(payload)
    val nonce = m.getString("nonce")
    check(
      nonce.matches(Regex("[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=")) && nonce != "A".repeat(43) + "="
    )
    if (fresh)
      for (row in listOf(c, q)) {
        check(
          now() - row.getLong("observedAtMs") in 0L..60000L && row.getLong("expiresAtMs") > now()
        )
      }
    val digest = earnHash(bodyHash(text))
    check(q.getString("payloadHash").equals(bodyHash(payload), true))
    val credit =
      NativeEarnSourceCreditProof(
        c.getString("operationId"),
        c.getLong("revision").toULong(),
        c.getLong("profileChainId").toULong(),
        c.getString("sourceQuoteId"),
        c.getString("sourceTransactionHash"),
        c.getString("sourceHistoryId"),
        c.getString("confidentialAccount"),
        c.getString("sourceAssetId"),
        c.getString("sourceToken"),
        c.getLong("sourceChainId").toULong(),
        c.getInt("sourceDecimals").toUInt(),
        c.getString("creditedAtoms"),
        c.getString("privateTokenId"),
        c.getLong("observedAtMs").toULong(),
        c.getLong("expiresAtMs").toULong(),
        digest,
        c.getString("sourceOwner"),
      )
    val feePolicy = nativeEarnFeePolicy(q, "feeBps", "withdrawal")
    val quote =
      NativeEarnPayoutQuoteBinding(
        q.getString("operationId"),
        q.getLong("revision").toULong(),
        q.getLong("profileChainId").toULong(),
        q.getString("leg"),
        q.getString("quoteId"),
        q.getString("depositId"),
        q.getString("confidentialAccount"),
        q.getString("refundAccount"),
        q.getString("sourceQuoteId"),
        q.getString("sourceTransactionHash"),
        q.getString("sourceHistoryId"),
        digest,
        q.getString("sourceAssetId"),
        q.getString("privateTokenId"),
        q.getString("amountAtoms"),
        q.getString("destinationToken"),
        q.getString("destinationRecipient"),
        q.getString("minimumDestinationAtoms"),
        q.getLong("deadlineMs").toULong(),
        q.getLong("observedAtMs").toULong(),
        q.getLong("expiresAtMs").toULong(),
        digest,
        q.getString("payloadHash"),
        q.getInt("feeBps").toUInt(),
        feePolicy,
        q.getInt("integratorFeeBps").toUInt(),
        q.getString("applicationFeeAtoms"),
        q.getString("confidentiality"),
        q.getString("swapType"),
        q.getString("depositType"),
        q.getString("recipientType"),
        q.getString("refundType"),
      )
    check(
      wrapper.getLong("destinationChainId") == 143L &&
        q.getLong("destinationChainId") == 143L &&
        q.getString("leg") == "withdrawal" &&
        q.getString("destinationToken").equals(MONAD_EARN_USDC, true)
    )
    earnHash(q.getString("referenceHash"))
    earnNumberWord(q.getString("referenceBlock"))
    earnNumberWord(q.getString("initialDestinationAtoms"))
    return NativePreparedWithdrawal(
      text,
      NativeEarnReturnedCreditProof(returned.getString("returnOperationId"), credit),
      NativeEarnWithdrawalQuoteBinding(143uL, quote),
      payload,
      nonce,
      JSONObject(q.toString()),
      envelope,
    )
  }

  override suspend fun prepare(request: JSONObject) = decode(post("prepare", request.toString()))

  override suspend fun submit(request: JSONObject) = JSONObject(post("submit", request.toString()))

  override suspend fun settlement(request: JSONObject): JSONObject {
    val text = post("settlement", request.toString())
    check(text.toByteArray().size <= 1048576)
    return JSONObject(text).put("nativeTlsBodyHash", earnHash(bodyHash(text)))
  }
}

internal data class GuardedVaultShares(
  val capacityAssets: String,
  val capacityShares: String,
  val selectedShares: String,
  val previewAssets: String,
)

/**
 * All ERC-4626 limits, previews and units come from one canonical block. Vault families whose
 * reported limits differ from ERC-4626 require their own independently qualified adapter.
 */
internal suspend fun readGuardedVaultShares(
  rpc: TransferRpc,
  descriptor: JSONObject,
  owner: String,
  amountAtoms: String? = null,
  fixedMaxShares: String? = null,
  policy: EarnVaultRuntimePolicy? = null,
  sealedRegistry: String? = null,
  nowSeconds: () -> Long = { System.currentTimeMillis() / 1000 },
): GuardedVaultShares {
  check(quantity(rpc.text("eth_chainId")) == descriptor.getLong("chainId").toBigInteger())
  val vault = descriptor.getString("address")
  val asset = descriptor.getJSONObject("asset")
  val block =
    rpc.call("eth_getBlockByNumber", org.json.JSONArray().put("latest").put(false)) as JSONObject
  requireFreshEarnBlock(block, nowSeconds())
  val anchor = earnPinnedBlock(block.getString("hash"))
  suspend fun word(token: String, selector: String, arg: String = "") =
    earnAbiWord(
      rpc.call(
        "eth_call",
        org.json
          .JSONArray()
          .put(JSONObject().put("to", token).put("data", selector + arg))
          .put(anchor),
      ) as String
    )
  val underlying = asset.getString("address")
  check(word(vault, "0x38d52e0f") == earnAddressWord(underlying).toBigInteger(16))
  check(word(underlying, "0x313ce567").intValueExact() == asset.getInt("decimals"))
  check(word(vault, "0x313ce567").intValueExact() == descriptor.getInt("shareDecimals"))
  val address = earnAddressWord(owner)
  val limits =
    if (descriptor.optString("family", "erc4626") == "erc4626") null
    else verifiedMorphoLimits(rpc, checkNotNull(policy), descriptor, anchor, owner, sealedRegistry)
  var shares =
    word(vault, "0x70a08231", address).min(limits?.redeem ?: word(vault, "0xd905777e", address))
  val limit = limits?.withdraw ?: word(vault, "0xce96cb77", address)
  suspend fun preview(n: java.math.BigInteger) =
    word(vault, "0x4cdad506", earnNumberWord(n.toString()))
  var assets = preview(shares)
  if (assets > limit) {
    shares = shares.min(word(vault, "0xc6e6f592", earnNumberWord(limit.toString())))
    assets = preview(shares)
  }
  check(assets <= limit)
  val requested = amountAtoms?.let { depositAtoms(it, true) }
  val selected =
    when {
      fixedMaxShares != null -> depositAtoms(fixedMaxShares, true)
      requested == null || requested == assets -> shares
      else -> word(vault, "0x0a28a477", earnNumberWord(requested.toString()))
    }
  check(selected <= shares)
  val payout = if (selected == shares) assets else preview(selected)
  if (requested != null) {
    val tolerance = (requested + 999.toBigInteger()) / 1000.toBigInteger()
    check(
      selected.signum() > 0 &&
        requested <= assets &&
        payout >= requested &&
        payout <= requested + tolerance
    )
  }
  return GuardedVaultShares(
    assets.toString(),
    shares.toString(),
    selected.toString(),
    payout.toString(),
  )
}

/** ERC-4626 policies reuse native sizing and can specialize the provider, gas and return terms. */
internal abstract class Erc4626WithdrawalPolicy(private val rpc: TransferRpc) :
  GuardedWithdrawalPolicy {
  final override suspend fun capacity(
    descriptor: JSONObject,
    recipient: String,
  ): Pair<String, String> {
    val state = readGuardedVaultShares(rpc, descriptor, recipient, policy = this)
    return state.capacityAssets to state.capacityShares
  }

  final override suspend fun scopedCapacity(
    descriptor: JSONObject,
    recipient: String,
    sealedRegistry: String?,
  ): Pair<String, String> {
    val state =
      readGuardedVaultShares(
        rpc,
        descriptor,
        recipient,
        policy = this,
        sealedRegistry = sealedRegistry,
      )
    return state.capacityAssets to state.capacityShares
  }

  final override suspend fun quote(capacity: JSONObject, amountAtoms: String): GuardedPortionQuote {
    val state =
      readGuardedVaultShares(
        rpc,
        capacity.getJSONObject("descriptor"),
        capacity.getString("recipient"),
        amountAtoms,
        if (amountAtoms == capacity.getString("assetsAtoms"))
          capacity.getString("capacitySharesAtoms")
        else null,
        policy = this,
        sealedRegistry = capacity.optString("previewRegistry").takeIf { it.isNotEmpty() },
      )
    return quoteReturnAndGas(capacity, amountAtoms, state.selectedShares).also {
      check(
        it.shares == state.selectedShares &&
          depositAtoms(it.minimumAssets, true) <= depositAtoms(state.previewAssets, true)
      )
    }
  }

  protected abstract suspend fun quoteReturnAndGas(
    capacity: JSONObject,
    amountAtoms: String,
    shares: String,
  ): GuardedPortionQuote
}

internal data class GuardedMinimumRead(
  val expected: JSONObject,
  val settlementEnvelope: String,
  val signedRead: JSONObject,
  val archivedMinimumEnvelope: String? = null,
)

/** Always authenticate an archived observation again with the server-held AEAD key. */
internal suspend fun readVaultMinimumEvidence(
  read: GuardedMinimumRead,
  post: suspend (String) -> String = { body ->
    NativeRpcTransport(EARN_NATIVE_BACKEND.removeSuffix("/native") + "/v3/settlement").post(body)
  },
): String {
  val expected = read.expected
  val request =
    JSONObject()
      .put("earnContractVersion", 3)
      .put("vault", expected.getJSONObject("vault"))
      .put("owner", expected.getString("sourceOwner"))
      .put("operationId", expected.getString("operationId"))
      .put("revision", expected.getInt("revision"))
      .put("transactionHash", earnHash(expected.getString("transactionHash")))
      .put("baselineEnvelope", expected.getString("baselineEnvelope"))
      .put("settlementEnvelope", read.settlementEnvelope)
      .put("signedData", read.signedRead)
  if (expected.has("returnUserOperationHash"))
    request.put("userOperationHash", expected.get("returnUserOperationHash"))
  read.archivedMinimumEnvelope?.let { request.put("vaultMinimumReturnEnvelope", it) }
  val result = JSONObject(post(request.toString()))
  check(
    result.getInt("earnContractVersion") == 3 &&
      nativeJsonEqual(result.get("vault"), expected.get("vault")) &&
      result.getString("operationId") == expected.getString("operationId") &&
      result.getInt("revision") == expected.getInt("revision")
  )
  return result.getJSONObject("evidence").toString()
}
