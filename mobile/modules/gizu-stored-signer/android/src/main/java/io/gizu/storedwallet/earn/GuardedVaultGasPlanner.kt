package io.gizu.storedwallet

import org.json.JSONArray
import org.json.JSONObject

/**
 * Uses chain/family-qualified per-call ceilings. The immediate call must simulate from the actual
 * owner at the observed state. Later calls simulate after preceding approvals finalize.
 */
internal class GuardedVaultGasPlanner(
  private val policy: EarnVaultRuntimePolicy,
  private val rpc: TransferRpc,
  private val zeroReset: Boolean,
  private val approvalGas: Long,
  private val vaultGas: Long,
) {
  suspend fun quote(
    d: JSONObject,
    owner: String,
    action: String,
    amount: String,
    minimum: String,
    maximumWei: String,
    reserveWei: String,
    sealedRegistry: String? = null,
  ): GuardedVaultGas {
    check(policy.key.chainId != 8453 && approvalGas in 21000..100000 && vaultGas in 21000..3000000)
    check(action in setOf("deposit", "redeem"))
    val state =
      GuardedVaultRpc(rpc, policy, sealedRegistry = sealedRegistry).load(d, owner, action, amount)
    val needed = depositAtoms(amount, true)
    val allowance = depositAtoms(state.allowanceAtoms)
    val limits = mutableListOf<Long>()
    val vault = d.getString("address")
    val router = policy.routerAddress
    val approvals = guardedApprovalAmounts(allowance, needed, zeroReset)
    val (to, data) =
      if (approvals.isNotEmpty()) {
        limits.addAll(approvals.map { approvalGas })
        (if (action == "deposit") d.getJSONObject("asset").getString("address") else vault) to
          ("0x095ea7b3" + earnAddressWord(router) + earnNumberWord(approvals.first().toString()))
      } else {
        val signature =
          if (action == "deposit") "depositToVault(address,address,uint256,uint256)"
          else "redeem(address,address,uint256,uint256)"
        router to
          (earnEventTopic(signature).take(10) +
            earnAddressWord(vault) +
            earnAddressWord(owner) +
            earnNumberWord(amount) +
            earnNumberWord(minimum))
      }
    limits += vaultGas
    val estimate =
      quantity(
        rpc.call(
          "eth_estimateGas",
          JSONArray()
            .put(
              JSONObject().put("from", owner).put("to", to).put("data", data).put("value", "0x0")
            )
            .put(earnPinnedBlock(state.blockHash)),
        ) as String
      )
    check(estimate.signum() > 0 && estimate <= limits.first().toBigInteger())
    val priority = quantity(rpc.text("eth_maxPriorityFeePerGas"))
    val fee = depositAtoms(state.baseFeeWei) * 2.toBigInteger() + priority
    val cost = fee * limits.sum().toBigInteger()
    check(
      cost.signum() > 0 &&
        cost <= depositAtoms(maximumWei, true) &&
        depositAtoms(state.nativeBalanceWei) >= cost + depositAtoms(reserveWei)
    )
    return GuardedVaultGas(
      state.nonce.toLong(),
      limits,
      fee.toString(),
      priority.toString(),
      cost.toString(),
      reserveWei,
    )
  }
}

internal fun guardedApprovalAmounts(
  allowance: java.math.BigInteger,
  required: java.math.BigInteger,
  zeroReset: Boolean,
): List<java.math.BigInteger> =
  when {
    allowance == required -> emptyList()
    allowance.signum() > 0 && zeroReset -> listOf(java.math.BigInteger.ZERO, required)
    else -> listOf(required)
  }

/**
 * One gas-based review margin for native deposits and withdrawals; execution retains the hard cap.
 */
internal fun guardedEoaGasFeeBudget(rate: java.math.BigInteger, units: Long): java.math.BigInteger {
  val reviewedRate = (rate * 105.toBigInteger() + 99.toBigInteger()) / 100.toBigInteger()
  return reviewedRate * units.toBigInteger()
}

/** Reviewed EOA fee allowance and the retained withdrawal reserve fund the same bootstrap. */
internal fun guardedEoaDepositGasBudget(
  rate: java.math.BigInteger,
  approvalGas: Long,
  vaultGas: Long,
  minimumReserveWei: java.math.BigInteger,
): Pair<java.math.BigInteger, java.math.BigInteger> {
  val units = vaultGas + 2L * approvalGas
  // Headroom is approved once, during review. Execution still quotes its current 2x base
  // rate and must fit this hard budget; it does not apply this margin a second time.
  val maximumFee = guardedEoaGasFeeBudget(rate, units)
  val reserve = (rate * (units + 100000L).toBigInteger()).max(minimumReserveWei)
  return maximumFee to reserve
}
