package io.gizu.storedwallet

import java.math.BigInteger
import javax.crypto.SecretKey
import org.json.JSONArray
import org.json.JSONObject
import uniffi.gizu_stored_signer_core.SwapOperation

/** Generation-bound evidence. No Swap or funding executor opens this file. */
internal class IosSwapArchive(
  val file: WalletFile,
  private val key: SecretKey,
  record: WalletRecord,
) {
  private val aad = "gizu-ios-swap-archive:v1:${record.id}:${record.journalId}".toByteArray()

  fun save(snapshot: ByteArray) = file.write(CryptoEnvelope.encrypt(key, snapshot, aad))

  fun read(): ByteArray = CryptoEnvelope.decrypt(key, file.read(), aad)
}

internal object IosSwapRecovery {
  private fun atoms(value: String): BigInteger {
    require(value.matches(Regex("0|[1-9][0-9]{0,19}")))
    return value.toULong().toString().toBigInteger()
  }

  /** Only expose a parent-level phase. Keep signed state and reservations native. */
  fun phase(history: JSONArray, wallet: String, revision: Long): String? {
    require(history.length() <= 32768)
    val rows = history.objects()
    val swaps = rows.filter { it.getString("domain") == "gizu-swap" }
    if (
      swaps.none {
        runCatching { JSONObject(it.getString("data")).optInt("version") == 2 }.getOrDefault(false)
      }
    )
      return null
    val swapRow = swaps.single()
    fun bound(row: JSONObject): JSONObject {
      val domain = row.getString("domain")
      require(
        row.getString("generation") == wallet && row.getString("name") == "$domain-$wallet.enc"
      )
      require(row.getLong("snapshotRevision") == revision)
      return JSONObject(row.getString("data")).also {
        require(it.getInt("version") == 2 && it.getString("walletId") == wallet)
      }
    }
    val root = bound(swapRow)
    val batch = root.getJSONObject("batch")
    val parent = batch.getString("operationId")
    require(batch.getInt("version") == 2 && batch.getString("generation") == wallet)
    require(
      parent.length in 1..128 && parent.isNotBlank() && parent == root.getString("operationId")
    )
    val sources = batch.getJSONArray("sources").objects()
    require(sources.size <= 128)
    val byId = sources.associateBy { it.getString("sourceId") }
    require(byId.size == sources.size)
    val active = root.getString("state")
    var budget = atoms(batch.getString("approvedExistingPrivateAtoms"))
    var funded = budget
    var unsettled = false
    val target = batch.getString("target")
    val chain = batch.getLong("chainId")
    require(chain in listOf(4663L, 8453L))
    val recipients = batch.getJSONArray("recipientIndices")
    val weights = batch.getJSONArray("weights")
    require(recipients.length() in 1..5 && recipients.length() == weights.length())
    val indices = (0 until recipients.length()).map(recipients::getLong)
    require(indices.distinct().size == indices.size && indices.all { it in 3L..0xffffffffL })
    val allocation = (0 until weights.length()).map(weights::getLong)
    require(allocation.all { it in 0..10000 } && allocation.sum() == 10000L)
    val operations = mutableSetOf<String>()
    for (source in sources) {
      val amount = atoms(source.getString("budgetAtoms"))
      require(amount.signum() > 0)
      budget += amount
      val network = fundingNetwork(source.getInt("sourceChainId"))
      require(network.chainId == 143 || source.getLong("sourceIndex") == 1L)
      require(network.token == source.getString("token"))
      if (!source.isNull("state")) {
        val encoded = source.getString("state")
        val state = JSONObject(encoded)
        val plan = state.getJSONObject("plan")
        require(
          plan.getString("kind") == "confidentialFunding" &&
            plan.getInt("sourceChainId") == network.chainId
        )
        require(plan.getLong("chainId") == chain && target.equals(plan.getString("target"), true))
        require(
          plan.getLong("sourceIndex") == source.getLong("sourceIndex") &&
            plan.getString("amountAtoms") == amount.toString()
        )
        require(state.getString("source").equals(source.getString("address"), true))
        SwapOperation.restore(encoded, "https://api.gizu.io").use { op ->
          require(
            op.operationId() == source.getString("operationId") && operations.add(op.operationId())
          )
          if (!source.isNull("creditedAtoms")) {
            val data = state.getJSONObject("data")
            require(
              data.getString("creditBasis") == "authenticated_balance_delta" &&
                data.getBoolean("fundingRouteConfirmed") &&
                !data.isNull("privateBaseline") &&
                !data.isNull("signedOperation")
            )
            val credit = atoms(source.getString("creditedAtoms"))
            val status = JSONObject(op.publicStatus())
            require(!unsettled && credit.signum() > 0 && credit <= amount)
            require(
              status.getString("phase") == "COMPLETE" &&
                status.getString("creditedAtoms") == credit.toString()
            )
            funded += credit
          }
        }
      } else require(source.isNull("operationId") && source.isNull("creditedAtoms"))
      unsettled = unsettled || source.isNull("creditedAtoms")
    }
    require(budget == atoms(batch.getString("budgetAtoms")) && budget.signum() > 0)
    val ledgers = rows.filter { it.getString("domain") == "gizu-funding-reservations" }
    require(ledgers.size <= 1)
    for (row in ledgers) {
      val ledger = bound(row)
      require(ledger.getString("generation") == wallet)
      val entries = ledger.getJSONArray("entries").objects()
      require(entries.size <= 256)
      val identities = mutableSetOf<Pair<String, String>>()
      for (entry in entries) {
        val owner = entry.getString("parentId")
        val id = entry.getString("sourceId")
        require(identities.add(owner to id))
        if (owner != parent)
          continue // Other operations' reservations remain in the exact snapshot.
        val source = byId.getValue(id)
        for (field in listOf("sourceChainId", "token", "budgetAtoms")) require(
          entry.get(field) == source.get(field)
        )
        require(entry.getString("owner").equals(source.getString("address"), true))
        if (!entry.isNull("operationId"))
          require(entry.getString("operationId") == source.getString("operationId"))
      }
    }
    val phase =
      if (!batch.isNull("downstreamState")) {
        require(!unsettled && active == batch.getString("downstreamState"))
        val plan = JSONObject(active).getJSONObject("plan")
        require(plan.getString("kind") == "confidentialPayout" && plan.getLong("chainId") == chain)
        require(
          target.equals(plan.getString("target"), true) &&
            plan.getString("amountAtoms") == funded.toString()
        )
        require(batch.getString("fundedAtoms") == funded.toString())
        for (field in listOf("weights", "recipientIndices")) require(
          plan.getJSONArray(field).toString() == batch.getJSONArray(field).toString()
        )
        SwapOperation.restore(active, "https://api.gizu.io").use {
          JSONObject(it.publicStatus()).getString("phase")
        }
      } else {
        require(sources.any { it.optString("state") == active })
        "FUNDING"
      }
    if (!batch.isNull("terminal")) {
      val terminal = batch.getString("terminal")
      require(terminal == "CANCELLED" || terminal == "COMPLETE" && phase == "COMPLETE")
      return terminal
    }
    return if (batch.getBoolean("paused")) "PAUSED" else phase
  }
}
