package io.gizu.storedwallet

import org.json.JSONObject

/** Indicative private bridge bounds only. Executable quotes and settlement use their own codecs. */
internal class GuardedRoutePreview(
  private val post: suspend (String, String) -> String = { path, body ->
    NativeRpcTransport(EARN_NATIVE_BACKEND.removeSuffix("/native") + "/v3/" + path).post(body)
  },
  private val now: () -> Long = System::currentTimeMillis,
) {
  suspend fun preview(
    request: JSONObject,
    chain: Int,
    amount: String,
    payout: Boolean,
    asset: JSONObject = guardedPayoutAsset(chain),
    returnFeeRoute: String? = null,
  ): JSONObject {
    val text = post(if (payout) "payout-preview" else "return-preview", request.toString())
    check(text.length <= 65536)
    val out = JSONObject(text)
    for (field in request.keys()) if (field != "sealedRegistryJson")
      check(nativeJsonEqual(out.get(field), request.get(field)))
    check(
      out.getString("kind") == "preview" &&
        out.getBoolean("readOnly") &&
        !out.getBoolean("executionAvailable") &&
        out.getInt("profileChainId") == chain &&
        out.getString("amountAtoms") == amount
    )
    val destinationAsset = asset.getString("assetId")
    check(
      out.getString("inputAssetId") == (if (payout) EARN_PRIVATE_ASSET else destinationAsset) &&
        out.getString("outputAssetId") == (if (payout) destinationAsset else EARN_PRIVATE_ASSET) &&
        out.getInt("inputDecimals") == (if (payout) 6 else asset.getInt("decimals")) &&
        out.getInt("outputDecimals") == (if (payout) asset.getInt("decimals") else 6)
    )
    val fee = out.getJSONObject("feePolicy").getInt("totalBps")
    val route =
      if (payout) asset.getString("feeRoute")
      else
        returnFeeRoute
          ?: when (chain) {
            1 -> "returnUsdc"
            4663 -> "returnRobinhood"
            else -> asset.getString("feeRoute").replaceFirst("payout", "return")
          }
    nativeEarnFeePolicy(out.put("providerFeeBps", fee), "providerFeeBps", route)
    check(
      fee in 0..request.getInt("maxProviderFeeBps") &&
        depositAtoms(out.getString("minimumOutputAtoms"), true) <=
          depositAtoms(out.getString("estimatedOutputAtoms"), true)
    )
    val quoted = out.getLong("quotedAtMs")
    val expires = out.getLong("expiresAtMs")
    check(now() - quoted in -5000L..60000L && expires - quoted in 1..60000L && expires > now())
    earnHash(out.getString("referenceHash"))
    return out
  }
}
