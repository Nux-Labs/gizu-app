package io.gizu.storedwallet

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test

class GuardedMorphoLimitsTest {
  @Test
  fun v2CapsSharesAtImmediatelyLiquidAssetsAndHonorsExitGates() = runBlocking {
    val vault = "0x" + "1".repeat(40)
    val token = "0x" + "2".repeat(40)
    val owner = "0x" + "3".repeat(40)
    val router = "0x" + "4".repeat(40)
    var exits = true
    suspend fun read(to: String, data: String) =
      when (data.take(10)) {
        earnEventTopic("liquidityAdapter()").take(10) -> 0
        earnEventTopic("canSendShares(address)").take(10) -> if (exits) 1 else 0
        earnEventTopic("canSendAssets(address)").take(10),
        earnEventTopic("canReceiveShares(address)").take(10),
        earnEventTopic("canReceiveAssets(address)").take(10) -> 1
        "0x70a08231" -> if (to == token) 40 else 100
        "0x4cdad506" -> 200
        "0xc6e6f592" -> 20
        else -> error(data)
      }.toBigInteger()
    val limits = morphoV2LiquidLimits(vault, token, owner, router, ::read)
    assertEquals("40", limits.withdraw.toString())
    assertEquals("20", limits.redeem.toString())
    exits = false
    assertEquals("0", morphoV2LiquidLimits(vault, token, owner, router, ::read).redeem.toString())
  }

  @Test
  fun selectedSimulationChecksAllCallsAndReorganization() = runBlocking {
    val hash = "0x" + "a".repeat(64)
    val owner = "0x" + "1".repeat(40)
    val router = "0x" + "2".repeat(40)
    val token = "0x" + "3".repeat(40)
    val calls =
      listOf(token, router).map {
        org.json.JSONObject().put("to", it).put("data", "0x1234").put("valueWei", "0")
      }
    var minimum = "7"
    var approval = "0x1"
    var canonical = hash
    val rpc =
      object : TransferRpc {
        override suspend fun call(method: String, params: org.json.JSONArray): Any {
          if (method == "eth_getBlockByNumber") return org.json.JSONObject().put("hash", canonical)
          assertEquals("eth_simulateV1", method)
          assertEquals("0x64", params.getString(1))
          val batch = params.getJSONObject(0).getJSONArray("blockStateCalls").getJSONObject(0)
          assertEquals(setOf("calls"), batch.keys().asSequence().toSet())
          assertEquals(owner, batch.getJSONArray("calls").getJSONObject(1).getString("from"))
          val outcomes =
            org.json
              .JSONArray()
              .put(org.json.JSONObject().put("status", approval).put("returnData", "0x"))
              .put(
                org.json
                  .JSONObject()
                  .put("status", "0x1")
                  .put("returnData", "0x" + earnNumberWord("7"))
              )
          return org.json
            .JSONArray()
            .put(org.json.JSONObject().put("parentHash", hash).put("calls", outcomes))
        }
      }
    suspend fun simulate() =
      simulateGuardedMorphoCalls(
        rpc,
        org.json.JSONObject().put("family", "morpho-v2"),
        owner,
        router,
        calls,
        100uL,
        hash,
        org.json.JSONObject().put("action", "redeem").put("minimumAssetsAtoms", minimum),
      )
    simulate()
    minimum = "8"
    check(runCatching { simulate() }.isFailure)
    minimum = "7"
    approval = "0x0"
    check(runCatching { simulate() }.isFailure)
    approval = "0x1"
    canonical = "0x" + "b".repeat(64)
    check(runCatching { simulate() }.isFailure)
  }
}
