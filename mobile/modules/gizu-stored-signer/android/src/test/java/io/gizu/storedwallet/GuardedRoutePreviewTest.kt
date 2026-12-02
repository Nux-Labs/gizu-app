package io.gizu.storedwallet

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class GuardedRoutePreviewTest {
  @Test
  fun verifiesEveryChainAndRejectsChangedScopeOrRoute(): Unit = runBlocking {
    val now = 1000000L
    for (chain in listOf(1, 143, 4663, 8453, 42161, 43114)) {
      val asset = guardedPayoutAsset(chain)
      for (payout in listOf(true, false)) {
        val request =
          JSONObject()
            .put("vault", JSONObject().put("vaultId", "vault-a"))
            .put("owner", "owner-a")
            .put("investmentSlot", 1)
            .put("maxProviderFeeBps", 10)
        val route =
          if (payout) asset.getString("feeRoute")
          else
            when (chain) {
              1 -> "returnUsdc"
              4663 -> "returnRobinhood"
              else -> asset.getString("feeRoute").replaceFirst("payout", "return")
            }
        val response =
          JSONObject(request.toString())
            .put("kind", "preview")
            .put("readOnly", true)
            .put("executionAvailable", false)
            .put("profileChainId", chain)
            .put("amountAtoms", "10000")
            .put("inputAssetId", if (payout) EARN_PRIVATE_ASSET else asset.getString("assetId"))
            .put("outputAssetId", if (payout) asset.getString("assetId") else EARN_PRIVATE_ASSET)
            .put("inputDecimals", 6)
            .put("outputDecimals", 6)
            .put("minimumOutputAtoms", "9900")
            .put("estimatedOutputAtoms", "9950")
            .put("quotedAtMs", now)
            .put("expiresAtMs", now + 45000)
            .put("referenceHash", "0x" + "1".repeat(64))
            .put(
              "feePolicy",
              JSONObject()
                .put("version", "test")
                .put("route", route)
                .put("totalBps", 0)
                .put("applicationFeeAtoms", "0")
                .put("integratorFeeBps", 0)
                .put("referral", JSONObject.NULL)
                .put("appFees", JSONArray()),
            )
        val gateway =
          GuardedRoutePreview(
            { path, _ ->
              assertEquals(if (payout) "payout-preview" else "return-preview", path)
              response.toString()
            },
            { now },
          )
        assertEquals(
          "9900",
          gateway.preview(request, chain, "10000", payout).getString("minimumOutputAtoms"),
        )
        response.put("investmentSlot", 2)
        assertThrows(IllegalStateException::class.java) {
          runBlocking { gateway.preview(request, chain, "10000", payout) }
        }
        response.put("investmentSlot", 1).put("inputAssetId", "other")
        assertThrows(IllegalStateException::class.java) {
          runBlocking { gateway.preview(request, chain, "10000", payout) }
        }
      }
    }
  }
}
