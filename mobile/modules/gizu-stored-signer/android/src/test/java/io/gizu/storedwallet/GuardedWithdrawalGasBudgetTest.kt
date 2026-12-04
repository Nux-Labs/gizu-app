package io.gizu.storedwallet

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import uniffi.gizu_stored_signer_core.earnContractCodeHash

class GuardedWithdrawalGasBudgetTest {
  private val owner = "0x" + "1".repeat(40)
  private val token = "0x" + "2".repeat(40)
  private val vault = "0x" + "3".repeat(40)
  private val router = "0x" + "4".repeat(40)
  private val hash = "0x" + "a".repeat(64)
  private val parent = "0x" + "b".repeat(64)
  private val codeHash = earnContractCodeHash("0x6000")

  @Test
  fun withdrawalReviewIncludesFivePercentAndKeepsBalanceAndRedeemBudgetsHardOnNativeChains() =
    runBlocking {
      for (chain in listOf(1, 143, 4663, 42161, 43114)) {
        var baseFee = 100L
        var balance = 88200000L
        val rpc =
          object : TransferRpc {
            override suspend fun call(method: String, params: JSONArray): Any =
              when (method) {
                "eth_chainId" -> "0x" + chain.toString(16)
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
        var previews = 0
        val asset = guardedPayoutAsset(chain)
        val route =
          when (chain) {
            1 -> "returnUsdc"
            4663 -> "returnRobinhood"
            else -> asset.getString("feeRoute").replaceFirst("payout", "return")
          }
        val preview =
          GuardedRoutePreview({ path, text ->
            assertEquals("return-preview", path)
            previews++
            val now = System.currentTimeMillis()
            JSONObject(text)
              .put("kind", "preview")
              .put("readOnly", true)
              .put("executionAvailable", false)
              .put("profileChainId", chain)
              .put("amountAtoms", "5")
              .put("inputAssetId", asset.getString("assetId"))
              .put("outputAssetId", EARN_PRIVATE_ASSET)
              .put("inputDecimals", 6)
              .put("outputDecimals", 6)
              .put("minimumOutputAtoms", "4")
              .put("estimatedOutputAtoms", "5")
              .put("quotedAtMs", now)
              .put("expiresAtMs", now + 45000)
              .put("referenceHash", hash)
              .put(
                "feePolicy",
                JSONObject()
                  .put("version", "test")
                  .put("route", route)
                  .put("totalBps", 0)
                  .put("integratorFeeBps", 0)
                  .put("applicationFeeAtoms", "0")
                  .put("referral", JSONObject.NULL)
                  .put("appFees", JSONArray()),
              )
              .toString()
          })
        val policy =
          object : GuardedErc4626EoaPolicy(rpc, preview) {
            override val key = EarnVaultRouteKey("test", chain, "erc4626")
            override val routerAddress = router
            override val supportedAssets = setOf(token)
            override val vaultRuntimeHashes = setOf(codeHash)
            override val requiredActions = setOf("redeem")
            override val codeHashes = mapOf(token to codeHash, router to codeHash)
            override val zeroReset = true
            override val approvalGasCeiling = 60000L
            override val vaultGasCeiling = 200000L
            override val maximumProviderFeeBps = 10

            override suspend fun runtimeHash(chainId: Int, address: String) = codeHash

            override suspend fun checkLifecycleReadiness(descriptor: JSONObject) {}

            suspend fun review(capacity: JSONObject) = quoteReturnAndGas(capacity, "5", "5")
          }
        val descriptor =
          JSONObject()
            .put("executionPolicyId", "test")
            .put("chainId", chain)
            .put("family", "erc4626")
            .put("address", vault)
            .put("asset", JSONObject().put("address", token))
        val capacity =
          JSONObject()
            .put("descriptor", descriptor)
            .put("recipient", owner)
            .put("vault", JSONObject().put("vaultId", "test"))
            .put("walletGeneration", "wallet")
            .put("intentId", "intent")
            .put("journeyId", "journey")
            .put("cycleIndex", 0)
            .put("investmentSlot", 0)
            .put("privateRecipient", "0x" + "5".repeat(40))
        val quote = policy.review(capacity)
        assertEquals("88200000", quote.gasFee)
        balance--
        assertThrows(IllegalStateException::class.java) { runBlocking { policy.review(capacity) } }
        assertEquals(1, previews)
        balance++
        baseFee = 105
        val gas =
          policy.quoteRedeemGas(
            JSONObject(capacity.toString())
              .put("selectedSharesAtoms", "5")
              .put("minimumAssetsAtoms", "5")
              .put("maximumGasFeeAtoms", "67200000")
          )
        assertEquals("67200000", gas.maximumGasCostWei)
        // The redemption sub-budget leaves 100,000 return gas units at the fresh rate of 210.
        // This checks allocation arithmetic; the return planner has separate coverage.
        assertEquals(
          quote.gasFee.toBigInteger(),
          gas.maximumGasCostWei.toBigInteger() + 21000000.toBigInteger(),
        )
        baseFee = 106
        assertThrows(IllegalStateException::class.java) {
          runBlocking {
            policy.quoteRedeemGas(
              JSONObject(capacity.toString())
                .put("selectedSharesAtoms", "5")
                .put("minimumAssetsAtoms", "5")
                .put("maximumGasFeeAtoms", "67200000")
            )
          }
        }
      }
    }
}
