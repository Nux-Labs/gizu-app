package io.gizu.storedwallet

import org.json.JSONObject

/** Installed native implementation; backend admission separately controls new starts. */
internal const val NATIVE_FUNDING_CONTRACT_VERSION = 3
internal const val CONFIDENTIAL_WITHDRAWAL_CONTRACT_VERSION = 2
internal val NATIVE_FUNDING_CHAIN_IDS = listOf(143, 8453, 42161, 43114)
internal val NATIVE_FUNDING_TRANSPORTS
  get() =
    NATIVE_FUNDING_CHAIN_IDS.associate {
      it.toString() to if (it == 43114) "biconomy-permit" else "pimlico-7702"
    }

/** Only explicit legacy 404 admits Monad without a service declaration. */
internal fun enabledFundingChains(
  status: Int,
  body: String,
  nativeChains: List<Int> = NATIVE_FUNDING_CHAIN_IDS,
): List<Int> {
  if (status == 404) return listOf(143).filter { it in nativeChains }
  require(status == 200) { "Funding availability could not be checked" }
  require(body.toByteArray(Charsets.UTF_8).size <= 65536)
  val root = JSONObject(body)
  val version = root.get("fundingContractVersion")
  require(version is Int && version in setOf(2, 3))
  val supported = if (version == 3) setOf(143, 8453, 42161, 43114) else setOf(143, 8453, 42161)
  val values = root.getJSONArray("fundingChainIds")
  require(values.length() in 1..supported.size)
  val chains =
    (0 until values.length()).map { index ->
      val value = values.get(index)
      require(value is Int && value in supported)
      value
    }
  require(chains.distinct().size == chains.size)
  if (version == 3) {
    val transports = root.getJSONObject("fundingTransports")
    require(transports.keys().asSequence().toSet() == chains.map(Int::toString).toSet())
    chains.forEach { chain ->
      require(
        transports.get(chain.toString()) ==
          if (chain == 43114) "biconomy-permit" else "pimlico-7702"
      )
    }
  }
  return chains.filter { it in nativeChains }
}

/** New cashouts require both an explicit withdrawal contract and negotiated funding admission. */
internal fun enabledWithdrawalChains(status: Int, body: String): List<Int> {
  check(status == 200) { "Withdrawal availability could not be checked" }
  val chains = enabledFundingChains(status, body)
  check(
    JSONObject(body).opt("confidentialWithdrawalContractVersion") ==
      CONFIDENTIAL_WITHDRAWAL_CONTRACT_VERSION
  ) {
    "Confidential withdrawal contract is unavailable"
  }
  return chains.onEach { fundingNetwork(it) }
}

/** Funding origins alone never qualify the separate Ethereum private-funded payout boundary. */
internal fun qualifiedEthereumPrivateFunding(status: Int, body: String): Boolean =
  try {
    if (status != 200) false
    else {
      enabledFundingChains(status, body)
      val root = JSONObject(body)
      val profiles = root.optJSONArray("earnPrivateFundingProfileChainIds")
      root.opt("earnPrivateFundingVersion") == 2 &&
        profiles != null &&
        profiles.length() == 1 &&
        profiles.get(0) is Int &&
        profiles.getInt(0) == 1
    }
  } catch (_: Exception) {
    false
  }
