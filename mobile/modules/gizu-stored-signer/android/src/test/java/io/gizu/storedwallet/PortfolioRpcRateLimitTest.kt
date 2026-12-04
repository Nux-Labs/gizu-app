package io.gizu.storedwallet

import io.gizu.storedwallet.portfolio.NativePortfolioRpc
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class PortfolioRpcRateLimitTest {
  private val requests = listOf("eth_call" to JSONArray().put("a"), "eth_call" to JSONArray().put("b"))

  private fun batchReply(body: String, limitedId: Int? = null, code: Int = -32007): String {
    val batch = JSONArray(body)
    return JSONArray(
        (0 until batch.length()).map { index ->
          val id = batch.getJSONObject(index).getInt("id")
          val row = JSONObject().put("jsonrpc", "2.0").put("id", id)
          if (id == limitedId)
            row.put("error", JSONObject().put("code", code).put("message", "limit"))
          else row.put("result", batch.getJSONObject(index).getJSONArray("params").getString(0))
        }
      )
      .toString()
  }

  private class Clock {
    var now = 10_000L
    val pauses = mutableListOf<Long>()
  }

  private fun base(clock: Clock, post: suspend (String) -> String) =
    NativePortfolioRpc(
      "https://mainnet.base.org",
      post = post,
      clockMs = { clock.now },
      pause = {
        clock.pauses.add(it)
        clock.now += it
      },
    )

  @Test
  fun aBatchRefusedByThePerSecondLimitIsRepeatedOnceAfterTheWindow() = runBlocking {
    val clock = Clock()
    var sent = 0
    val rpc = base(clock) { body -> batchReply(body, limitedId = if (sent++ == 0) 2 else null) }
    assertEquals(listOf("a", "b"), rpc.calls(requests))
    assertEquals(2, sent)
    assertEquals(listOf(NativePortfolioRpc.RATE_LIMIT_RETRY_MS), clock.pauses)
  }

  @Test
  fun aPersistentLimitFailsAfterOneRepeat() = runBlocking {
    val clock = Clock()
    var sent = 0
    val rpc = base(clock) { body ->
      sent++
      batchReply(body, limitedId = 1)
    }
    assertThrows(Exception::class.java) { runBlocking { rpc.calls(requests) } }
    assertEquals(2, sent)
  }

  @Test
  fun anHttp429IsRepeatedOnce() = runBlocking {
    val clock = Clock()
    var sent = 0
    val rpc = base(clock) { body ->
      if (sent++ == 0) throw RpcFailure(RpcFailureCode.HTTP, 429)
      batchReply(body)
    }
    assertEquals(listOf("a", "b"), rpc.calls(requests))
    assertEquals(2, sent)
  }

  @Test
  fun otherFailuresAreNotRepeated() = runBlocking {
    val clock = Clock()
    var sent = 0
    val rpcError = base(clock) { body ->
      sent++
      batchReply(body, limitedId = 1, code = -32000)
    }
    assertThrows(Exception::class.java) { runBlocking { rpcError.calls(requests) } }
    assertEquals(1, sent)

    sent = 0
    val forbidden = base(clock) {
      sent++
      throw RpcFailure(RpcFailureCode.HTTP, 403)
    }
    assertThrows(RpcFailure::class.java) { runBlocking { forbidden.calls(requests) } }
    assertEquals(1, sent)
    assertTrue(clock.pauses.isEmpty())
  }

  @Test
  fun aSingleCallRefusedByTheLimitIsRepeatedOnce() = runBlocking {
    val clock = Clock()
    var sent = 0
    val rpc = base(clock) {
      if (sent++ == 0)
        JSONObject()
          .put("jsonrpc", "2.0")
          .put("id", 1)
          .put("error", JSONObject().put("code", -32007).put("message", "limit"))
          .toString()
      else JSONObject().put("jsonrpc", "2.0").put("id", 1).put("result", "0x1").toString()
    }
    assertEquals("0x1", rpc.call("eth_blockNumber", JSONArray()))
    assertEquals(2, sent)
  }
}
