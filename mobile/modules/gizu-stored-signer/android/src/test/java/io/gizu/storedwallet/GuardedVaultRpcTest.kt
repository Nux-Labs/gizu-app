package io.gizu.storedwallet

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import uniffi.gizu_stored_signer_core.earnContractCodeHash

class GuardedVaultRpcTest {
  private val owner = "0x" + "1".repeat(40)
  private val token = "0x" + "2".repeat(40)
  private val vault = "0x" + "3".repeat(40)
  private val router = "0x" + "4".repeat(40)
  private val hash = "0x" + "a".repeat(64)
  private val parent = "0x" + "b".repeat(64)
  private val codeHash = earnContractCodeHash("0x6000")

  @Test
  fun sixChainSigningViewsPinEveryReadAndRejectNonceOrCodeDrift() = runBlocking {
    for (chain in listOf(1, 143, 4663, 8453, 42161, 43114)) {
      var pending = "0x1"
      var vaultCode = "0x6000"
      val policy =
        object : EarnVaultRuntimePolicy {
          override val key = EarnVaultRouteKey("test", chain, "erc4626")
          override val routerAddress = router
          override val supportedAssets = setOf(token)
          override val vaultRuntimeHashes = setOf(codeHash)
          override val requiredActions = setOf("redeem")
          override val codeHashes = mapOf(token to codeHash, router to codeHash)

          override suspend fun runtimeHash(chainId: Int, address: String) = codeHash

          override suspend fun checkLifecycleReadiness(descriptor: JSONObject) {}
        }
      val rpc =
        object : TransferRpc {
          override suspend fun call(method: String, params: JSONArray): Any =
            when (method) {
              "eth_chainId" -> "0x" + chain.toString(16)
              "eth_getBlockByNumber" ->
                JSONObject()
                  .put("number", "0x5")
                  .put("hash", hash)
                  .put("timestamp", "0x64")
                  .put("parentHash", parent)
                  .put("baseFeePerGas", "0x3")
              else -> {
                if (params.optString(1) == "pending") {
                  check(method == "eth_getTransactionCount")
                  pending
                } else {
                  check(
                    params.getJSONObject(1).let {
                      it.getString("blockHash") == hash && it.getBoolean("requireCanonical")
                    }
                  )
                  when (method) {
                    "eth_getTransactionCount" -> "0x1"
                    "eth_getBalance" -> "0x10000"
                    "eth_getCode" ->
                      when (params.getString(0)) {
                        owner -> "0x"
                        vault -> vaultCode
                        else -> "0x6000"
                      }
                    "eth_call" -> {
                      val selector = params.getJSONObject(0).getString("data").take(10)
                      "0x" +
                        when (selector) {
                          "0x38d52e0f" -> earnAddressWord(token)
                          "0x313ce567" -> earnNumberWord("6")
                          "0x4cdad506" -> earnNumberWord("17")
                          "0xd905777e" -> earnNumberWord("19")
                          else -> earnNumberWord("3")
                        }
                    }
                    else -> error(method)
                  }
                }
              }
            }
        }
      val descriptor =
        JSONObject()
          .put("executionPolicyId", "test")
          .put("chainId", chain)
          .put("family", "erc4626")
          .put("address", vault)
          .put("asset", JSONObject().put("address", token))
      val reader = GuardedVaultRpc(rpc, policy) { 100000L }
      val s = reader.load(descriptor, owner, "redeem", "4")
      assertEquals("17", s.previewAtoms)
      assertEquals("19", s.redeemCapacityShares)
      assertEquals(token, s.vaultAsset)
      assertEquals(chain.toULong(), reader.reference(s, s).chainId)
      pending = "0x2"
      assertThrows(IllegalStateException::class.java) {
        runBlocking { reader.load(descriptor, owner, "redeem", "4") }
      }
      pending = "0x1"
      vaultCode = "0x6001"
      assertThrows(IllegalStateException::class.java) {
        runBlocking { reader.load(descriptor, owner, "redeem", "4") }
      }
    }
  }

  @Test
  fun oversizeAllowanceQuotesExactReplacementBeforeVaultExecution() = runBlocking {
    for (chain in listOf(1, 143, 4663, 42161, 43114)) for (zeroReset in
      listOf(false, true)) for (action in listOf("deposit", "redeem")) {
      val descriptor =
        JSONObject()
          .put("executionPolicyId", "test")
          .put("chainId", chain)
          .put("family", "erc4626")
          .put("address", vault)
          .put("asset", JSONObject().put("address", token))
      val policy =
        object : EarnVaultRuntimePolicy {
          override val key = EarnVaultRouteKey.from(descriptor)
          override val routerAddress = router
          override val supportedAssets = setOf(token)
          override val vaultRuntimeHashes = setOf(codeHash)
          override val requiredActions = setOf(action)
          override val codeHashes = mapOf(token to codeHash, router to codeHash)

          override suspend fun runtimeHash(chainId: Int, address: String) = codeHash

          override suspend fun checkLifecycleReadiness(descriptor: JSONObject) {}
        }
      var firstCall: JSONObject? = null
      val block =
        JSONObject()
          .put("number", "0x5")
          .put("hash", hash)
          .put("parentHash", parent)
          .put("baseFeePerGas", "0x3")
          .put("timestamp", "0x" + (System.currentTimeMillis() / 1000).toString(16))
      val rpc =
        object : TransferRpc {
          override suspend fun call(method: String, params: JSONArray): Any =
            when (method) {
              "eth_chainId" -> "0x" + chain.toString(16)
              "eth_getBlockByNumber" -> block
              "eth_getTransactionCount" -> "0x1"
              "eth_getBalance" -> "0x10000000"
              "eth_getCode" -> if (params.getString(0) == owner) "0x" else "0x6000"
              "eth_maxPriorityFeePerGas" -> "0x1"
              "eth_estimateGas" -> {
                firstCall = params.getJSONObject(0)
                assertEquals(hash, params.getJSONObject(1).getString("blockHash"))
                "0x7530"
              }
              "eth_call" ->
                "0x" +
                  when (params.getJSONObject(0).getString("data").take(10)) {
                    "0x38d52e0f" -> earnAddressWord(token)
                    "0x313ce567" -> earnNumberWord("6")
                    else -> earnNumberWord("100")
                  }
              else -> error(method)
            }
        }
      val gas =
        GuardedVaultGasPlanner(policy, rpc, zeroReset, 60000, 200000)
          .quote(descriptor, owner, action, "5", "1", "3000000", "10")
      assertEquals(
        if (zeroReset) listOf(60000L, 60000L, 200000L) else listOf(60000L, 200000L),
        gas.limits,
      )
      assertEquals((gas.limits.sum() * 7).toString(), gas.maximumGasCostWei)
      assertEquals(if (action == "deposit") token else vault, firstCall!!.getString("to"))
      assertEquals(
        "0x095ea7b3" + earnAddressWord(router) + earnNumberWord(if (zeroReset) "0" else "5"),
        firstCall!!.getString("data"),
      )
    }
  }

  @Test
  fun reviewedGasBudgetAbsorbsFivePercentRiseAndKeepsApprovedCapAndReserveHard() = runBlocking {
    val descriptor =
      JSONObject()
        .put("executionPolicyId", "test")
        .put("chainId", 1)
        .put("family", "erc4626")
        .put("address", vault)
        .put("asset", JSONObject().put("address", token))
    val policy =
      object : EarnVaultRuntimePolicy {
        override val key = EarnVaultRouteKey.from(descriptor)
        override val routerAddress = router
        override val supportedAssets = setOf(token)
        override val vaultRuntimeHashes = setOf(codeHash)
        override val requiredActions = setOf("deposit")
        override val codeHashes = mapOf(token to codeHash, router to codeHash)

        override suspend fun runtimeHash(chainId: Int, address: String) = codeHash

        override suspend fun checkLifecycleReadiness(descriptor: JSONObject) {}
      }
    // 320,000 qualified gas units at rate 200; reviewed rate 210, reserve 84,000,000.
    val (maximum, reserve) =
      guardedEoaDepositGasBudget(200.toBigInteger(), 60000, 200000, 10.toBigInteger())
    var baseFee = 100L
    var balance = 151200000L
    val rpc =
      object : TransferRpc {
        override suspend fun call(method: String, params: JSONArray): Any =
          when (method) {
            "eth_chainId" -> "0x1"
            "eth_getBlockByNumber" ->
              JSONObject()
                .put("number", "0x5")
                .put("hash", hash)
                .put("parentHash", parent)
                .put("baseFeePerGas", "0x" + baseFee.toString(16))
                .put("timestamp", "0x" + (System.currentTimeMillis() / 1000).toString(16))
            "eth_getTransactionCount" -> "0x1"
            "eth_getBalance" -> "0x" + balance.toString(16)
            "eth_getCode" -> if (params.getString(0) == owner) "0x" else "0x6000"
            "eth_maxPriorityFeePerGas" -> "0x0"
            "eth_estimateGas" -> "0x7530"
            "eth_call" ->
              "0x" +
                when (params.getJSONObject(0).getString("data").take(10)) {
                  "0x38d52e0f" -> earnAddressWord(token)
                  "0x313ce567" -> earnNumberWord("6")
                  else -> earnNumberWord("100")
                }
            else -> error(method)
          }
      }
    suspend fun quote() =
      GuardedVaultGasPlanner(policy, rpc, true, 60000, 200000)
        .quote(descriptor, owner, "deposit", "5", "1", maximum.toString(), reserve.toString())
    assertEquals("64000000", quote().maximumGasCostWei)
    baseFee = 105
    val moved = quote()
    assertEquals("67200000", moved.maximumGasCostWei)
    assertEquals(listOf(60000L, 60000L, 200000L), moved.limits)
    baseFee = 106
    assertThrows(IllegalStateException::class.java) { runBlocking { quote() } }
    baseFee = 105
    balance--
    assertThrows(IllegalStateException::class.java) { runBlocking { quote() } }
    Unit
  }

  @Test
  fun reviewedGasBudgetRoundsRateUpAndFundsItsUnchangedWithdrawalReserve() {
    val (fee, reserve) =
      guardedEoaDepositGasBudget(201.toBigInteger(), 60000, 200000, 10.toBigInteger())
    assertEquals("67840000", fee.toString())
    assertEquals("84420000", reserve.toString())
    assertEquals("152260000", (fee + reserve).toString())
  }

  @Test
  fun signedRuntimeAcceptsDistinctVaultsAndRejectsChangedProxyImplementation(): Unit = runBlocking {
    val impl = "0x" + "5".repeat(40)
    val descriptor =
      JSONObject()
        .put("family", "erc4626")
        .put("address", vault)
        .put(
          "runtime",
          JSONObject()
            .put("codeHash", codeHash)
            .put(
              "implementation",
              JSONObject()
                .put("kind", "eip1967")
                .put("address", impl)
                .put("codeHash", earnContractCodeHash("0x6001")),
            ),
        )
    val anchor = earnPinnedBlock(hash)
    var resolved = impl
    var implementationCode = "0x6001"
    val rpc =
      object : TransferRpc {
        override suspend fun call(method: String, params: JSONArray): Any {
          check(nativeJsonEqual(params.get(params.length() - 1), anchor))
          return when (method) {
            "eth_getCode" -> if (params.getString(0) == impl) implementationCode else "0x6000"
            "eth_getStorageAt" -> {
              check(
                params.getString(1) ==
                  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc"
              )
              "0x" + earnAddressWord(resolved)
            }
            else -> error(method)
          }
        }
      }
    assertEquals(codeHash, verifySignedVaultRuntime(rpc, descriptor, anchor))
    assertEquals(
      codeHash,
      verifySignedVaultRuntime(rpc, descriptor.put("address", "0x" + "6".repeat(40)), anchor),
    )
    resolved = owner
    assertThrows(IllegalStateException::class.java) {
      runBlocking { verifySignedVaultRuntime(rpc, descriptor, anchor) }
    }
    resolved = impl
    implementationCode = "0x6002"
    assertThrows(IllegalStateException::class.java) {
      runBlocking { verifySignedVaultRuntime(rpc, descriptor, anchor) }
    }
  }
}
