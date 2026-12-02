package io.gizu.storedwallet

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class GuardedGasPayoutTest {
  @Test
  fun exactApprovalGasIncludesReplacementOfOversizeResidualAllowance() {
    val old = 100.toBigInteger()
    val needed = 5.toBigInteger()
    assertEquals(listOf(needed), guardedApprovalAmounts(old, needed, false))
    assertEquals(listOf(0.toBigInteger(), needed), guardedApprovalAmounts(old, needed, true))
    assertTrue(guardedApprovalAmounts(needed, needed, true).isEmpty())
  }

  @Test
  fun freshBaseSlotCanReviewProjectedDeliveryBeforeAnyUnderlyingGasOrNativeBalanceExists() {
    val usdc = fundingNetwork(8453).token
    val usdt = "0x" + "7".repeat(40)
    val existingWalletBalance = 0.toBigInteger()
    assertEquals(
      "12",
      projectedBaseAssetCost(usdc, existingWalletBalance + 100.toBigInteger(), null, "5", "7")
        .toString(),
    )
    assertEquals(
      "0",
      projectedBaseAssetCost(
          usdt,
          existingWalletBalance + 100.toBigInteger(),
          existingWalletBalance + 12.toBigInteger(),
          "5",
          "7",
        )
        .toString(),
    )
    assertThrows(IllegalStateException::class.java) {
      projectedBaseAssetCost(usdt, 100.toBigInteger(), 11.toBigInteger(), "5", "7")
    }
    assertThrows(IllegalStateException::class.java) {
      projectedBaseAssetCost(usdc, 12.toBigInteger(), null, "5", "7")
    }
  }

  @Test
  fun emptyBaseSlotDefersActualSponsorEstimationUntilCanonicalPayout() = runBlocking {
    var balance = 0.toBigInteger()
    var estimates = 0
    val readiness =
      GuardedBaseDepositReadiness("5", "7") { slot, assets, minimumShares ->
        estimates++
        assertEquals(0, slot)
        assertEquals("88", assets)
        assertEquals("80", minimumShares)
        check(balance >= depositAtoms(assets) + 12.toBigInteger()) {
          "Actual deposit cannot simulate unfunded"
        }
      }
    // The slot has no current assets, gas token or native balance during preparation.
    assertEquals(
      12.toBigInteger(),
      readiness.review(fundingNetwork(8453).token, 100.toBigInteger(), null),
    )
    assertEquals(0, estimates)
    val bound =
      JSONObject()
        .put("assetCostAtoms", "12")
        .put("minimumAssetsAtoms", "88")
        .put("minimumSharesAtoms", "80")
        .put("maximumFeeAtoms", "5")
        .put("withdrawalReserveAtoms", "7")
    assertTrue(runCatching { readiness.funded(0, bound, null) }.isFailure)
    assertTrue(runCatching { readiness.funded(0, bound, "99") }.isFailure)
    assertEquals(0, estimates)
    // Even a claimed payout must pass the real funded planner estimate.
    assertTrue(runCatching { readiness.funded(0, bound, "100") }.isFailure)
    assertEquals(1, estimates)
    balance = 100.toBigInteger()
    readiness.funded(0, bound, "100")
    assertEquals(2, estimates)
    val badFee = JSONObject(bound.toString()).put("maximumFeeAtoms", "6")
    assertTrue(runCatching { readiness.funded(0, badFee, "100") }.isFailure)
    assertEquals(2, estimates)
  }

  @Test
  fun releaseFactorySupportsAllChainFamiliesWithoutPerVaultCode() {
    val token = "0x" + "1".repeat(40)
    val router = "0x" + "2".repeat(40)
    val hash = "0x" + "3".repeat(64)
    val rows = JSONArray()
    for (chain in listOf(1, 143, 4663, 8453, 42161, 43114)) for (family in
      listOf("erc4626", "morpho-v1", "morpho-v2")) {
      val config =
        JSONObject()
          .put("token", token)
          .put("tokenDecimals", 6)
          .put("router", router)
          .put("privatePayoutFeeBps", 20)
          .put("privateReturnFeeRoute", "returnChoice")
          .put("allowedVaultRuntimeHashes", JSONArray())
          .put(
            "privatePayoutAsset",
            JSONObject()
              .put("assetId", "asset")
              .put("symbol", "USDT")
              .put("feeRoute", "payoutChoice"),
          )
          .put(
            "guardedGas",
            JSONObject().put("approvalGas", 60000).put("vaultGas", 200000).put("zeroReset", true),
          )
          .put("contractHashes", JSONObject().put(token, hash).put(router, hash))
      if (family != "erc4626") config.put("factory", "0x" + "4".repeat(40))
      if (chain == 8453)
        config.put(
          "baseSponsor",
          JSONObject()
            .put("tokenHash", hash)
            .put("entryPointHash", hash)
            .put("implementationHash", hash)
            .put("paymasterHash", hash)
            .put("maximumFeeAtoms", "7"),
        )
      rows.put(
        JSONObject()
          .put("runtime", config)
          .put("executionPolicyId", "policy-$family-$chain")
          .put("chainId", chain)
          .put("family", family)
          .put("actions", JSONArray(listOf("deposit", "withdraw", "redeem")))
          .put("withdrawalReserveAtoms", "10")
      )
    }
    val policies = parseGuardedReleasePolicies(JSONObject().put("version", 1).put("policies", rows))
    assertEquals(18, policies.size)
    for ((key, p) in policies) {
      assertEquals(key.chainId == 8453, p is GuardedBasePolicy)
      assertEquals("USDT", p.payoutAsset.getString("symbol"))
      assertEquals(key.family == "erc4626", p.morphoFactory == null)
    }
    assertTrue(releaseEarnVaultPolicies.isEmpty())
  }

  @Test
  fun splitKeepsDistributionOffsetsAndHandlesGasOnlyCrossingAndUnderlyingOnlyCredits() {
    val distribution = JSONObject().put("version", 1).put("weightsBps", JSONArray(listOf(10000)))
    fun split(offset: String, credit: String) =
      guardedGasSlice(distribution, 0, "100", "20", offset, credit)
    assertEquals("10", split("0", "10").getString("gasAtoms"))
    assertEquals("0", split("0", "10").getString("underlyingAtoms"))
    assertEquals("10", split("10", "40").getString("gasAtoms"))
    assertEquals("30", split("10", "40").getString("underlyingAtoms"))
    assertEquals("0", split("50", "50").getString("gasAtoms"))
    assertEquals("50", split("50", "50").getString("underlyingAtoms"))
    assertEquals("95", baseReturnTransferAmount("100", fundingNetwork(8453).token, "5"))
    assertEquals("100", baseReturnTransferAmount("100", "0x" + "1".repeat(40), "5"))
  }

  @Test
  fun nativeSublegRequiresFinalLeafDeliveryToTheExactRecipient() = runBlocking {
    val owner = "0x" + "1".repeat(40)
    val from = "0x" + "2".repeat(40)
    val hash = "0x" + "3".repeat(64)
    val blockHash = "0x" + "4".repeat(64)
    val reference = "0x" + "5".repeat(64)
    var nested = false
    var canonical = blockHash
    val token = "0x" + "0".repeat(40)
    val asset =
      JSONObject()
        .put("kind", "native")
        .put("delivery", "direct-native")
        .put("chainId", 1)
        .put("address", token)
    val quote =
      JSONObject()
        .put("destinationChainId", 1)
        .put("destinationToken", token)
        .put("destinationRecipient", owner)
        .put("quoteCreatedAtMs", 1000)
        .put("referenceBlock", "9")
        .put("referenceHash", reference)
        .put("minimumDestinationAtoms", "5")
    val proof =
      JSONObject()
        .put("kind", "direct-native")
        .put("transactionHash", hash)
        .put("blockNumber", "10")
        .put("blockHash", blockHash)
        .put("receivedAtoms", "8")
    val rpc =
      object : TransferRpc {
        override suspend fun call(method: String, params: JSONArray): Any =
          when (method) {
            "eth_chainId" -> "0x1"
            "eth_getBlockByNumber" ->
              JSONObject()
                .put("number", "0xa")
                .put("timestamp", "0x2")
                .put("hash", if (params.getString(0) == "0x9") reference else canonical)
                .put("transactions", JSONArray().put(hash))
            "eth_getTransactionReceipt" ->
              JSONObject()
                .put("blockNumber", "0xa")
                .put("blockHash", blockHash)
                .put("transactionHash", hash)
                .put("status", "0x1")
                .put("to", owner)
                .put("from", from)
            "eth_getTransactionByHash" ->
              JSONObject()
                .put("blockNumber", "0xa")
                .put("blockHash", blockHash)
                .put("hash", hash)
                .put("value", "0x8")
                .put("to", owner)
                .put("from", from)
                .put("input", "0x")
            "debug_traceTransaction" ->
              JSONObject()
                .put("type", "CALL")
                .put("value", "0x8")
                .put("to", owner)
                .put("from", from)
                .put("input", "0x")
                .also { if (nested) it.put("calls", JSONArray().put(JSONObject())) }
            else -> error(method)
          }
      }
    assertEquals("8", verifyGuardedGasDelivery(rpc, quote, asset, proof))
    nested = true
    check(runCatching { verifyGuardedGasDelivery(rpc, quote, asset, proof) }.isFailure)
    nested = false
    canonical = reference
    check(runCatching { verifyGuardedGasDelivery(rpc, quote, asset, proof) }.isFailure)
  }
}
