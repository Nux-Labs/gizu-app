package io.gizu.storedwallet

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class EarnPermitFundingTest {
  private val owner = "0x" + "1".repeat(40)

  private fun proposal() =
    JSONObject()
      .put("kind", "sourceFunding")
      .put("operationId", "avax-test")
      .put("revision", 1)
      .put("chainId", 43114)
      .put("profileChainId", 4663)
      .put("sourceAccountIndex", 1)
      .put("expectedFrom", owner)
      .put("token", "0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e")
      .put("amountAtoms", "900000")
      .put("budgetAtoms", "1000000")
      .put("maximumTokenFeeAtoms", "90000")
      .put("withdrawalReserveAtoms", "10000")
      .put("nonce", "0x0")
      .put("deadline", 2000000000)
      .put("slippageBps", 0)
      .put("recipient", "0x" + "2".repeat(40))
      .put("refundOwner", owner)
      .put("confidentialAccount", "0x" + "3".repeat(40))
      .put("quoteId", "quote")

  private fun prepared(p: JSONObject) =
    JSONObject()
      .put("version", 3)
      .put("transport", "biconomy-permit")
      .put("chainId", 43114)
      .put("owner", owner)
      .put("token", p.getString("token"))
      .put("depositAddress", p.getString("recipient"))
      .put("refundOwner", owner)
      .put("originAsset", "nep141:avax-0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e.omdep.near")
      .put("permitNonce", "0")
      .put("principalAtoms", "900000")
      .put("maximumFeeAtoms", "90000")
      .put("maximumSourceDebitAtoms", "990000")
      .put("budgetAtoms", "1000000")

  private fun map(j: JSONObject): Map<String, Any?> = j.keys().asSequence().associateWith(j::get)

  @Test
  fun existingCeremonyAcceptsPermitPreparationWithoutCreating7702Authority() {
    val p = proposal()
    val raw = prepared(p)
    val result =
      sponsoredPublicProposal(
        "wallet",
        owner,
        4663,
        mapOf("walletId" to "wallet", "proposal" to map(p), "preparedFunding" to map(raw)),
      )
    assertEquals(43114, result.first.getInt("chainId"))
    assertEquals("biconomy-permit", result.second.getString("transport"))
    assertFalse(result.second.has("signature"))
    assertFalse(result.second.has("eip7702Auth"))
  }

  @Test
  fun permitPreparationCannotMasqueradeAsTheExistingUserOperationTransport() {
    val p = proposal()
    val raw = prepared(p)
    assertThrows(IllegalStateException::class.java) {
      sponsoredPublicProposal(
        "wallet",
        owner,
        4663,
        mapOf("walletId" to "wallet", "proposal" to map(p), "userOperation" to map(raw)),
      )
    }
  }
}
