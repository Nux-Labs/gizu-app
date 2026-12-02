package io.gizu.storedwallet

import java.math.BigInteger
import org.json.JSONArray
import org.json.JSONObject
import uniffi.gizu_stored_signer_core.earnContractCodeHash

internal data class GuardedLimits(
  val deposit: BigInteger,
  val withdraw: BigInteger,
  val redeem: BigInteger,
)

internal suspend fun morphoV2LiquidLimits(
  vault: String,
  token: String,
  owner: String,
  router: String,
  word: suspend (String, String) -> BigInteger,
): GuardedLimits {
  suspend fun read(signature: String, argument: String = "") =
    word(vault, earnEventTopic(signature).take(10) + argument)
  val zero = BigInteger.ZERO
  check(read("liquidityAdapter()") == zero) {
    "Adapter liquidity needs an independently simulated capacity"
  }
  suspend fun allows(gate: String, address: String): Boolean {
    val result = read(gate, earnAddressWord(address))
    check(result == zero || result == BigInteger.ONE)
    return result == BigInteger.ONE
  }
  val deposit =
    if (allows("canSendAssets(address)", router) && allows("canReceiveShares(address)", owner))
      BigInteger.ONE.shiftLeft(256) - BigInteger.ONE
    else zero
  if (!allows("canSendShares(address)", owner) || !allows("canReceiveAssets(address)", owner))
    return GuardedLimits(deposit, zero, zero)
  val owned = read("balanceOf(address)", earnAddressWord(owner))
  val value = read("previewRedeem(uint256)", earnNumberWord(owned.toString()))
  val withdraw = value.min(word(token, "0x70a08231" + earnAddressWord(vault)))
  val redeem =
    if (value == withdraw) owned
    else owned.min(read("convertToShares(uint256)", earnNumberWord(withdraw.toString())))
  return GuardedLimits(deposit, withdraw, redeem)
}

internal suspend fun verifyGuardedFactory(
  rpc: TransferRpc,
  policy: EarnVaultRuntimePolicy,
  descriptor: JSONObject,
  anchor: JSONObject,
) {
  val family = descriptor.getString("family")
  val factory =
    policy.morphoFactory
      ?: run {
        check(family == "erc4626")
        return
      }
  val selector =
    when (family) {
      "morpho-v1" -> earnEventTopic("isMetaMorpho(address)").take(10)
      "morpho-v2" -> earnEventTopic("isVaultV2(address)").take(10)
      else -> checkNotNull(policy.factoryContainsSelector)
    }
  check(
    policy.factoryContainsSelector == null || selector.equals(policy.factoryContainsSelector, true)
  )
  val code = rpc.call("eth_getCode", JSONArray().put(factory).put(anchor)) as String
  check(code != "0x" && policy.codeHashes[factory] == earnContractCodeHash(code))
  val query =
    JSONObject()
      .put("to", factory)
      .put("data", selector + earnAddressWord(descriptor.getString("address")))
  check(
    earnAbiWord(rpc.call("eth_call", JSONArray().put(query).put(anchor)) as String) ==
      BigInteger.ONE
  )
}

internal suspend fun verifiedMorphoLimits(
  rpc: TransferRpc,
  policy: EarnVaultRuntimePolicy,
  descriptor: JSONObject,
  anchor: JSONObject,
  owner: String,
  sealedRegistry: String? = null,
): GuardedLimits? {
  val family = descriptor.getString("family")
  verifyGuardedFactory(rpc, policy, descriptor, anchor)
  if (family == "erc4626") return null
  check(
    family in setOf("morpho-v1", "morpho-v2") && policy.key == EarnVaultRouteKey.from(descriptor)
  )
  val vault = descriptor.getString("address")
  suspend fun read(method: String, arg: Any) =
    rpc.call(method, JSONArray().put(arg).put(anchor)) as String
  suspend fun word(to: String, data: String) =
    earnAbiWord(read("eth_call", JSONObject().put("to", to).put("data", data)))
  if (family == "morpho-v1") return null
  if (word(vault, earnEventTopic("liquidityAdapter()").take(10)) != BigInteger.ZERO) {
    val tag = anchor.getString("blockHash")
    val block = rpc.call("eth_getBlockByHash", JSONArray().put(tag).put(false)) as JSONObject
    check(earnHash(block.getString("hash")) == tag)
    val registry =
      sealedRegistry
        ?: EarnDepositGateway().vaultCapabilities().getJSONObject("registry").toString()
    val ref =
      JSONObject()
        .put("vaultId", descriptor.getString("vaultId"))
        .put("descriptorHash", descriptor.getString("descriptorHash"))
        .put("registryRevision", JSONObject(registry).getJSONObject("body").getString("revision"))
    val resolved =
      JSONObject(uniffi.gizu_stored_signer_core.resolveSealedEarnVault(registry, ref.toString()))
    check(nativeJsonEqual(resolved.get("descriptor"), descriptor))
    val request =
      JSONObject()
        .put("earnContractVersion", 3)
        .put("vault", ref)
        .put("sealedRegistryJson", registry)
        .put("owners", JSONArray().put(owner))
        .put(
          "block",
          JSONObject()
            .put("number", quantity(block.getString("number")).toString())
            .put("hash", tag),
        )
    val reply =
      JSONObject(
        NativeRpcTransport(EARN_NATIVE_BACKEND.removeSuffix("/native") + "/v3/withdrawal-balances")
          .post(request.toString())
      )
    check(
      reply.getInt("earnContractVersion") == 3 &&
        nativeJsonEqual(ref, reply.get("vault")) &&
        reply.getString("router").equals(policy.routerAddress, true)
    )
    val rows = reply.getJSONArray("positions")
    check(rows.length() == 1)
    val hint = rows.getJSONObject(0)
    for (k in listOf("vaultId", "descriptorHash", "chainId", "shareDecimals")) check(
      nativeJsonEqual(hint.get(k), descriptor.get(k))
    )
    check(
      hint.getString("owner").equals(owner, true) &&
        hint.getString("blockHash") == tag &&
        hint.getString("blockNumber") == quantity(block.getString("number")).toString()
    )
    val owned = word(vault, "0x70a08231" + earnAddressWord(owner))
    val redeem = depositAtoms(hint.getString("redeemableShares"))
    val withdraw = depositAtoms(hint.getString("withdrawableAssets"))
    check(redeem <= owned)
    suspend fun exit(signature: String, amount: BigInteger): BigInteger {
      val data =
        earnEventTopic(signature).take(10) +
          earnNumberWord(amount.toString()) +
          earnAddressWord(owner) +
          earnAddressWord(owner)
      return earnAbiWord(
        read("eth_call", JSONObject().put("from", owner).put("to", vault).put("data", data))
      )
    }
    suspend fun allows(gate: String, address: String) =
      word(vault, earnEventTopic(gate).take(10) + earnAddressWord(address)) == BigInteger.ONE
    if (redeem.signum() > 0 || withdraw.signum() > 0)
      check(allows("canSendShares(address)", owner) && allows("canReceiveAssets(address)", owner))
    if (redeem.signum() > 0)
      check(
        exit("redeem(uint256,address,address)", redeem) ==
          word(vault, "0x4cdad506" + earnNumberWord(redeem.toString()))
      )
    if (withdraw.signum() > 0) {
      val cost = exit("withdraw(uint256,address,address)", withdraw)
      check(
        cost <= owned && cost == word(vault, "0x0a28a477" + earnNumberWord(withdraw.toString()))
      )
    }
    val deposit =
      if (
        allows("canSendAssets(address)", policy.routerAddress) &&
          allows("canReceiveShares(address)", owner)
      )
        depositAtoms(hint.getString("depositCapacityAssets"))
      else BigInteger.ZERO
    val canonical =
      rpc.call("eth_getBlockByNumber", JSONArray().put(block.getString("number")).put(false))
        as JSONObject
    check(earnHash(canonical.getString("hash")) == tag)
    return GuardedLimits(deposit, withdraw, redeem)
  }
  return morphoV2LiquidLimits(
    vault,
    descriptor.getJSONObject("asset").getString("address"),
    owner,
    policy.routerAddress,
    ::word,
  )
}

/** Simulate exactly the locally reconstructed approval sequence and bounded Alliance call. */
internal suspend fun simulateGuardedMorphoCalls(
  rpc: TransferRpc,
  descriptor: JSONObject,
  owner: String,
  router: String,
  calls: List<JSONObject>,
  blockNumber: ULong,
  blockHash: String,
  terms: JSONObject,
) {
  if (
    descriptor.getString("family") != "morpho-v2" || terms.getString("action") == "private-return"
  )
    return
  check(calls.size in 1..3 && calls.last().getString("to").equals(router, true))
  val simulated = JSONArray()
  for (call in calls) {
    check(call.getString("valueWei") == "0")
    simulated.put(
      JSONObject()
        .put("from", owner)
        .put("to", call.getString("to"))
        .put("data", call.getString("data"))
        .put("value", "0x0")
    )
  }
  val tag = "0x" + blockNumber.toString(16)
  val result =
    rpc.call(
      "eth_simulateV1",
      JSONArray()
        .put(
          JSONObject()
            .put("validation", false)
            .put("blockStateCalls", JSONArray().put(JSONObject().put("calls", simulated)))
        )
        .put(tag),
    ) as JSONArray
  check(result.length() == 1)
  val block = result.getJSONObject(0)
  check(earnHash(block.getString("parentHash")) == earnHash(blockHash))
  val outcomes = block.getJSONArray("calls")
  check(outcomes.length() == calls.size)
  for (i in calls.indices) {
    val outcome = outcomes.getJSONObject(i)
    check(quantity(outcome.getString("status")) == BigInteger.ONE && !outcome.has("error"))
    val data = outcome.getString("returnData")
    if (i < calls.lastIndex) check(data == "0x" || earnAbiWord(data) == BigInteger.ONE)
    else {
      val value = earnAbiWord(data)
      when (terms.getString("action")) {
        "deposit" -> check(value >= depositAtoms(terms.getString("minimumSharesAtoms"), true))
        "redeem" -> check(value >= depositAtoms(terms.getString("minimumAssetsAtoms"), true))
        "withdraw" ->
          check(
            value.signum() > 0 && value <= depositAtoms(terms.getString("maximumSharesAtoms"), true)
          )
        else -> error("Unsupported Morpho simulation")
      }
    }
  }
  val canonical = rpc.call("eth_getBlockByNumber", JSONArray().put(tag).put(false)) as JSONObject
  check(earnHash(canonical.getString("hash")) == earnHash(blockHash))
}
