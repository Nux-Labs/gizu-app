package io.gizu.storedwallet

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class GuardedSponsoredReceiptTest {
  @Test
  fun groupedReceiptExcludesValidationAndSiblingTransfersAndBindsActualFeeTreasury() {
    val owner = "0x" + "1".repeat(40)
    val treasury = "0x" + "2".repeat(40)
    val token = "0x" + "3".repeat(40)
    val hash = "0x" + "4".repeat(64)
    val sibling = "0x" + "5".repeat(64)
    fun log(address: String, topics: List<String>, data: String) =
      JSONObject().put("address", address).put("topics", JSONArray(topics)).put("data", data)
    fun event(id: String) =
      log(
        EARN_ENTRY_POINT,
        listOf(
          earnEventTopic(
            "UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)"
          ),
          id,
          "0x" + earnAddressWord(owner),
          "0x" + earnAddressWord(EARN_PAYMASTER),
        ),
        "0x" + listOf("0", "1", "1", "1").joinToString("") { earnNumberWord(it) },
      )
    fun fee(amount: String) =
      log(
        token,
        listOf(
          earnEventTopic("Transfer(address,address,uint256)"),
          "0x" + earnAddressWord(owner),
          "0x" + earnAddressWord(treasury),
        ),
        "0x" + earnNumberWord(amount),
      )
    val sponsor =
      log(
        EARN_PAYMASTER,
        listOf(
          earnEventTopic("UserOperationSponsored(bytes32,address,uint8,address,uint256,uint256)"),
          hash,
          "0x" + earnAddressWord(owner),
        ),
        "0x" +
          earnNumberWord("1") +
          earnAddressWord(token) +
          earnNumberWord("7") +
          earnNumberWord("1"),
      )
    val start = log(EARN_ENTRY_POINT, listOf(earnEventTopic("BeforeExecution()")), "0x")
    val logs = listOf(fee("100"), start, fee("25"), event(sibling), fee("7"), sponsor, event(hash))
    val isolated = guardedUserOperationLogs(logs, hash)
    assertEquals(listOf(logs[4], sponsor), isolated)
    val pm = CharArray(364) { '0' }
    fun field(offset: Int, value: String) {
      value.toCharArray().copyInto(pm, offset * 2)
    }
    field(0, "02")
    field(14, token.drop(2))
    field(50, earnNumberWord("1"))
    field(98, treasury.drop(2))
    val saved =
      JSONObject().put("paymaster", EARN_PAYMASTER).put("paymasterData", "0x" + String(pm))
    assertEquals("7", guardedSponsoredFee(isolated, hash, owner, token, "9", saved).toString())
    assertThrows(IllegalStateException::class.java) {
      guardedSponsoredFee(listOf(fee("6"), sponsor), hash, owner, token, "9", saved)
    }
    assertThrows(IllegalStateException::class.java) {
      guardedSponsoredFee(isolated, sibling, owner, token, "9", saved)
    }
    assertThrows(IllegalStateException::class.java) { guardedUserOperationLogs(logs.drop(2), hash) }
    assertThrows(IllegalStateException::class.java) {
      guardedUserOperationLogs(logs + event(hash), hash)
    }
    assertEquals(listOf(logs[2]), guardedUserOperationLogs(logs, sibling))
  }
}
