package io.gizu.storedwallet

import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.*
import org.junit.Test

class NativeFundingPlanRefreshTest {
  @Test
  fun fundingApprovalInstabilityIsPreservedWithoutRetryingOrExposingProviderText() = runBlocking {
    val requests = mutableListOf<String>()
    val failure = runCatching {
      transport(EARN_NATIVE_BACKEND.removeSuffix("/earn/native") + "/funding/42161/plan", requests) {
        422 to """{"code":"GAS_APPROVAL_UNSTABLE","message":"secret-provider-sentinel"}"""
      }.post(request)
    }.exceptionOrNull()
    assertTrue(failure is EarnGatewayFailure)
    assertEquals("GAS_APPROVAL_UNSTABLE", (failure as EarnGatewayFailure).code)
    assertTrue(failure.message!!.contains("sponsorship"))
    assertFalse(failure.message!!.contains("secret-provider-sentinel"))
    assertEquals(1, requests.size)
  }

  private val request =
    """{"owner":"0x1111111111111111111111111111111111111111","recipient":"0x2222222222222222222222222222222222222222","amount":"1","budget":"1500000"}"""
  private val changed = """{"code":"GAS_STATE_CHANGED","message":"private-provider-sentinel"}"""

  private fun transport(
    endpoint: String,
    requests: MutableList<String>,
    response: (Int) -> Pair<Int, String>,
  ): NativeRpcTransport =
    NativeRpcTransport(
      endpoint,
      OkHttpClient.Builder()
        .addInterceptor { chain ->
          val sent = chain.request()
          requests += Buffer().also { sent.body!!.writeTo(it) }.readUtf8()
          val (status, body) = response(requests.size)
          Response.Builder()
            .request(sent)
            .protocol(Protocol.HTTP_1_1)
            .code(status)
            .message("test")
            .body(body.toResponseBody())
            .build()
        }
        .build(),
    )

  @Test
  fun changingReadOnlyFundingReferenceGetsFreshPlanWithoutChangingBudget() = runBlocking {
    for (endpoint in listOf(
      EARN_NATIVE_BACKEND.removeSuffix("/native") + "/monad/funding-plan",
      EARN_NATIVE_BACKEND.removeSuffix("/earn/native") + "/funding/8453/plan",
      EARN_NATIVE_BACKEND.removeSuffix("/earn/native") + "/funding/42161/plan",
    )) {
      val requests = mutableListOf<String>()
      val fresh = """{"referenceBlock":"101","feeCap":"1200","budget":"1500000"}"""
      val result = transport(endpoint, requests) { attempt ->
        if (attempt < 3) 409 to changed else 200 to fresh
      }.post(request)
      assertEquals(fresh, result)
      assertEquals(listOf(request, request, request), requests)
    }
  }

  @Test
  fun persistentReferenceDriftStopsAfterBoundedFreshReads() = runBlocking {
    val requests = mutableListOf<String>()
    val failure = runCatching {
      transport(EARN_NATIVE_BACKEND.removeSuffix("/earn/native") + "/funding/42161/plan", requests) {
        409 to changed
      }.post(request)
    }.exceptionOrNull()
    assertTrue(failure is EarnGatewayFailure)
    assertEquals("GAS_STATE_CHANGED", (failure as EarnGatewayFailure).code)
    assertEquals(3, requests.size)
    assertFalse(failure.message!!.contains("private-provider-sentinel"))
  }

  @Test
  fun preparationAndUnrelatedReadsNeverRetry() = runBlocking {
    for (endpoint in listOf(
      "$EARN_NATIVE_BACKEND/source-quote",
      "$EARN_NATIVE_BACKEND/quote-binding",
      EARN_PRIVATE_BALANCE_BACKEND,
      EARN_NATIVE_BACKEND.removeSuffix("/earn/native") + "/funding/42161/prepare",
      "https://untrusted.invalid/v1/funding/42161/plan",
      EARN_NATIVE_BACKEND.removeSuffix("/earn/native") + "/funding/42161/plan-other",
    )) {
      val requests = mutableListOf<String>()
      assertTrue(runCatching {
        transport(endpoint, requests) { 409 to changed }.post(request)
      }.isFailure)
      assertEquals(endpoint, 1, requests.size)
    }
  }

  @Test
  fun otherFailuresDoNotCauseAutomaticFreshReads() = runBlocking {
    for ((status, body) in listOf(
      422 to changed,
      503 to changed,
      409 to """{"code":"GAS_BUDGET_EXCEEDED"}""",
      409 to """{"code":"GAS_TERMS_CHANGED"}""",
      409 to """{"code":"UNTRUSTED"}""",
      409 to "not-json",
    )) {
      val requests = mutableListOf<String>()
      assertTrue(runCatching {
        transport(EARN_NATIVE_BACKEND.removeSuffix("/earn/native") + "/funding/42161/plan", requests) {
          status to body
        }.post(request)
      }.isFailure)
      assertEquals(1, requests.size)
    }
  }
}
