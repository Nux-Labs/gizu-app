package io.gizu.storedwallet

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class CashoutGroupReceiptTest {
  private val recipient = "0x" + "2".repeat(40)
  private val token = io.gizu.storedwallet.swap.MainnetPortfolio.USDC
  private val topic = "0x" + "d".repeat(64)
  private val refHash = "0x" + "a".repeat(64)

  private fun hash(d: String) = "0x" + d.repeat(64)

  private fun quote() =
    JSONObject()
      .put("destinationChainId", 143)
      .put("destinationToken", token)
      .put("destinationRecipient", recipient)
      .put("referenceBlock", "10")
      .put("referenceHash", refHash)
      .put("observedAtMs", 1000000)
      .put("minimumDestinationAtoms", "2999800")

  private fun log(d: String, amount: String, block: Int, index: Int = 0) =
    JSONObject()
      .put("address", token)
      .put("topics", JSONArray().put(topic).put(hash("0")).put("0x" + earnAddressWord(recipient)))
      .put("data", "0x" + earnNumberWord(amount))
      .put("transactionHash", hash(d))
      .put("blockNumber", "0x" + block.toString(16))
      .put("blockHash", hash("e"))
      .put("logIndex", "0x" + index.toString(16))
      .put("removed", false)

  private class Rpc(
    val logs: List<JSONObject>,
    var finalized: Int = 12,
    private val chain: Int = 143,
  ) : TransferRpc {
    override suspend fun call(method: String, params: JSONArray): Any =
      when (method) {
        "eth_chainId" -> "0x" + chain.toString(16)
        "eth_getBlockByNumber" -> {
          val n =
            if (params.getString(0) == "finalized") finalized
            else params.getString(0).removePrefix("0x").toInt(16)
          JSONObject()
            .put("number", "0x" + n.toString(16))
            .put("hash", "0x" + (if (n == 10) "a" else "e").repeat(64))
            .put("timestamp", "0x3e8")
        }
        "eth_getLogs" -> {
          val filter = params.getJSONObject(0)
          val from = filter.getString("fromBlock").removePrefix("0x").toInt(16)
          val to = filter.getString("toBlock").removePrefix("0x").toInt(16)
          JSONArray(
            logs.filter { it.getString("blockNumber").removePrefix("0x").toInt(16) in from..to }
          )
        }
        "eth_getTransactionReceipt" -> {
          val selected = logs.filter { it.getString("transactionHash") == params.getString(0) }
          JSONObject()
            .put("status", "0x1")
            .put("transactionHash", params.getString(0))
            .put("blockNumber", selected.first().getString("blockNumber"))
            .put("blockHash", "0x" + "e".repeat(64))
            .put("logs", JSONArray(selected))
        }
        else -> error(method)
      }
  }

  @Test
  fun canonicalCheckpointReplaysEmptyReplacementAndDropsOrphanedHashesBeforeFreeze() = runBlocking {
    for (oldReceipt in listOf(false, true)) {
      var replacement = false
      val rpc =
        object : TransferRpc {
          override suspend fun call(method: String, params: JSONArray): Any =
            when (method) {
              "eth_chainId" -> "0x1237"
              "eth_getBlockByNumber" -> {
                val tag = params.getString(0)
                val n =
                  if (tag == "latest") if (replacement) 12 else 11
                  else tag.removePrefix("0x").toInt(16)
                JSONObject()
                  .put("number", "0x" + n.toString(16))
                  .put("hash", hash(if (n == 10) "a" else if (replacement) "f" else "e"))
              }
              "eth_getLogs" -> {
                val filter = params.getJSONObject(0)
                val from = quantity(filter.getString("fromBlock")).toInt()
                if (from > 11) JSONArray()
                else if (replacement)
                  JSONArray()
                    .put(
                      log("2", "3000123", 11)
                        .put("address", HOOD_EARN_USDG)
                        .put("blockHash", hash("f"))
                    )
                else if (oldReceipt)
                  JSONArray().put(log("1", "3000123", 11).put("address", HOOD_EARN_USDG))
                else JSONArray()
              }
              else -> error(method)
            }
        }
      val quote = quote().put("destinationChainId", 4663).put("destinationToken", HOOD_EARN_USDG)
      val first =
        scanCashoutGroupReceipts(
          rpc,
          quote,
          JSONObject(),
          { topic },
          GroupReceiptChainPolicy.ROBINHOOD_CANONICAL,
        )
      assertEquals("12", first.getString("nextScanBlock"))
      replacement = true
      val second =
        scanCashoutGroupReceipts(
          rpc,
          quote,
          first,
          { topic },
          GroupReceiptChainPolicy.ROBINHOOD_CANONICAL,
        )
      assertEquals(
        listOf(hash("2")),
        second.getJSONArray("transactionHashes").let { a -> (0 until a.length()).map(a::getString) },
      )
      assertEquals("13", second.getString("nextScanBlock"))
    }
  }

  @Test
  fun finalizedCashoutWaitsWhileFreshQuoteAnchorIsAheadOfFinality() = runBlocking {
    val result = scanCashoutGroupReceipts(Rpc(emptyList(), 9), quote(), JSONObject(), { topic })
    assertEquals("11", result.getString("nextScanBlock"))
    assertEquals(0, result.getJSONArray("transactionHashes").length())
  }

  @Test
  fun eachDestinationRequiresFinalizedNativeUsdcOnItsOwnChain() = runBlocking {
    val chains = listOf(143, 8453, 42161, 43114)
    for (chain in chains) {
      val destination = fundingNetwork(chain)
      val policy = GroupReceiptChainPolicy.finalized(destination)
      val quote =
        quote()
          .put("destinationChainId", chain)
          .put("destinationToken", destination.token)
          .put("expiresAtMs", 1_000_500)
      val event = log("1", "3000000", 11).put("address", destination.token)
      val rpc = Rpc(listOf(event), finalized = 10, chain = chain)
      assertTrue(
        runCatching { confirmCashoutGroupReceipts(rpc, quote, hash("1"), { topic }, policy) }
          .isFailure
      )
      rpc.finalized = 11
      assertEquals(
        "3000000",
        confirmCashoutGroupReceipts(rpc, quote, hash("1"), { topic }, policy)
          .single()
          .getString("receivedAtoms"),
      )
      val other = chains.first { it != chain }
      assertTrue(
        runCatching {
            confirmCashoutGroupReceipts(
              Rpc(listOf(event), chain = other),
              quote,
              hash("1"),
              { topic },
              policy,
            )
          }
          .isFailure
      )
      assertTrue(
        runCatching {
            scanCashoutGroupReceipts(
              rpc,
              quote.put("destinationToken", fundingNetwork(other).token),
              JSONObject(),
              { topic },
              policy,
            )
          }
          .isFailure
      )
    }
  }

  @Test
  fun chain_changes_group_identity() {
    val source1 =
      JSONObject()
        .put("kind", "swap")
        .put("profileChainId", 0)
        .put("cycleIndex", 0)
        .put("address", hash("1").take(42))
        .put("amountAtoms", "1000000")
    val source2 =
      JSONObject()
        .put("kind", "earn")
        .put("profileChainId", 4663)
        .put("cycleIndex", 0)
        .put("address", hash("3").take(42))
        .put("amountAtoms", "2000000")
    val proposal =
      JSONObject()
        .put("version", 2)
        .put("destinationChainId", 143)
        .put("operationId", "cash_group")
        .put("amountAtoms", "3000000")
        .put("sources", JSONArray().put(source1).put(source2))
        .put("recipientIndices", JSONArray().put(3))
        .put("weightsBps", JSONArray().put(10000))
    val children =
      JSONArray()
        .put(JSONObject().put("source", 0).put("slot", 0).put("amountAtoms", "1000000"))
        .put(JSONObject().put("source", 1).put("slot", 0).put("amountAtoms", "2000000"))
    val group =
      JSONObject()
        .put("plan", JSONObject().put("proposal", proposal).put("children", children))
        .put("recipients", JSONArray().put(recipient))
    assertEquals(
      "71c268aa360824df760921b8243fc94f4c84a5fb08a31282be89e16d9bda93ea",
      cashoutGroupIdentity(group),
    )
    proposal.put("destinationChainId", 8453)
    assertEquals(
      "333e27c7eb9e094707adb3cc4f160ec749d13f81a36075983604e95ccd8d4e88",
      cashoutGroupIdentity(group),
    )
  }

  @Test
  fun sharedSlotCollectsUnequalReceiptsAcrossFinalityPagesWithoutChoosingAChild() = runBlocking {
    // Larger event finalizes first, below total group minimum but above either child minimum.
    val rpc = Rpc(listOf(log("1", "2500123", 11), log("2", "500000", 12)), 11)
    val first = scanCashoutGroupReceipts(rpc, quote(), JSONObject(), { topic })
    assertEquals(
      listOf(hash("1")),
      first.getJSONArray("transactionHashes").let { a -> (0 until a.length()).map(a::getString) },
    )
    assertEquals("12", first.getString("nextScanBlock"))
    rpc.finalized = 12
    val second = scanCashoutGroupReceipts(rpc, quote(), first, { topic })
    assertEquals(2, second.getJSONArray("transactionHashes").length())
    val receipts =
      second.getJSONArray("transactionHashes").let { a ->
        (0 until a.length()).flatMap {
          confirmCashoutGroupReceipts(rpc, quote(), a.getString(it), { topic })
        }
      }
    assertEquals("3000123", receipts.sumAtoms("receivedAtoms"))
  }

  @Test
  fun confirmsAllCanonicalEventsInOneTransactionAndRejectsUnfinalizedOrRemoved() = runBlocking {
    val logs = listOf(log("1", "2500123", 11, 0), log("1", "500000", 11, 1))
    val rpc = Rpc(logs)
    assertEquals(2, confirmCashoutGroupReceipts(rpc, quote(), hash("1"), { topic }).size)
    rpc.finalized = 10
    try {
      confirmCashoutGroupReceipts(rpc, quote(), hash("1"), { topic })
      fail("Unfinalized receipt")
    } catch (_: IllegalStateException) {}
    rpc.finalized = 12
    logs[0].put("removed", true)
    assertEquals(
      "500000",
      confirmCashoutGroupReceipts(rpc, quote(), hash("1"), { topic }).sumAtoms("receivedAtoms"),
    )
  }
}
