package io.gizu.storedwallet

import org.junit.Assert.*
import org.junit.Test

class FundingChainCapabilitiesTest {
  private val v3 =
    """{"fundingContractVersion":3,"fundingChainIds":[143,8453,42161,43114],"fundingTransports":{"143":"pimlico-7702","8453":"pimlico-7702","42161":"pimlico-7702","43114":"biconomy-permit"},"ethereumEnabled":"unrelated"}"""

  @Test
  fun versionThreeIntersectsNativeSupportAndRejectsWrongOrMissingTransport() {
    assertEquals(listOf(143, 8453, 42161, 43114), enabledFundingChains(200, v3))
    assertEquals(
      listOf(143, 8453, 42161, 43114),
      enabledFundingChains(200, v3, listOf(143, 8453, 42161, 43114)),
    )
    assertEquals(listOf(43114), enabledFundingChains(200, v3, listOf(43114)))
    for (bad in
      listOf(
        v3.replace("biconomy-permit", "pimlico-7702"),
        v3.replace(",\"43114\":\"biconomy-permit\"", ""),
        v3.replace("[143,8453,42161,43114]", "[143,143,42161,43114]"),
        v3.replace("[143,8453,42161,43114]", "[143,8453,42161,true]"),
        v3.replace("[143,8453,42161,43114]", "[143,8453,42161,1]"),
        v3.replace("\"fundingTransports\":{", "\"fundingTransports\":{\"1\":\"pimlico-7702\","),
        """{"fundingContractVersion":2,"fundingChainIds":[43114]}""",
      )) {
      assertThrows(Exception::class.java) { enabledFundingChains(200, bad) }
    }
  }

  @Test
  fun explicitFeatureOptInAdmitsOnlyDeclaredFundingOrigins() {
    assertEquals(
      listOf(143, 8453, 42161),
      enabledFundingChains(
        200,
        """{"fundingContractVersion":2,"fundingChainIds":[143,8453,42161]}""",
      ),
    )
    assertEquals(
      listOf(8453),
      enabledFundingChains(200, """{"fundingContractVersion":2,"fundingChainIds":[8453]}"""),
    )
  }

  @Test
  fun onlyLegacy404DefaultsToMonad() {
    assertEquals(listOf(143), enabledFundingChains(404, "not a v2 service"))
    for (status in listOf(400, 403, 500, 503)) {
      try {
        enabledFundingChains(status, "")
        fail("Unavailable service accepted")
      } catch (_: Exception) {}
    }
  }

  @Test
  fun malformedUnsupportedAndDuplicateDeclarationsNeverEnableSources() {
    for (body in
      listOf(
        "{}",
        """{"fundingContractVersion":1,"fundingChainIds":[143]}""",
        """{"fundingContractVersion":2,"fundingChainIds":[]}""",
        """{"fundingContractVersion":2,"fundingChainIds":[143,143]}""",
        """{"fundingContractVersion":2,"fundingChainIds":[1]}""",
        """{"fundingContractVersion":2,"fundingChainIds":[8453.0]}""",
      )) {
      try {
        enabledFundingChains(200, body)
        fail("Invalid sources accepted")
      } catch (_: Exception) {}
    }
  }

  @Test
  fun new_withdrawal_requires_matching_contract() {
    val qualified =
      org.json.JSONObject(v3).put("confidentialWithdrawalContractVersion", 2).toString()
    assertEquals(listOf(143, 8453, 42161, 43114), enabledWithdrawalChains(200, qualified))
    val legacyFundingWithWithdrawals =
      """{"fundingContractVersion":2,"fundingChainIds":[143,8453,42161],"confidentialWithdrawalContractVersion":2}"""
    assertEquals(
      listOf(143, 8453, 42161),
      enabledWithdrawalChains(200, legacyFundingWithWithdrawals),
    )
    for (body in
      listOf(
        v3,
        qualified.replace("Version\":2", "Version\":1"),
        qualified.replace("Version\":2", "Version\":2.0"),
        qualified.replace("biconomy-permit", "pimlico-7702"),
        legacyFundingWithWithdrawals.replace("42161", "43114"),
      )) assertThrows(Exception::class.java) { enabledWithdrawalChains(200, body) }
    assertThrows(Exception::class.java) { enabledWithdrawalChains(404, qualified) }
  }

  @Test
  fun ethereumPrivateFundingRequiresItsExplicitQualifiedDownstreamCapability() {
    val base = """{"fundingContractVersion":2,"fundingChainIds":[143,8453,42161]}"""
    assertFalse(qualifiedEthereumPrivateFunding(200, base))
    assertFalse(qualifiedEthereumPrivateFunding(404, ""))
    assertFalse(qualifiedEthereumPrivateFunding(503, ""))
    val enabled =
      """{"fundingContractVersion":2,"fundingChainIds":[143,8453,42161],"earnPrivateFundingVersion":2,"earnPrivateFundingProfileChainIds":[1]}"""
    assertTrue(qualifiedEthereumPrivateFunding(200, enabled))
    assertFalse(qualifiedEthereumPrivateFunding(200, enabled.replace("[1]", "[4663]")))
    assertFalse(qualifiedEthereumPrivateFunding(200, enabled.replace("[1]", "[1,1]")))
    assertFalse(qualifiedEthereumPrivateFunding(200, enabled.replace("[1]", "[1.0]")))
    assertFalse(
      qualifiedEthereumPrivateFunding(
        200,
        org.json.JSONObject(enabled).put("earnPrivateFundingVersion", 1).toString(),
      )
    )
  }
}
