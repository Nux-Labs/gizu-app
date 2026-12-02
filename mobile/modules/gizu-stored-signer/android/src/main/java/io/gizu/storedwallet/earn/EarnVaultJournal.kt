package io.gizu.storedwallet

import android.content.Context
import javax.crypto.SecretKey
import org.json.JSONArray
import org.json.JSONObject

internal fun JSONObject.earnBlocked(): Boolean =
  steps().any { it.has("raw") && it.getString("status") !in terminalSteps } ||
    (!optBoolean("cancelled") &&
      (steps().isEmpty() || steps().any { it.getString("status") == "planned" }))

internal fun earnVaultJournal(context: Context, record: WalletRecord): EarnVaultJournal {
  requireEarnExecutionWallet(record, record.id)
  return guardedVaultJournal(context, record)
}

internal fun guardedVaultJournal(context: Context, record: WalletRecord): EarnVaultJournal {
  check(record.verified && !record.earnRecoveryRequired && record.journalId.isNotBlank())
  return EarnVaultJournal(
    AndroidWalletFile(context, "gizu-earn-vault-${record.journalId}.enc", 4 * 1024 * 1024),
    { checkNotNull(AndroidWalletKeys().existing()) },
    record.id,
    record.journalId,
  )
}

internal fun requireEarnExecutionWallet(record: WalletRecord, walletId: String) {
  check(
    record.id == walletId &&
      record.verified &&
      record.earnChain == 1 &&
      !record.earnRecoveryRequired
  )
}

/**
 * Native-private, authenticated whole-file commit. Deposit and redemption share this nonce lock.
 */
internal class EarnVaultJournal(
  private val file: WalletFile,
  private val key: () -> SecretKey,
  val walletId: String,
  val generation: String,
) {
  companion object {
    private val locks = java.util.concurrent.ConcurrentHashMap<String, Any>()
  }

  private val lock = locks.computeIfAbsent("$walletId:$generation") { Any() }
  private val aad = "gizu-earn-vault:v1:$walletId:$generation".toByteArray()

  private fun read(): JSONArray {
    if (!file.exists()) return JSONArray()
    val clear = CryptoEnvelope.decrypt(key(), file.read(), aad)
    try {
      val root = JSONObject(String(clear, Charsets.UTF_8))
      check(root.getInt("version") == 1 && root.getString("walletId") == walletId)
      return root.getJSONArray("operations").also { check(it.length() <= 100_000) }
    } finally {
      clear.fill(0)
    }
  }

  private fun write(entries: JSONArray) {
    val clear =
      JSONObject()
        .put("version", 1)
        .put("walletId", walletId)
        .put("operations", entries)
        .toString()
        .toByteArray()
    try {
      check(clear.size <= 15 * 1024 * 1024)
      file.write(CryptoEnvelope.encrypt(key(), clear, aad))
    } finally {
      clear.fill(0)
    }
  }

  private fun allRows() = read().objects()

  fun all(): List<JSONObject> =
    synchronized(lock) { allRows().filter { it.optInt("earnContractVersion") != 3 } }

  fun guarded(id: String): JSONObject? =
    synchronized(lock) {
      allRows().singleOrNull {
        it.optInt("earnContractVersion") == 3 && it.getString("operationId") == id
      }
    }

  /**
   * Stores the canonical call sequence returned by the native signer. Re-preparation retains
   * finalized signed steps and the originally reserved nonce for the first remaining call.
   */
  fun prepareGuarded(
    proposal: JSONObject,
    calls: List<JSONObject>,
    reviewHash: String,
    evidence: JSONObject? = null,
  ): JSONObject =
    synchronized(lock) {
      val id = proposal.getString("operationId")
      val kind = proposal.getString("kind")
      check(kind in setOf("vault-withdraw", "private-return", "vault-deposit"))
      val parent = proposal.getString("parentId")
      check(
        parent.matches(Regex("[-a-zA-Z0-9_]{1,128}")) && id.matches(Regex("[-a-zA-Z0-9_:.]{1,128}"))
      )
      check(proposal.getString("walletGeneration") == generation && calls.size in 1..3)
      check(proposal.getInt("chainId") in setOf(1, 143, 4663, 8453, 42161, 43114))
      earnAddressWord(proposal.getString("expectedFrom"))
      earnHash(reviewHash)
      val firstNonce = depositAtoms(calls.first().getString("nonce"))
      for ((offset, call) in calls.withIndex()) {
        check(
          call.keys().asSequence().toSet() ==
            setOf(
              "to",
              "data",
              "nonce",
              "valueWei",
              "gasLimit",
              "maxFeePerGasWei",
              "priorityFeePerGasWei",
            )
        )
        earnAddressWord(call.getString("to"))
        val data = call.getString("data")
        check(
          data.length in 10..131074 && data.length % 2 == 0 && data.matches(Regex("0x[0-9a-fA-F]+"))
        )
        check(
          call.getString("valueWei") == "0" &&
            depositAtoms(call.getString("nonce")) == firstNonce + offset.toBigInteger()
        )
        depositAtoms(call.getString("gasLimit"), true)
        check(
          depositAtoms(call.getString("priorityFeePerGasWei")) <=
            depositAtoms(call.getString("maxFeePerGasWei"), true)
        )
      }
      val entries = allRows()
      val old = entries.singleOrNull { it.getString("operationId") == id }
      val index = entries.indexOf(old)
      val rows = JSONArray(entries)
      val preserved =
        old?.steps()?.takeWhile { it.getString("status") == "finalized" } ?: emptyList()
      if (old != null) {
        check(old.optInt("earnContractVersion") == 3)
        val previous = old.getJSONObject("proposal")
        if (!nativeJsonEqual(previous, proposal)) {
          check(
            kind == "private-return" &&
              old.steps().none { it.has("raw") } &&
              previous.getString("depositAddress") != proposal.getString("depositAddress")
          )
          val renewed =
            JSONObject(proposal.toString())
              .put("depositAddress", previous.getString("depositAddress"))
          check(nativeJsonEqual(previous, renewed))
        }
        val remaining = old.steps().drop(preserved.size)
        if (old.getString("reviewHash") == reviewHash) {
          val original = old.steps().drop(old.getInt("reviewStart"))
          check(
            calls.size == original.size &&
              calls.zip(original).all { (call, saved) ->
                call.keys().asSequence().all { nativeJsonEqual(saved.get(it), call.get(it)) }
              }
          )
          return@synchronized old
        }
        check(
          remaining.isNotEmpty() &&
            remaining.none { it.has("raw") } &&
            remaining.first().getString("nonce") == calls.first().getString("nonce")
        )
      } else {
        check(entries.count(::journalEntryPending) < 256)
        check(
          entries.none {
            it.earnBlocked() &&
              it
                .getJSONObject("proposal")
                .getString("expectedFrom")
                .equals(proposal.getString("expectedFrom"), true)
          }
        )
      }
      val steps = JSONArray(preserved)
      for (call in calls) steps.put(
        JSONObject(call.toString()).put("index", steps.length()).put("status", "planned")
      )
      val row =
        JSONObject()
          .put("earnContractVersion", 3)
          .put("operationId", id)
          .put("walletId", walletId)
          .put("revision", Math.addExact(old?.getInt("revision") ?: 0, 1))
          .put("proposal", JSONObject(proposal.toString()))
          .put("steps", steps)
          .put("reviewHash", reviewHash)
          .put("reviewStart", preserved.size)
          .put("reviewEvidence", evidence)
      if (index >= 0) rows.put(index, row) else rows.put(row)
      write(rows)
      row
    }

  fun saveGuardedCredit(id: String, revision: Int, envelope: String) =
    change(id, revision, true) { op ->
      check(
        op.getJSONObject("proposal").getString("kind") == "private-return" &&
          op.steps().all { it.getString("status") == "finalized" } &&
          envelope.length in 1..180000
      )
      op.put("vaultMinimumReturnEnvelope", envelope)
    }

  fun persistGuardedSignature(
    id: String,
    revision: Int,
    reviewHash: String,
    index: Int,
    raw: String,
    hash: String,
    expiresAtMs: Long? = null,
  ) =
    change(id, revision, true) { row ->
      val step = row.steps()[index]
      check(
        row.getString("reviewHash") == reviewHash &&
          step.getString("status") == "planned" &&
          !step.has("raw")
      )
      check(row.steps().take(index).all { it.getString("status") == "finalized" })
      check(
        raw.startsWith("0x02") &&
          uniffi.gizu_stored_signer_core.earnContractCodeHash(raw) == earnHash(hash)
      )
      step
        .put("raw", raw)
        .put("transactionHash", earnHash(hash))
        .put("status", "unknown")
        .put("signedExpiresAtMs", expiresAtMs)
    }

  fun observeGuarded(
    id: String,
    revision: Int,
    index: Int,
    status: String,
    blockHash: String? = null,
    actualFeeWei: String? = null,
    investment: DepositInvestment? = null,
  ) =
    change(id, revision, true) { row ->
      check(status in setOf("unknown", "pending", "finalized", "reverted"))
      val step = row.steps()[index]
      check(step.has("raw"))
      if (status in terminalSteps) {
        step.put("blockHash", earnHash(checkNotNull(blockHash)))
        step.put("actualFeeWei", depositAtoms(checkNotNull(actualFeeWei)).toString())
      }
      if (investment != null) {
        check(
          investment.transactionHash == step.getString("transactionHash") && status == "finalized"
        )
        step.put("assetsAtoms", investment.assets).put("sharesAtoms", investment.shares)
      }
      step.put("status", status)
    }

  fun get(id: String): JSONObject = all().single { it.getString("operationId") == id }

  fun create(proposal: JSONObject): JSONObject =
    synchronized(lock) {
      val existing = allRows()
      check(
        existing.count(::journalEntryPending) < 256 &&
          existing.none {
            it.earnBlocked() &&
              it
                .getJSONObject("proposal")
                .getString("expectedFrom")
                .equals(proposal.getString("expectedFrom"), true)
          }
      ) {
        "Reconcile prior Earn operation"
      }
      val id = proposal.getString("operationId")
      check(existing.none { it.getString("operationId") == id }) { "Duplicate Earn operation" }
      check(proposal.getString("kind") in setOf("vaultDeposit", "vaultRedeemAll"))
      val op =
        JSONObject()
          .put("operationId", id)
          .put("walletId", walletId)
          .put("revision", 1)
          .put("proposal", JSONObject(proposal.toString()))
          .put("cancelled", false)
          .put("steps", JSONArray())
      write(JSONArray(existing).put(op))
      op
    }

  fun update(id: String, revision: Int, action: (JSONObject) -> Unit): JSONObject =
    change(id, revision, false, action)

  private fun change(
    id: String,
    revision: Int,
    guarded: Boolean,
    action: (JSONObject) -> Unit,
  ): JSONObject =
    synchronized(lock) {
      val entries = read()
      val op =
        (0 until entries.length()).map(entries::getJSONObject).single {
          it.getString("operationId") == id
        }
      check((op.optInt("earnContractVersion") == 3) == guarded)
      check(op.getInt("revision") == revision) { "Stale Earn operation" }
      action(op)
      op.put("revision", Math.addExact(revision, 1))
      write(entries)
      op
    }

  fun prepare(
    id: String,
    revision: Int,
    calls: JSONArray,
    hash: String,
    review: String,
  ): JSONObject =
    update(id, revision) { op ->
      check(
        !op.optBoolean("cancelled") &&
          op.steps().none { it.has("raw") && it.getString("status") !in terminalSteps }
      )
      val old = op.steps().filter { it.has("raw") }
      val steps = JSONArray(old)
      for (i in 0 until calls.length()) steps.put(
        JSONObject(calls.getJSONObject(i).toString())
          .put("index", old.size + i)
          .put("status", "planned")
      )
      op.put("steps", steps).put("reviewHash", hash).put("review", review)
    }

  fun persistSigned(
    id: String,
    revision: Int,
    index: Int,
    raw: String,
    hash: String,
    from: String,
    nonce: String,
    reviewHash: String,
  ): JSONObject =
    update(id, revision) { op ->
      val step = op.steps()[index]
      check(
        !op.optBoolean("cancelled") && step.getString("status") == "planned" && !step.has("raw")
      )
      check(op.getJSONObject("proposal").getString("expectedFrom").equals(from, true))
      check(step.getString("nonce") == nonce && op.getString("reviewHash") == reviewHash)
      check(op.steps().none { it.has("raw") && it.getString("status") !in terminalSteps })
      step.put("raw", raw).put("transactionHash", hash).put("status", "unknown")
    }

  fun public(op: JSONObject): Map<String, Any> {
    val proposal = op.getJSONObject("proposal")
    val steps = op.steps()
    val unresolved = steps.filter { it.has("raw") && it.getString("status") !in terminalSteps }
    val complete = steps.isNotEmpty() && steps.all { it.getString("status") == "finalized" }
    return mapOf(
      "operationId" to op.getString("operationId"),
      "walletId" to walletId,
      "revision" to op.getInt("revision"),
      "kind" to proposal.getString("kind"),
      "from" to proposal.getString("expectedFrom"),
      "cycleIndex" to proposal.optInt("cycleIndex", 0),
      "amountAtoms" to proposal.getString("amountAtoms"),
      "residualShares" to (steps.lastOrNull()?.optString("residualShares", "0") ?: "0"),
      "actualFeeWei" to
        steps
          .filter { it.getString("status") in terminalSteps }
          .fold(java.math.BigInteger.ZERO) { total, step ->
            total + step.optString("actualFeeWei", "0").toBigInteger()
          }
          .toString(),
      "blocked" to op.earnBlocked(),
      "canResume" to
        (unresolved.size == 1 &&
          unresolved.single().getString("status") == "signed" &&
          !unresolved.single().optBoolean("conflict") ||
          unresolved.isEmpty() && !complete && !op.optBoolean("cancelled")),
      "status" to
        when {
          complete ->
            if (proposal.getString("kind") == "vaultDeposit") "invested"
            else if (steps.last().optString("residualShares", "0") == "0") "withdrawn"
            else "residualShares"
          steps.any { it.getString("status") == "reverted" } -> "reverted"
          unresolved.isNotEmpty() -> "pending"
          op.optBoolean("cancelled") -> "cancelled"
          else -> "needsReview"
        },
      "steps" to
        steps.map { step ->
          buildMap<String, Any> {
            put("index", step.getInt("index"))
            put("to", step.getString("to"))
            put("nonce", step.getString("nonce"))
            put("status", step.getString("status"))
            put("nonceConflict", step.optBoolean("conflict"))
            if (step.getString("status") in terminalSteps && step.has("actualFeeWei"))
              put("actualFeeWei", step.getString("actualFeeWei"))
            if (step.has("transactionHash"))
              put("transactionHash", step.getString("transactionHash"))
          }
        },
    ) +
      (if (proposal.has("investmentSlot"))
        mapOf("investmentSlot" to proposal.getInt("investmentSlot"))
      else emptyMap())
  }
}
