package io.gizu.storedwallet

import kotlinx.coroutines.withTimeoutOrNull

private suspend fun readFundingCapabilities(): Pair<Int, String>? =
  withTimeoutOrNull(3_000L) {
    val endpoint = EARN_NATIVE_BACKEND.removeSuffix("/earn/native") + "/funding/capabilities"
    NativeRpcTransport(
        endpoint,
        requestHeaders =
          mapOf("x-gizu-funding-contract" to NATIVE_FUNDING_CONTRACT_VERSION.toString()),
      )
      .execute("GET", endpoint, null)
  }

/** One bounded native TLS read per new plan. Recovery never calls this admission gate. */
internal suspend fun enabledFundingChains(): List<Int> {
  val (status, body) =
    readFundingCapabilities() ?: error("Funding availability could not be checked")
  return enabledFundingChains(status, body)
}

internal suspend fun requireWithdrawalDestinationAvailable(chain: Int) {
  val (status, body) =
    readFundingCapabilities() ?: error("Withdrawal availability could not be checked")
  check(chain in enabledWithdrawalChains(status, body)) {
    "Withdrawals to this network are not currently available"
  }
}

/** New profile-1 funding and new signatures fail closed; saved signed work uses recovery paths. */
internal suspend fun requireEthereumPrivateFundingAvailable() {
  val qualified =
    readFundingCapabilities()?.let { (status, body) ->
      qualifiedEthereumPrivateFunding(status, body)
    } ?: false
  check(qualified) {
    "Ethereum private funding is not currently qualified. Resume saved signed work or retry availability later."
  }
}
