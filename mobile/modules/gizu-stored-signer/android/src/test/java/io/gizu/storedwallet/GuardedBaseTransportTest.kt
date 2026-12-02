package io.gizu.storedwallet

import java.io.File
import javax.crypto.KeyGenerator
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import uniffi.gizu_stored_signer_core.*

class GuardedBaseTransportTest {
  @Test
  fun encryptedBaseBatchUsesRealScopedSignerAndSendsOnlyDurableExactBytes(): Unit = runBlocking {
    val fixtures =
      generateSequence(File(checkNotNull(System.getProperty("user.dir")))) { it.parentFile }
        .map { File(it, "mobile/modules/gizu-stored-signer/ios/Tests/Fixtures") }
        .first { it.isDirectory }
    val registry = File(fixtures, "base-usdc-vault-registry.json").readText()
    val cycle = JSONObject(File(fixtures, "base-usdc-vault-cycle.json").readText())
    if (System.getenv("GIZU_TEST_FIXTURE_JNA") != "1") {
      assertThrows(SignerException.InvalidInput::class.java) {
        resolveSealedEarnVault(registry, cycle.get("vaultRef").toString())
      }
      return@runBlocking
    }
    val descriptor =
      JSONObject(resolveSealedEarnVault(registry, cycle.get("vaultRef").toString()))
        .getJSONObject("descriptor")
    val owner = deriveEarnDistributionAddresses(ByteArray(32), 8453u, 5u, 1u).single().lowercase()
    val token = descriptor.getJSONObject("asset").getString("address")
    val vault = descriptor.getString("address")
    val router = "0x" + "9".repeat(40)
    val hash = earnContractCodeHash("0x6000")
    val policy =
      object : EarnVaultRuntimePolicy {
        override val key = EarnVaultRouteKey.from(descriptor)
        override val routerAddress = router
        override val supportedAssets = setOf(token)
        override val vaultRuntimeHashes = setOf(hash)
        override val requiredActions = setOf("deposit")
        override val codeHashes = mapOf(token to hash, router to hash)

        override suspend fun runtimeHash(chainId: Int, address: String) = hash

        override suspend fun checkLifecycleReadiness(descriptor: JSONObject) {}
      }
    val block =
      JSONObject()
        .put("number", "0x64")
        .put("hash", "0x" + "a".repeat(64))
        .put("parentHash", "0x" + "b".repeat(64))
        .put("baseFeePerGas", "0x1")
        .put("timestamp", "0x" + (System.currentTimeMillis() / 1000).toString(16))
    val rpc =
      object : TransferRpc {
        override suspend fun call(method: String, params: JSONArray): Any =
          when (method) {
            "eth_chainId" -> "0x2105"
            "eth_getBlockByNumber",
            "eth_getBlockByHash" -> block
            "eth_getTransactionCount" -> "0x1"
            "eth_getBalance" -> "0x1"
            "eth_getCode" ->
              if (params.getString(0).equals(owner, true))
                "0xef0100" + EARN_IMPLEMENTATION.drop(2).lowercase()
              else "0x6000"
            "eth_call" ->
              "0x" +
                when (params.getJSONObject(0).getString("data").take(10)) {
                  "0x38d52e0f" -> earnAddressWord(token)
                  "0x313ce567" ->
                    earnNumberWord(
                      if (params.getJSONObject(0).getString("to").equals(vault, true))
                        descriptor.getInt("shareDecimals").toString()
                      else "6"
                    )
                  "0x35567e1a" -> earnNumberWord("4")
                  "0xdd62ed3e" -> earnNumberWord("0")
                  else -> earnNumberWord("2000000")
                }
            else -> error(method)
          }
      }
    val scope =
      JSONObject()
        .put("walletGeneration", "fixture-generation")
        .put("intentId", cycle.get("intentId"))
        .put("cycleIndex", 5)
        .put("investmentSlot", 0)
    val fees =
      JSONObject(scope.toString())
        .put("operationId", "base_case")
        .put("revision", 1)
        .put("maximumFeeAtoms", "5")
        .put("retainedGasTokenAtoms", "1")
    val terms =
      JSONObject()
        .put("operationId", "base_case")
        .put("revision", 1)
        .put("action", "deposit")
        .put("assetsAtoms", "100")
        .put("sharesAtoms", "0")
        .put("minimumSharesAtoms", "10")
        .put("maximumSharesAtoms", "0")
        .put("minimumAssetsAtoms", "0")
        .put("nonce", 4)
        .put("gasLimits", JSONArray(listOf(60000, 200000)))
        .put("maxFeePerGasWei", "1000000000")
        .put("priorityFeePerGasWei", "1000000")
        .put("maximumGasCostWei", "260000000000000")
        .put("withdrawalReserveWei", "0")
        .put("expiresAtMs", System.currentTimeMillis() + 45000)
    val pins =
      JSONObject().put("chainId", 8453).put("gasToken", token).also {
        for (k in listOf("token", "paymaster", "entryPoint", "implementation")) it.put(
          k + "CodeHash",
          hash,
        )
      }
    val coreRuntime =
      JSONObject()
        .put("chainId", 8453)
        .put("executionPolicyId", policy.policyId)
        .put("family", "erc4626")
        .put("router", router)
        .put("zeroReset", false)
        .put("routerCodeHash", hash)
        .put("tokenCodeHash", hash)
    val raw = CharArray(364) { '0' }
    fun field(offset: Int, value: String) {
      value.toCharArray().copyInto(raw, offset * 2)
    }
    field(0, "03")
    field(14, token.drop(2))
    field(49, "01")
    field(81, "01")
    field(98, "6".repeat(40))
    field(181, "1b")
    val data = "0x" + String(raw)
    fun approval(to: String, value: String) =
      "0x095ea7b3" + earnAddressWord(to) + earnNumberWord(value)
    val call =
      earnEventTopic("depositToVault(address,address,uint256,uint256)").take(10) +
        earnAddressWord(vault) +
        earnAddressWord(owner) +
        earnNumberWord("100") +
        earnNumberWord("10")
    val calls =
      listOf(
        token to approval(EARN_PAYMASTER, "5"),
        token to approval(router, "100"),
        router to call,
      )
    val bodies =
      calls.map { (address, action) ->
        val d = action.drop(2)
        earnAddressWord(address) +
          earnNumberWord("0") +
          earnNumberWord("96") +
          earnNumberWord((d.length / 2).toString()) +
          d.padEnd((d.length + 63) / 64 * 64, '0')
      }
    var offset = bodies.size * 32
    val offsets =
      bodies.joinToString("") { body ->
        earnNumberWord(offset.toString()).also { offset += body.length / 2 }
      }
    val stub =
      JSONObject()
        .put("sender", owner)
        .put("nonce", "0x4")
        .put(
          "callData",
          earnEventTopic("executeBatch((address,uint256,bytes)[])").take(10) +
            earnNumberWord("32") +
            earnNumberWord("3") +
            offsets +
            bodies.joinToString(""),
        )
        .put("callGasLimit", "0x186a0")
        .put("verificationGasLimit", "0xc350")
        .put("preVerificationGas", "0x7530")
        .put("paymasterPostOpGasLimit", "0x2710")
        .put("paymasterVerificationGasLimit", "0x4e20")
        .put("maxFeePerGas", "0x3b9aca00")
        .put("maxPriorityFeePerGas", "0xf4240")
        .put("paymaster", EARN_PAYMASTER)
        .put("paymasterData", data)
        .put("signature", "0x")
    val file = DepositMemoryFile()
    val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    fun journal() =
      EarnSponsoredJournal(file, { key }, "wallet", "fixture-generation", vaultScope = scope)
    val id = "native_base_child"
    journal()
      .create(
        JSONObject()
          .put("operationId", id)
          .put("chainId", 8453)
          .put("expectedFrom", owner)
          .put("transportKind", "entrypoint-v0.8")
          .put("feeTerms", fees)
          .put("guardTerms", terms)
          .put("kind", "guardedVaultUserOperationV3")
          .put("gasToken", token)
          .put("token", token)
          .put("maximumTokenFeeAtoms", "5"),
        stub,
      )
    var sends = 0
    val bundler =
      object : TransferRpc {
        override suspend fun call(method: String, params: JSONArray): Any =
          when (method) {
            "eth_supportedEntryPoints" -> JSONArray().put(EARN_ENTRY_POINT)
            "pm_getPaymasterData" ->
              JSONObject().also {
                for (k in
                  listOf(
                    "paymaster",
                    "paymasterData",
                    "paymasterPostOpGasLimit",
                    "paymasterVerificationGasLimit",
                  )) it.put(k, stub.get(k))
              }
            "eth_sendUserOperation" -> {
              val saved = journal().get(id)
              assertEquals("unknown", saved.getString("status"))
              assertTrue(
                nativeJsonEqual(
                  JSONObject(saved.getString("signedUserOperation")),
                  params.getJSONObject(0),
                )
              )
              assertTrue(params.getJSONObject(0).getString("signature").length > 128)
              sends++
              saved.getString("userOperationHash")
            }
            else -> error(method)
          }
      }
    fun guard() =
      EarnGuardedVaultOperationV3(
        registry,
        cycle.toString(),
        coreRuntime.toString(),
        terms.toString(),
        ByteArray(32),
      )
    val transport =
      GuardedBaseTransport(journal(), policy, pins, rpc, bundler) {
        assertTrue(journal().get(id).has("signedUserOperation"))
      }
    transport.execute(id, descriptor, terms, fees, ::guard, ByteArray(32)) {}
    assertEquals(1, sends)
    assertEquals("submitted", journal().get(id).getString("status"))
    transport.execute(id, descriptor, terms, fees, ::guard, ByteArray(32)) {}
    assertEquals(1, sends)
  }
}
