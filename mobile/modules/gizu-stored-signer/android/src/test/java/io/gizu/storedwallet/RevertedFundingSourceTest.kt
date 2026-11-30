package io.gizu.storedwallet

import javax.crypto.KeyGenerator
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import uniffi.gizu_stored_signer_core.SwapOperation

class RevertedFundingSourceTest {
  private fun fixture(name: String, prefix: String = "base-private-"): String =
    javaClass.classLoader!!
      .getResourceAsStream("${prefix}avalanche-synthetic-$name.json")!!
      .bufferedReader()
      .use { it.readText() }

  @Test
  fun oldPrivateAssetPermitOperationsRetainTheirExactHistoricalBytesAndAreRejected() {
    for (name in listOf("signed", "reverted")) {
      val legacy = fixture(name, prefix = "")
      val current = fixture(name)
      val oldData = JSONObject(legacy).getJSONObject("data")
      val baseData = JSONObject(current).getJSONObject("data")
      for (field in listOf("signedOperation", "preparedPermit", "permitState", "privateBaseline")) {
        assertEquals(oldData.get(field).toString(), baseData.get(field).toString())
      }
      assertThrows(uniffi.gizu_stored_signer_core.SignerException::class.java) {
        SwapOperation.restore(legacy, "https://api.gizu.io").close()
      }
    }
  }

  @Test
  fun finalizedSyntheticFailureRequiresBothNativeFactsAndRetainsExactPermitRoot() {
    val raw = fixture("reverted")
    SwapOperation.restore(raw, "https://api.gizu.io").use { operation ->
      val state = JSONObject(operation.exportState())
      val status = JSONObject(operation.publicStatus())
      assertTrue(revertedFundingSource(state, status))
      val original = JSONObject(raw).getJSONObject("data")
      for (field in listOf("signedOperation", "preparedPermit", "permitState", "privateBaseline")) {
        assertEquals(
          original.get(field).toString(),
          state.getJSONObject("data").get(field).toString(),
        )
      }
      assertFalse(
        revertedFundingSource(state, JSONObject(status.toString()).put("sourceReverted", false))
      )
      val changed = JSONObject(state.toString())
      changed.getJSONObject("data").put("fundingSourceReverted", false)
      assertFalse(revertedFundingSource(changed, status))
    }
  }

  @Test
  fun pendingSyntheticPermitCanNeverReleaseItsSourceReservation() {
    SwapOperation.restore(fixture("signed"), "https://api.gizu.io").use { operation ->
      val state = JSONObject(operation.exportState())
      assertFalse(revertedFundingSource(state, JSONObject(operation.publicStatus())))
      val file =
        object : WalletFile {
          var bytes: ByteArray? = null

          override fun exists() = bytes != null

          override fun read() = checkNotNull(bytes).copyOf()

          override fun write(bytes: ByteArray) {
            this.bytes = bytes.copyOf()
          }
        }
      val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
      val ledger = FundingReservations(file, { key }, "wallet", "generation") { 999999L }
      ledger.adoptSavedSource(
        operation.operationId(),
        state.getString("source"),
        1,
        "10000000",
        0,
        "swap",
        43114,
      )
      operation.cancel()
      val paused = JSONObject(operation.publicStatus())
      assertEquals("FUNDING_PAUSED_SAVED_PROGRESS", paused.getString("pausedCode"))
      assertNotEquals("CANCELLED", paused.getString("phase"))
      assertThrows(IllegalStateException::class.java) {
        ledger.cancelUnsigned(operation.operationId())
      }
      assertEquals("10000000", ledger.reservedAtoms(state.getString("source"), 43114))
      assertFalse(revertedFundingSource(JSONObject(operation.exportState()), paused))
      assertEquals(
        state.getJSONObject("data").get("signedOperation").toString(),
        JSONObject(operation.exportState()).getJSONObject("data").get("signedOperation").toString(),
      )
    }
  }
}
