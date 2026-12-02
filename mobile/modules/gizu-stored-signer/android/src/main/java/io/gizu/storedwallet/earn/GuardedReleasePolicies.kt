package io.gizu.storedwallet

import org.json.JSONArray
import org.json.JSONObject
import uniffi.gizu_stored_signer_core.earnContractCodeHash
import uniffi.gizu_stored_signer_core.earnExecutionPolicies

/** Only the Rust-validated release manifest reaches the native policy table. */
internal val releaseEarnVaultPolicies by lazy {
  parseGuardedReleasePolicies(JSONObject(earnExecutionPolicies()))
}

internal fun parseGuardedReleasePolicies(
  manifest: JSONObject
): Map<EarnVaultRouteKey, GuardedReleasePolicy> {
  check(manifest.getInt("version") == 1)
  val rows = manifest.getJSONArray("policies").objects()
  val policies =
    rows.map {
      if (it.getJSONObject("runtime").has("baseSponsor")) GuardedSponsoredReleasePolicy(it)
      else GuardedReleasePolicy(it)
    }
  return policies.associateBy { it.key }.also { check(it.size == policies.size) }
}

internal open class GuardedReleasePolicy(protected val row: JSONObject) :
  GuardedErc4626EoaPolicy(guardedEoaRpc(row.getInt("chainId"))), GuardedDepositNativePolicy {
  protected val config = row.getJSONObject("runtime")
  private val gas = config.getJSONObject("guardedGas")
  override val key = EarnVaultRouteKey.from(row)
  override val routerAddress = config.getString("router").lowercase()
  override val supportedAssets = setOf(config.getString("token").lowercase())
  override val vaultRuntimeHashes =
    config.getJSONArray("allowedVaultRuntimeHashes").let { arr ->
      (0 until arr.length()).map { arr.getString(it).lowercase() }.toSet()
    }
  override val factoryContainsSelector =
    config.optString("factoryContainsSelector").takeIf { it.isNotBlank() }
  override val morphoFactory = config.optString("factory").takeIf { it.isNotBlank() }?.lowercase()
  override val codeHashes =
    config.getJSONObject("contractHashes").let { hashes ->
      hashes.keys().asSequence().associate { it.lowercase() to hashes.getString(it).lowercase() }
    }
  override val requiredActions =
    row.getJSONArray("actions").let { arr -> (0 until arr.length()).map(arr::getString).toSet() }
  override val zeroReset = gas.getBoolean("zeroReset")
  override val maximumProviderFeeBps = config.getInt("privatePayoutFeeBps")
  override val approvalGasCeiling = gas.getLong("approvalGas")
  override val vaultGasCeiling = gas.getLong("vaultGas")
  override val gasPayout: JSONObject?
    get() = config.optJSONObject("gasPayout")?.let { JSONObject(it.toString()) }

  override val minimumWithdrawalReserveAtoms = row.getString("withdrawalReserveAtoms")
  override val privateReturnFeeRoute = config.getString("privateReturnFeeRoute")
  override val payoutAsset: JSONObject
    get() =
      JSONObject(config.getJSONObject("privatePayoutAsset").toString())
        .put("chainId", key.chainId)
        .put("address", supportedAssets.single())
        .put("decimals", config.getInt("tokenDecimals"))

  override suspend fun runtimeHash(chainId: Int, address: String): String {
    check(chainId == key.chainId)
    val raw = runtimeRpc.text("eth_getCode", address, "latest")
    check(raw != "0x")
    return earnContractCodeHash(raw)
  }

  override suspend fun checkLifecycleReadiness(descriptor: JSONObject) {
    val asset = descriptor.getJSONObject("asset")
    val expected = payoutAsset
    check(
      asset.getString("address").equals(expected.getString("address"), true) &&
        asset.getString("symbol") == expected.getString("symbol") &&
        asset.getString("assetId") == expected.getString("assetId") &&
        asset.getInt("decimals") == expected.getInt("decimals")
    )
    check(quantity(runtimeRpc.text("eth_chainId")) == key.chainId.toBigInteger())
    val block =
      runtimeRpc.call("eth_getBlockByNumber", JSONArray().put("latest").put(false)) as JSONObject
    requireFreshEarnBlock(block)
    verifyGuardedFactory(runtimeRpc, this, descriptor, earnPinnedBlock(block.getString("hash")))
  }
}

private class GuardedSponsoredReleasePolicy(row: JSONObject) :
  GuardedReleasePolicy(row), GuardedBasePolicy {
  private val sponsor = config.getJSONObject("baseSponsor")
  override val maximumVaultFeeUsdcAtoms = sponsor.getString("maximumFeeAtoms")
  override val retainedReturnGasUsdcAtoms = row.getString("withdrawalReserveAtoms")
  override val sponsorPins: JSONObject
    get() =
      JSONObject()
        .put("chainId", 8453)
        .put("gasToken", fundingNetwork(8453).token)
        .put("tokenCodeHash", sponsor.getString("tokenHash"))
        .put("entryPointCodeHash", sponsor.getString("entryPointHash"))
        .put("implementationCodeHash", sponsor.getString("implementationHash"))
        .put("paymasterCodeHash", sponsor.getString("paymasterHash"))
}
