package io.gizu.storedwallet.swap

import io.gizu.storedwallet.AndroidWalletFile
import io.gizu.storedwallet.FundingReservations
import io.gizu.storedwallet.PRIVATE_USDC_ASSET
import io.gizu.storedwallet.PagedWalletFile
import io.gizu.storedwallet.WalletFile
import io.gizu.storedwallet.fundingNetwork
import io.gizu.storedwallet.fundingSourceId
import io.gizu.storedwallet.refundedFundingSource
import javax.crypto.KeyGenerator
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import sun.misc.Unsafe
import uniffi.gizu_stored_signer_core.SwapOperation

/** Restored-state persistence regression: executes the real scope-loss/persist retirement path. */
class RefundFundingRestartTest {
  private class MemoryFile : WalletFile {
    private var bytes: ByteArray? = null

    override fun exists() = bytes != null

    override fun read() = checkNotNull(bytes).copyOf()

    override fun write(bytes: ByteArray) {
      this.bytes = bytes.copyOf()
    }
  }

  // SwapStore has Android-only construction. Substitute its file/key boundary, retaining real
  // encrypted save/load, native state, batch validation and reservation transitions in this test.
  private val unsafe =
    Unsafe::class.java.getDeclaredField("theUnsafe").let {
      it.isAccessible = true
      it.get(null) as Unsafe
    }

  private fun set(target: Any, field: String, value: Any) {
    target.javaClass.getDeclaredField(field).apply { isAccessible = true }.set(target, value)
  }

  private fun call(target: Any, method: String, vararg arguments: Any): Any? {
    val found =
      target.javaClass.declaredMethods.single {
        it.name == method && it.parameterCount == arguments.size
      }
    found.isAccessible = true
    return try {
      found.invoke(target, *arguments)
    } catch (error: java.lang.reflect.InvocationTargetException) {
      throw error.targetException
    }
  }

  private fun fixtureState(name: String): String =
    javaClass.classLoader!!.getResourceAsStream("$name.json")!!.bufferedReader().use {
      it.readText()
    }

  private fun signedState(
    refunded: Boolean = true,
    fixture: String = "base-private-avalanche-synthetic-signed",
  ): String {
    val raw = fixtureState(fixture)
    return JSONObject(raw)
      .apply {
        if (refunded) {
          put("step", JSONObject().put("step", "credit"))
          put("paused", "FUNDING_REFUNDED")
          getJSONObject("data").put("fundingRefunded", true).put("available", "0x0")
        }
      }
      .toString()
  }

  private inner class Fixture(
    raw: String,
    alreadyCompleted: Boolean,
    singleChild: Boolean = false,
  ) : AutoCloseable {
    val original = JSONObject(raw)
    val owner = original.getString("source")
    val id = original.getString("id")
    val sourceChain = original.getJSONObject("plan").optInt("sourceChainId", 143)
    val sourceBudget =
      original.getJSONObject("data").getString("budget").let {
        if (it.startsWith("0x")) it.removePrefix("0x").toLong(16).toString() else it
      }
    private val earlierChain = if (sourceChain == 143) 43114 else 143
    private val earlierBudget = if (sourceChain == 143) "10000000" else "2000000"
    private val earlierCredit = if (sourceChain == 143) "8976577" else "1996980"
    val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    val ledger = FundingReservations(MemoryFile(), { key }, "wallet", "generation") { 0L }
    val saved = unsafe.allocateInstance(SwapStore::class.java) as SwapStore
    val engine = unsafe.allocateInstance(SwapEngine::class.java) as SwapEngine
    val batch: SwapFundingBatch

    init {
      fun child(chain: Int, id: String, budget: String, state: String, status: String) =
        JSONObject()
          .put("operationId", id)
          .put("sourceIndex", 1)
          .put("sourceChainId", chain)
          .put("sourceId", fundingSourceId(chain, owner))
          .put("token", fundingNetwork(chain).token)
          .put("fundingAddress", owner)
          .put("budgetAtoms", budget)
          .put("state", state)
          .put("status", status)
      val operation = SwapOperation.restore(raw, "https://api.gizu.io")
      val earlierRaw =
        fixtureState(
          if (sourceChain == 143) "base-private-avalanche-synthetic-completed"
          else "base-private-fund-only-complete"
        )
      val earlier = SwapOperation.restore(earlierRaw, "https://api.gizu.io")
      val futurePlan =
        JSONObject()
          .put("kind", "confidentialFunding")
          .put("sourceIndex", 1)
          .put("sourceChainId", 8453)
          .put("amountAtoms", "5000000")
          .put("target", original.getJSONObject("plan").getString("target"))
          .put("chainId", 4663)
          .put("recipientIndices", JSONArray())
      val future =
        SwapOperation.start(
          futurePlan.toString(),
          ByteArray(32) { 7 },
          "https://api.gizu.io",
          1790300000000uL,
        )
      assertEquals(owner, JSONObject(future.exportState()).getString("source"))
      val earlierId = earlier.operationId()
      val futureId = future.operationId()
      var children =
        JSONArray()
          .put(
            child(
                earlierChain,
                earlierId,
                earlierBudget,
                earlier.exportState(),
                earlier.publicStatus(),
              )
              .put("creditedAtoms", earlierCredit)
          )
          .put(
            child(sourceChain, id, sourceBudget, operation.exportState(), operation.publicStatus())
              .put("originObservationInvalidated", true)
          )
          .put(child(8453, futureId, "5000000", future.exportState(), future.publicStatus()))
      earlier.close()
      future.close()
      if (singleChild) children = JSONArray().put(children.getJSONObject(1))
      batch =
        SwapFundingBatch.createPooled(
          JSONObject()
            .put("fundingBatchId", "refund_restart")
            .put("fundingBatchSize", children.length()),
          children,
          JSONObject()
            .put("walletId", "wallet")
            .put("generation", "generation")
            .put("confidentialAccount", original.getString("confidential"))
            .put("privateAsset", PRIVATE_USDC_ASSET)
            .put(
              "originalBudgetAtoms",
              (sourceBudget.toLong() +
                  if (singleChild) 2000000L else earlierBudget.toLong() + 7000000L)
                .toString(),
            )
            .put("approvedExistingPrivateAtoms", "2000000")
            .put(
              "savedPlan",
              JSONObject()
                .put("kind", "confidentialPayout")
                .put("target", original.getJSONObject("plan").getString("target"))
                .put("chainId", 4663)
                .put("recipientIndices", JSONArray(listOf(3, 4, 5))),
            ),
        )
      batch.json.put("currentIndex", if (singleChild) 0 else 1)
      val selected = JSONArray()
      for ((chain, budget) in
        if (singleChild) listOf(sourceChain to sourceBudget)
        else
          listOf(earlierChain to earlierBudget, sourceChain to sourceBudget, 8453 to "5000000")) {
        selected.put(
          JSONObject()
            .put("sourceIndex", 1)
            .put("sourceChainId", chain)
            .put("token", fundingNetwork(chain).token)
            .put("address", owner)
            .put("budgetAtoms", budget)
            .put("balanceAtoms", budget)
        )
      }
      ledger.reserveBatch(batch.id, "swap", 0, selected)
      if (!singleChild) ledger.bind(batch.id, owner, earlierId, earlierBudget, earlierChain)
      ledger.bind(batch.id, owner, id, sourceBudget, sourceChain)
      if (!singleChild) {
        ledger.bind(batch.id, owner, futureId, "5000000", 8453)
        ledger.markSigned(earlierId)
        ledger.complete(earlierId)
      }
      ledger.markSigned(id)
      if (alreadyCompleted) ledger.complete(id)
      ledger.reserveOperation("unrelated", "swap", 0, owner, 1, "9000000", "9000000", 42161)
      ledger.markSigned("unrelated")
      val pages = mutableMapOf<String, MemoryFile>()
      val file = unsafe.allocateInstance(AndroidWalletFile::class.java) as AndroidWalletFile
      set(file, "lock", Any())
      set(file, "delegate", PagedWalletFile(MemoryFile(), { pages.getOrPut(it) { MemoryFile() } }))
      set(saved, "portfolio", SwapPortfolioStore("wallet", MemoryFile(), { key }, "generation"))
      set(saved, "file", file)
      set(saved, "key", { key })
      set(saved, "walletId", "wallet")
      set(saved, "aad", "gizu-swap:v1:wallet:generation".toByteArray())
      set(engine, "saved", saved)
      set(engine, "gateway", "https://api.gizu.io")
      set(engine, "fundingAddress", owner)
      set(engine, "operation", operation)
      set(engine, "batch", batch)
      set(engine, "reservations", ledger)
      saved.save(batch.id, operation.exportState(), owner, batch.json)
    }

    fun assertRetired() {
      val restored = checkNotNull(saved.load())
      val durable = SwapFundingBatch.restore(restored.getJSONObject("fundingBatch"))
      assertTrue(durable.cancelled)
      assertFalse(engine.hasFundingBatch)
      assertFalse(durable.pending)
      assertFalse(durable.needsExecution)
      assertEquals(batch.currentIndex, durable.currentIndex)
      if (durable.fundingSize > 1)
        assertEquals(
          earlierCredit,
          durable.json.getJSONArray("children").getJSONObject(0).getString("creditedAtoms"),
        )
      assertEquals("2000000", durable.json.getString("approvedExistingPrivateAtoms"))
      assertEquals("0", ledger.reservedAtoms(owner, sourceChain))
      assertEquals("0", ledger.reservedAtoms(owner, 8453))
      assertEquals("9000000", ledger.reservedAtoms(owner, 42161))
      assertEquals(
        "$sourceChain:${fundingNetwork(sourceChain).token}:$owner",
        durable.current.getString("sourceId"),
      )
      val state = JSONObject(restored.getString("state"))
      for (field in
        listOf("signedOperation", "preparedPermit", "permitState", "privateBaseline").filter {
          original.getJSONObject("data").has(it)
        }) {
        assertEquals(
          original.getJSONObject("data").get(field).toString(),
          state.getJSONObject("data").get(field).toString(),
        )
      }
      SwapOperation.restore(restored.getString("state"), "https://api.gizu.io").use {
        assertEquals(false, call(engine, "needsResume", restored, it))
      }
    }

    override fun close() {
      engine.close()
    }
  }

  @Test
  fun scopeLossAfterRefundImportRetiresBatchWithoutRemarkingCompletedReservation() {
    Fixture(signedState(), alreadyCompleted = true).use { fixture ->
      call(fixture.engine, "dropScopeKeys")
      fixture.assertRetired()
      // A repeated persist after restart remains idempotent and preserves the signed payload.
      call(fixture.engine, "persist")
      fixture.assertRetired()
    }
  }

  @Test
  fun monadRefundRetiresOnlyItsOwnSourceChain() {
    Fixture(signedState(fixture = "base-private-fund-only-complete"), alreadyCompleted = true)
      .use { fixture ->
        call(fixture.engine, "dropScopeKeys")
        fixture.assertRetired()
      }
  }

  @Test
  fun cancelReusesRefundRetirementAndPreservesSavedSource() {
    Fixture(signedState(), alreadyCompleted = true, singleChild = true).use { fixture ->
      fixture.engine.cancel()
      fixture.assertRetired()
    }
  }

  @Test
  fun legacyFullBalanceRefundUsesItsSignedBudgetWithoutAPlanAmount() {
    val raw = JSONObject(signedState(fixture = "base-private-fund-only-complete"))
    raw
      .getJSONObject("plan")
      .put("kind", "confidentialSwap")
      .put("amountAtoms", JSONObject.NULL)
      .remove("sourceChainId")
    Fixture(raw.toString(), alreadyCompleted = true, singleChild = true).use { fixture ->
      call(fixture.engine, "dropScopeKeys")
      fixture.assertRetired()
    }
  }

  @Test
  fun revertedSourceUsesTheSameRetirementAndDoesNotResumeItsCancelledBatch() {
    Fixture(
        signedState(refunded = false, fixture = "base-private-avalanche-synthetic-reverted"),
        alreadyCompleted = true,
      )
      .use { fixture ->
        call(fixture.engine, "dropScopeKeys")
        fixture.assertRetired()
      }
  }

  @Test
  fun pendingOrFailedSignedFundingRetainsItsStickySourceLock() {
    for (pause in listOf(null, "FUNDING_FAILED")) {
      val raw =
        JSONObject(signedState(refunded = false)).put("paused", pause ?: JSONObject.NULL).toString()
      Fixture(raw, alreadyCompleted = false).use { fixture ->
        SwapOperation.restore(raw, "https://api.gizu.io").use { operation ->
          operation.cancel()
          assertFalse(
            refundedFundingSource(
              JSONObject(operation.exportState()),
              JSONObject(operation.publicStatus()),
            )
          )
        }
        assertTrue(fixture.engine.hasFundingBatch)
        assertEquals("10000000", fixture.ledger.reservedAtoms(fixture.owner, 43114))
        assertThrows(IllegalStateException::class.java) {
          fixture.ledger.cancelUnsigned(fixture.id)
        }
      }
    }
  }
}
