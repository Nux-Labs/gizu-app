package io.gizu.storedwallet

import org.json.JSONArray
import org.json.JSONObject
import uniffi.gizu_stored_signer_core.earnContractCodeHash

internal fun earnEventTopic(signature: String): String =
  earnContractCodeHash("0x" + signature.toByteArray().joinToString("") { "%02x".format(it) })

private fun topicAddress(topics: JSONArray, index: Int, address: String): Boolean =
  topics.getString(index).equals("0x" + earnAddressWord(address), true)

private fun logWords(log: JSONObject, count: Int): List<java.math.BigInteger> {
  val data = log.getString("data")
  check(Regex("0x[0-9a-fA-F]{${64 * count}}").matches(data))
  return (0 until count).map { data.substring(2 + it * 64, 2 + (it + 1) * 64).toBigInteger(16) }
}

/**
 * Read-only reconciliation, including already-final entries so observed reorgs restore the lock.
 */
internal suspend fun reconcileEarnVaultOperations(
  journal: EarnVaultJournal,
  rpc: TransferRpc,
  eventTopic: (String) -> String = ::earnEventTopic,
) {
  val operations = journal.all()
  if (operations.none { it.steps().any { step -> step.has("raw") } }) return
  check(quantity(rpc.text("eth_chainId")) == java.math.BigInteger.ONE)
  for (op in operations) {
    val before = op.toString()
    val proposal = op.getJSONObject("proposal")
    val owner = proposal.getString("expectedFrom")
    for (step in op.steps()) {
      if (!step.has("raw")) continue
      val hash = step.getString("transactionHash")
      val receipt = rpc.call("eth_getTransactionReceipt", JSONArray().put(hash))
      val tx = rpc.call("eth_getTransactionByHash", JSONArray().put(hash))
      step.put("conflict", false)
      if (tx is JSONObject) requireEarnTransaction(tx, step, owner, hash)
      else check(tx === JSONObject.NULL)
      if (receipt is JSONObject) {
        check(tx is JSONObject)
        check(
          receipt.getString("transactionHash").equals(hash, true) &&
            receipt.getString("from").equals(owner, true) &&
            receipt.getString("to").equals(step.getString("to"), true)
        )
        check(receipt.getString("status") in setOf("0x0", "0x1"))
        val number = receipt.getString("blockNumber")
        val receiptHash = earnHash(receipt.getString("blockHash"))
        val canonical =
          rpc.call("eth_getBlockByNumber", JSONArray().put(number).put(false)) as JSONObject
        val final =
          rpc.call("eth_getBlockByNumber", JSONArray().put("finalized").put(false)) as JSONObject
        if (
          earnHash(canonical.getString("hash")) != receiptHash ||
            quantity(final.getString("number")) < quantity(number)
        )
          step.put("status", "pending")
        else {
          if (receipt.getString("status") == "0x1") {
            requireEarnReceiptSemantics(op, step, receipt, eventTopic)
            if (step.getString("to").equals(ETH_EARN_ROUTER, true)) {
              val balance =
                rpc.call(
                  "eth_call",
                  JSONArray()
                    .put(
                      JSONObject()
                        .put("to", ETH_EARN_VAULT)
                        .put("data", "0x70a08231${earnAddressWord(owner)}")
                    )
                    .put(earnPinnedBlock(receiptHash)),
                ) as String
              val observedShares = earnAbiWord(balance)
              if (proposal.getString("kind") == "vaultRedeemAll")
                step.put("residualShares", observedShares.toString())
              else
                check(
                  observedShares >=
                    op.getString("baselineShares").toBigInteger() +
                      step.getString("settledShares").toBigInteger()
                )
            }
          }
          check(quantity(receipt.getString("gasUsed")) <= step.getString("gasLimit").toBigInteger())
          check(
            quantity(receipt.getString("effectiveGasPrice")) <=
              step.getString("maxFeePerGasWei").toBigInteger()
          )
          step.put(
            "actualFeeWei",
            (quantity(receipt.getString("gasUsed")) *
                quantity(receipt.getString("effectiveGasPrice")))
              .toString(),
          )
          // Recheck the exact receipt block after semantic observations before unlocking.
          val checked =
            rpc.call("eth_getBlockByNumber", JSONArray().put(number).put(false)) as JSONObject
          step.put(
            "status",
            if (earnHash(checked.getString("hash")) == receiptHash) {
              if (receipt.getString("status") == "0x1") "finalized" else "reverted"
            } else "pending",
          )
        }
      } else {
        check(receipt === JSONObject.NULL)
        if (tx is JSONObject) step.put("status", "pending")
        else {
          val latest = quantity(rpc.text("eth_getTransactionCount", owner, "latest"))
          val pending = quantity(rpc.text("eth_getTransactionCount", owner, "pending"))
          check(pending >= latest)
          val nonce = step.getString("nonce").toBigInteger()
          val conflict = latest > nonce || pending > nonce
          step
            .put("conflict", conflict)
            .put(
              "status",
              if (!conflict && latest == nonce && pending == nonce) "signed" else "unknown",
            )
        }
      }
    }
    if (before != op.toString())
      journal.update(op.getString("operationId"), op.getInt("revision")) { target ->
        target.put("steps", op.getJSONArray("steps"))
        if (op.steps().any { it.getString("status") == "reverted" }) target.put("cancelled", true)
      }
  }
}

internal fun requireEarnReceiptSemantics(
  op: JSONObject,
  step: JSONObject,
  receipt: JSONObject,
  topic: (String) -> String = ::earnEventTopic,
) {
  val p = op.getJSONObject("proposal")
  val owner = p.getString("expectedFrom")
  val amount = p.getString("amountAtoms").toBigInteger()
  val logs =
    receipt.getJSONArray("logs").let { rows -> (0 until rows.length()).map(rows::getJSONObject) }
  fun matching(address: String, signature: String) =
    logs.filter { log ->
      log.getString("address").equals(address, true) &&
        log.getJSONArray("topics").optString(0).equals(topic(signature), true)
    }
  if (!step.getString("to").equals(ETH_EARN_ROUTER, true)) {
    val approval =
      matching(step.getString("to"), "Approval(address,address,uint256)").single {
        val t = it.getJSONArray("topics")
        t.length() == 3 && topicAddress(t, 1, owner) && topicAddress(t, 2, ETH_EARN_ROUTER)
      }
    check(logWords(approval, 1).single() == amount)
    return
  }
  if (p.getString("kind") == "vaultDeposit") {
    val deposit =
      matching(ETH_EARN_VAULT, "Deposit(address,address,uint256,uint256)").single {
        val t = it.getJSONArray("topics")
        t.length() == 3 && topicAddress(t, 1, ETH_EARN_ROUTER) && topicAddress(t, 2, owner)
      }
    val words = logWords(deposit, 2)
    check(words[0] == amount && words[1].signum() > 0)
    step.put("settledShares", words[1].toString())
  } else {
    routedWithdrawalProceeds(
      ETH_EARN_VAULT,
      ETH_EARN_USDC,
      ETH_EARN_ROUTER,
      owner,
      amount,
      false,
      ::matching,
    )
  }
}

/**
 * A successful guarded router redemption emits the exact share burn and forwards the same
 * underlying proceeds to the owner. Both legacy and descriptor routes use these semantics.
 */
private fun routedWithdrawalProceeds(
  vault: String,
  asset: String,
  router: String,
  owner: String,
  amount: java.math.BigInteger,
  direct: Boolean,
  matching: (String, String) -> List<JSONObject>,
): java.math.BigInteger {
  val transferred =
    matching(vault, "Transfer(address,address,uint256)").single {
      val t = it.getJSONArray("topics")
      t.length() == 3 && topicAddress(t, 1, owner) && topicAddress(t, 2, "0x" + "0".repeat(40))
    }
  check(logWords(transferred, 1).single() == amount)
  val withdrawal =
    matching(vault, "Withdraw(address,address,address,uint256,uint256)").single {
      val t = it.getJSONArray("topics")
      t.length() == 4 &&
        topicAddress(t, 1, router) &&
        topicAddress(t, 2, if (direct) owner else router) &&
        topicAddress(t, 3, owner)
    }
  val words = logWords(withdrawal, 2)
  check(words[1] == amount)
  // Legacy router forwards its receipt; the descriptor router designates the owner as receiver.
  val payout =
    matching(asset, "Transfer(address,address,uint256)").single {
      val t = it.getJSONArray("topics")
      t.length() == 3 &&
        topicAddress(t, 1, if (direct) vault else router) &&
        topicAddress(t, 2, owner)
    }
  check(logWords(payout, 1).single() == words[0])
  return words[0]
}

internal fun guardedWithdrawalLogEvidence(
  portion: JSONObject,
  receipt: JSONObject,
  topic: (String) -> String = ::earnEventTopic,
): JSONObject {
  val logs = receipt.getJSONArray("logs").objects()
  val proceeds =
    routedWithdrawalProceeds(
      portion.getString("vaultAddress"),
      portion.getString("assetAddress"),
      portion.getString("router"),
      portion.getString("recipient"),
      depositAtoms(portion.getString("selectedSharesAtoms"), true),
      true,
    ) { address, sig ->
      logs
        .filter {
          it.getString("address").equals(address, true) &&
            it.getJSONArray("topics").optString(0).equals(topic(sig), true)
        }
        .also {
          if (
            address.equals(portion.getString("assetAddress"), true) || sig.startsWith("Withdraw(")
          )
            check(it.size == 1)
        }
    }
  val result = JSONObject()
  for (field in listOf("chainId", "recipient", "vaultAddress", "assetAddress")) result.put(
    field,
    portion.get(field),
  )
  return result
    .put("burnedSharesAtoms", portion.getString("selectedSharesAtoms"))
    .put("receivedAssetsAtoms", proceeds.toString())
}

internal suspend fun guardedWithdrawalReceipt(
  rpc: TransferRpc,
  portion: JSONObject,
  signedStep: JSONObject,
): JSONObject {
  val chain = portion.getLong("chainId").toBigInteger()
  check(quantity(rpc.text("eth_chainId")) == chain)
  val txHash = earnHash(signedStep.getString("transactionHash"))
  val owner = portion.getString("recipient")
  check(signedStep.getString("to").equals(portion.getString("router"), true))
  val tx = rpc.call("eth_getTransactionByHash", JSONArray().put(txHash)) as JSONObject
  requireEarnTransaction(tx, signedStep, owner, txHash)
  val receipt = rpc.call("eth_getTransactionReceipt", JSONArray().put(txHash)) as JSONObject
  check(
    receipt.getString("status") == "0x1" &&
      receipt.getString("transactionHash").equals(txHash, true) &&
      receipt.getString("from").equals(owner, true) &&
      receipt.getString("to").equals(portion.getString("router"), true)
  )
  val block = receipt.getString("blockNumber")
  val hash = earnHash(receipt.getString("blockHash"))
  val canonical = rpc.call("eth_getBlockByNumber", JSONArray().put(block).put(false)) as JSONObject
  val finalized =
    rpc.call("eth_getBlockByNumber", JSONArray().put("finalized").put(false)) as JSONObject
  check(
    quantity(canonical.getString("number")) == quantity(block) &&
      earnHash(canonical.getString("hash")) == hash &&
      quantity(finalized.getString("number")) >= quantity(block)
  )
  return guardedWithdrawalLogEvidence(portion, receipt)
    .put("transactionHash", txHash)
    .put("blockHash", hash)
}

/** Verifies the result of the exact locally-reconstructed approved call. */
internal fun requireGuardedReceiptSemantics(
  p: JSONObject,
  step: JSONObject,
  receipt: JSONObject,
): DepositInvestment? {
  val owner = p.getString("expectedFrom")
  val data = step.getString("data")
  val token = step.getString("to")
  val logs = receipt.getJSONArray("logs").objects()
  check(logs.size <= 512)
  fun matching(address: String, sig: String) =
    logs.filter {
      it.getString("address").equals(address, true) &&
        it.getJSONArray("topics").optString(0).equals(earnEventTopic(sig), true)
    }
  if (data.startsWith("0x095ea7b3")) {
    val spender = p.getString("router")
    val allowance =
      when (p.getString("kind")) {
        "vault-withdraw" -> p.getString("selectedSharesAtoms")
        "vault-deposit" -> p.getString("amountAtoms")
        else -> error("Unexpected allowance")
      }
    val expectedToken =
      if (p.getString("kind") == "vault-withdraw") p.getString("vaultAddress")
      else p.getString("assetAddress")
    check(
      token.equals(expectedToken, true) &&
        data.length == 138 &&
        data.substring(10, 74) == earnAddressWord(spender)
    )
    val amount = data.takeLast(64).toBigInteger(16)
    check(amount.signum() == 0 || amount == depositAtoms(allowance, true))
    val log =
      matching(token, "Approval(address,address,uint256)").single {
        val t = it.getJSONArray("topics")
        t.length() == 3 && topicAddress(t, 1, owner) && topicAddress(t, 2, spender)
      }
    check(logWords(log, 1).single() == amount)
    return null
  }
  when (p.getString("kind")) {
    "private-return" -> {
      val recipient = p.getString("depositAddress")
      val amount = p.getString("amountAtoms")
      check(
        token.equals(p.getString("assetAddress"), true) &&
          data == "0xa9059cbb" + earnAddressWord(recipient) + earnNumberWord(amount)
      )
      val paid = matching(token, "Transfer(address,address,uint256)").single()
      val topics = paid.getJSONArray("topics")
      check(
        topics.length() == 3 &&
          topicAddress(topics, 1, owner) &&
          topicAddress(topics, 2, recipient) &&
          logWords(paid, 1).single() == depositAtoms(amount, true)
      )
    }
    "vault-withdraw" -> {
      check(token.equals(p.getString("router"), true))
      vaultReceiptReturnBudget(p, guardedWithdrawalLogEvidence(p, receipt))
    }
    "vault-deposit" -> {
      check(token.equals(p.getString("router"), true))
      val minted =
        matching(p.getString("vaultAddress"), "Deposit(address,address,uint256,uint256)").single()
      val t = minted.getJSONArray("topics")
      val words = logWords(minted, 2)
      check(
        t.length() == 3 &&
          topicAddress(t, 1, token) &&
          topicAddress(t, 2, owner) &&
          words[0] == depositAtoms(p.getString("amountAtoms"), true) &&
          words[1] >= depositAtoms(p.getString("minimumSharesAtoms"), true)
      )
      val shares =
        matching(p.getString("vaultAddress"), "Transfer(address,address,uint256)").single {
          val topics = it.getJSONArray("topics")
          topics.length() == 3 &&
            topicAddress(topics, 1, "0x" + "0".repeat(40)) &&
            topicAddress(topics, 2, owner)
        }
      check(logWords(shares, 1).single() == words[1])
      return DepositInvestment(
        words[0].toString(),
        words[1].toString(),
        earnHash(receipt.getString("transactionHash")),
      )
    }
    else -> error("Unsupported guarded operation")
  }
  return null
}
