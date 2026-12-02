package io.gizu.storedwallet

import org.json.JSONObject

/**
 * Stable provider identity shared by the sealed exit and its subsequent private-return revisions.
 */
internal fun guardedProviderId(parent: String, index: Int): String {
  check(parent.matches(Regex("[-a-zA-Z0-9_]{1,110}")) && index in 0..255)
  return "${parent}_${index}"
}

internal class GuardedVaultGateway(
  private val post: suspend (String) -> String = {
    NativeRpcTransport(EARN_NATIVE_BACKEND.removeSuffix("/native") + "/v3/plan").post(it)
  }
) {
  suspend fun plan(request: JSONObject, descriptor: JSONObject): JSONObject {
    val text = post(request.toString())
    check(text.length <= 1048576)
    val out = JSONObject(text)
    check(
      out.getInt("earnContractVersion") == 3 &&
        !out.optBoolean("recoveryOnly") &&
        out.getString("owner").equals(request.getString("owner"), true) &&
        nativeJsonEqual(out.get("vault"), request.get("vault")) &&
        nativeJsonEqual(out.get("descriptor"), descriptor)
    )
    for (k in listOf("action", "operationId", "revision")) check(
      nativeJsonEqual(out.get(k), request.get(k))
    )
    val deadline = depositAtoms(out.getString("deadline"), true)
    check(
      deadline <= depositAtoms(request.getString("deadline"), true) &&
        deadline > (System.currentTimeMillis() / 1000).toBigInteger()
    )
    return out.put("nativeTlsBodyHash", utf8EarnHash(text))
  }

  suspend fun planRedeem(
    registry: String,
    portion: JSONObject,
    providerId: String,
    revision: Int,
    expiry: Long,
  ): JSONObject {
    val request =
      JSONObject()
        .put("earnContractVersion", 3)
        .put("action", "redeem")
        .put("operationId", providerId)
        .put("revision", revision)
        .put("owner", portion.getString("recipient"))
        .put("vault", portion.get("vault"))
        .put("sealedRegistryJson", registry)
        .put("deadline", (expiry / 1000).toString())
        .put("sharesAtoms", portion.getString("selectedSharesAtoms"))
        .put("minAssetsAtoms", portion.getString("minimumAssetsAtoms"))
    return plan(request, portion.getJSONObject("descriptor")).also {
      check(
        it.getString("sharesAtoms") == request.getString("sharesAtoms") &&
          depositAtoms(it.getString("minAssetsAtoms"), true) >=
            depositAtoms(request.getString("minAssetsAtoms"), true)
      )
      check(it.getString("receiptEnvelope").length in 1..180000)
    }
  }
}
