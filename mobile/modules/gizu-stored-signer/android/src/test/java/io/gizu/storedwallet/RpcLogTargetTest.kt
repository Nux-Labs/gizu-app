package io.gizu.storedwallet

import org.junit.Assert.assertEquals
import org.junit.Test

class RpcLogTargetTest {
  @Test
  fun logsHostAndPathWithoutSchemeQueryOrFragment() {
    assertEquals("mainnet.base.org", rpcLogTarget("https://mainnet.base.org"))
    assertEquals(
      "api.avax.network/ext/bc/C/rpc",
      rpcLogTarget("https://api.avax.network/ext/bc/C/rpc"),
    )
    assertEquals(
      "api.gizu.io/v1/earn/monad/funding-plan",
      rpcLogTarget("https://api.gizu.io/v1/earn/monad/funding-plan"),
    )
    assertEquals("rpc.example/path", rpcLogTarget("https://rpc.example/path?apikey=secret#x"))
  }
}
