package io.gizu.storedwallet

import org.json.JSONArray
import org.json.JSONObject
import uniffi.gizu_stored_signer_core.EarnGuardedVaultState
import uniffi.gizu_stored_signer_core.NativeGasReference
import uniffi.gizu_stored_signer_core.earnContractCodeHash

/**
 * Reads the complete signing view at one canonical block. Pending nonce drift requires
 * reconciliation.
 */
internal class GuardedVaultRpc(
  private val rpc: TransferRpc,
  private val policy: EarnVaultRuntimePolicy,
  private val sealedRegistry: String? = null,
  private val now: () -> Long = System::currentTimeMillis,
) {
  suspend fun load(
    descriptor: JSONObject,
    owner: String,
    action: String,
    amount: String,
  ): EarnGuardedVaultState {
    val chain = policy.key.chainId
    check(
      policy.key == EarnVaultRouteKey.from(descriptor) &&
        quantity(rpc.text("eth_chainId")) == chain.toBigInteger()
    )
    val block = rpc.call("eth_getBlockByNumber", JSONArray().put("latest").put(false)) as JSONObject
    val observed = now()
    requireFreshEarnBlock(block, observed / 1000)
    val hash = earnHash(block.getString("hash"))
    val pinned = earnPinnedBlock(hash)
    suspend fun read(method: String, first: Any) =
      rpc.call(method, JSONArray().put(first).put(pinned)) as String
    suspend fun word(to: String, data: String) =
      earnAbiWord(read("eth_call", JSONObject().put("to", to).put("data", data)))
    suspend fun code(address: String): String {
      val bytes = read("eth_getCode", address)
      check(bytes != "0x")
      return earnContractCodeHash(bytes)
    }
    val vault = descriptor.getString("address")
    val token = descriptor.getJSONObject("asset").getString("address")
    val router = policy.routerAddress
    val account = earnAddressWord(owner)
    val tokenHash = code(token)
    val nonce = quantity(read("eth_getTransactionCount", owner))
    check(nonce == quantity(rpc.text("eth_getTransactionCount", owner, "pending")))
    if (action == "private-return") {
      check(token in policy.supportedAssets && policy.codeHashes[token] == tokenHash)
      val state =
        EarnGuardedVaultState(
          chain.toULong(),
          owner,
          nonce.longValueExact().toULong(),
          observed.toULong(),
          quantity(block.getString("number")).longValueExact().toULong(),
          hash,
          earnHash(block.getString("parentHash")),
          quantity(read("eth_getBalance", owner)).toString(),
          quantity(block.getString("baseFeePerGas")).toString(),
          word(token, "0x70a08231$account").toString(),
          "0",
          "0",
          "0",
          "0",
          "0",
          "0",
          token,
          word(token, "0x313ce567").intValueExact().toUInt(),
          0u,
          read("eth_getCode", owner),
          tokenHash,
          "",
          "",
        )
      canonical(state.blockNumber, state.blockHash)
      return state
    }
    val routerHash = code(router)
    val signedRuntime = policy.key.family == "erc4626" && descriptor.has("runtime")
    val vaultHash =
      if (signedRuntime) verifySignedVaultRuntime(rpc, descriptor, pinned) else code(vault)
    check(
      token in policy.supportedAssets &&
        policy.codeHashes[token] == tokenHash &&
        policy.codeHashes[router] == routerHash &&
        (signedRuntime || vaultHash in policy.vaultRuntimeHashes)
    )
    val limits = verifiedMorphoLimits(rpc, policy, descriptor, pinned, owner, sealedRegistry)
    val preview =
      when (action) {
        "deposit" -> "0xef8b30f7"
        "withdraw" -> "0x0a28a477"
        "redeem" -> "0x4cdad506"
        else -> error("Unknown guarded action")
      }
    val underlying = word(vault, "0x38d52e0f")
    check(underlying.bitLength() <= 160)
    val state =
      EarnGuardedVaultState(
        chain.toULong(),
        owner,
        nonce.longValueExact().toULong(),
        observed.toULong(),
        quantity(block.getString("number")).longValueExact().toULong(),
        hash,
        earnHash(block.getString("parentHash")),
        quantity(read("eth_getBalance", owner)).toString(),
        quantity(block.getString("baseFeePerGas")).toString(),
        word(token, "0x70a08231$account").toString(),
        word(vault, "0x70a08231$account").toString(),
        word(
            if (action == "deposit") token else vault,
            "0xdd62ed3e$account${earnAddressWord(router)}",
          )
          .toString(),
        word(vault, preview + earnNumberWord(amount)).toString(),
        (limits?.deposit ?: word(vault, "0x402d267d$account")).toString(),
        (limits?.withdraw ?: word(vault, "0xce96cb77$account")).toString(),
        (limits?.redeem ?: word(vault, "0xd905777e$account")).toString(),
        "0x" + underlying.toString(16).padStart(40, '0'),
        word(token, "0x313ce567").intValueExact().toUInt(),
        word(vault, "0x313ce567").intValueExact().toUInt(),
        read("eth_getCode", owner),
        tokenHash,
        vaultHash,
        routerHash,
      )
    canonical(state.blockNumber, state.blockHash)
    return state
  }

  private suspend fun canonical(number: ULong, hash: String) {
    val b =
      rpc.call("eth_getBlockByNumber", JSONArray().put("0x" + number.toString(16)).put(false))
        as JSONObject
    check(
      quantity(b.getString("number")) == number.toString().toBigInteger() &&
        earnHash(b.getString("hash")) == earnHash(hash)
    )
  }

  suspend fun reference(
    first: EarnGuardedVaultState,
    current: EarnGuardedVaultState,
  ): NativeGasReference {
    check(first.chainId == current.chainId && current.blockNumber >= first.blockNumber)
    canonical(first.blockNumber, first.blockHash)
    canonical(current.blockNumber, current.blockHash)
    return NativeGasReference(
      current.chainId,
      first.blockNumber,
      first.blockHash,
      current.blockNumber,
      current.blockHash,
      now().toULong(),
    )
  }
}

private const val ERC1967_IMPLEMENTATION_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"

/**
 * descriptor has already been release-verified. The code and proxy storage slot must belong to the
 * same canonical block used to construct the financial view.
 */
internal suspend fun verifySignedVaultRuntime(
  rpc: TransferRpc,
  descriptor: JSONObject,
  anchor: JSONObject,
): String {
  check(descriptor.getString("family") == "erc4626" && anchor.getBoolean("requireCanonical"))
  earnHash(anchor.getString("blockHash"))
  val address = descriptor.getString("address")
  val runtime = descriptor.getJSONObject("runtime")
  check(
    runtime.keys().asSequence().toSet() in
      setOf(setOf("codeHash"), setOf("codeHash", "implementation"))
  )
  suspend fun hash(addr: String): String {
    val code = rpc.call("eth_getCode", JSONArray().put(addr).put(anchor)) as String
    check(code != "0x")
    return earnContractCodeHash(code)
  }
  val verified = hash(address)
  check(verified == earnHash(runtime.getString("codeHash")))
  if (runtime.has("implementation")) {
    val impl = runtime.getJSONObject("implementation")
    check(
      impl.keys().asSequence().toSet() == setOf("kind", "address", "codeHash") &&
        impl.getString("kind") == "eip1967"
    )
    val expected = impl.getString("address")
    check(expected != "0x" + "0".repeat(40) && !expected.equals(address, true))
    val encoded =
      rpc.call(
        "eth_getStorageAt",
        JSONArray().put(address).put(ERC1967_IMPLEMENTATION_SLOT).put(anchor),
      ) as String
    check(encoded.equals("0x" + earnAddressWord(expected), true))
    check(hash(expected) == earnHash(impl.getString("codeHash")))
  }
  return verified
}
