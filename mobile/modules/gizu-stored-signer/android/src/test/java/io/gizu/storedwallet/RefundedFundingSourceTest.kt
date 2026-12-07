package io.gizu.storedwallet

import org.json.JSONObject
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RefundedFundingSourceTest {
  private fun state(kind: String = "confidentialFunding", refunded: Any? = true, signed: Boolean = true) =
    JSONObject()
      .put("plan", JSONObject().put("kind", kind).put("sourceChainId", 143))
      .put(
        "data",
        JSONObject()
          .put("fundingRefunded", refunded ?: JSONObject.NULL)
          .put("signedOperation", if (signed) JSONObject().put("hash", "0x01") else JSONObject.NULL),
      )

  private fun status(refunded: Any? = true) =
    JSONObject().put("phase", "PAUSED").put("pausedCode", "FUNDING_REFUNDED").put("sourceRefunded", refunded)

  @Test
  fun aRefundedSignedFundingNeedsBothNativeFacts() {
    assertTrue(refundedFundingSource(state(), status()))
    assertTrue(refundedFundingSource(state(kind = "confidentialSwap"), status()))
    assertFalse(refundedFundingSource(state(refunded = false), status()))
    assertFalse(refundedFundingSource(state(refunded = "true"), status()))
    assertFalse(refundedFundingSource(state(), status(refunded = false)))
    assertFalse(refundedFundingSource(state(), status(refunded = null)))
  }

  @Test
  fun anUnsignedOrUnrelatedOperationIsNeverTreatedAsRefunded() {
    assertFalse(refundedFundingSource(state(signed = false), status()))
    assertFalse(refundedFundingSource(state(kind = "confidentialSell"), status()))
    // A pause code alone, as a transport response could carry, is not enough.
    assertFalse(refundedFundingSource(state(refunded = null), status()))
  }
}
