package io.gizu.storedwallet

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeFundingPlannerTest {
  @Test
  fun avalancheFeePlanPinsActiveNativeUsdcOriginTransportAndFeesInsideGrossBudget() {
    val owner = "0x" + "1".repeat(40)
    val plan =
      JSONObject()
        .put("version", 3)
        .put("transport", "biconomy-permit")
        .put("sourceChainId", 43114)
        .put("chainId", 43114)
        .put("owner", owner)
        .put("token", fundingNetwork(43114).token)
        .put("originAsset", "nep141:avax-0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e.omdep.near")
        .put("budget", "10000000")
        .put("amount", "9800000")
        .put("principalAtoms", "9800000")
        .put("feeCap", "200000")
    assertEquals("200000", checkedFundingFeeCap(plan, 43114, owner, "10000000"))
    for ((field, value) in
      listOf(
        "originAsset" to "nep245:v2_1.omni.hot.tg:43114_3atVJH3r5c4GqiSYmg9fECvjc47o",
        "transport" to "pimlico-7702",
        "token" to "0xa7d7079b0fead91f3e65f86e8915cb59c1a4c664",
        "budget" to "11000000",
        "feeCap" to "200001",
        "amount" to "9700000",
      )) assertThrows(Exception::class.java) {
      checkedFundingFeeCap(JSONObject(plan.toString()).put(field, value), 43114, owner, "10000000")
    }
  }

  @Test
  fun fundingChecksAccount1AndSkipsAccount0() {
    assertFalse(fundingCandidate(0))
    assertTrue(fundingCandidate(1))
    assertTrue(fundingCandidate(3))
    assertTrue(fundingCandidate(1, 43114))
    assertFalse(fundingCandidate(0, 43114))
    assertFalse(fundingCandidate(3, 43114))
  }
}
