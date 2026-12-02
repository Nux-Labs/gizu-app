package io.gizu.storedwallet

import javax.crypto.KeyGenerator
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class EarnWithdrawalJournalTest {
  private val hash = "0x" + "a".repeat(64)
  private val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()

  private class File : WalletFile {
    var bytes: ByteArray? = null

    override fun exists() = bytes != null

    override fun read() = bytes!!.copyOf()

    override fun write(bytes: ByteArray) {
      this.bytes = bytes.copyOf()
    }
  }

  private fun proposal(id: String = "withdraw1", returned: String = "return1", tx: String = hash) =
    JSONObject()
      .put("kind", "confidentialWithdrawal")
      .put("operationId", id)
      .put("revision", 1)
      .put("profileChainId", 1)
      .put("cycleIndex", 2)
      .put("recipientIndex", 4)
      .put("returnOperationId", returned)
      .put("returnTransactionHash", tx)
      .put("returnQuoteId", hash)
      .put("returnHistoryId", hash)
      .put("expectedSigner", "0x" + "1".repeat(40))
      .put("expectedRecipient", "0x" + "2".repeat(40))
      .put("creditedAtoms", "999")
      .put("amountAtoms", "999")
      .put("minimumDestinationAtoms", "1")
      .put("deadlineMs", 2000000)

  private fun journal(f: File) = EarnWithdrawalJournal(f, { key }, "wallet", "generation")

  @Test
  fun withdrawalApprovalDigestSurvivesProgressAndBindsApprovedShareAndFeeTerms() {
    val snapshot =
      JSONObject()
        .put("walletId", "w")
        .put("walletGeneration", "g")
        .put("withdrawalId", "op")
        .put("vault", JSONObject())
        .put("descriptor", JSONObject())
        .put("gasAsset", JSONObject())
        .put("amountAtoms", "10")
        .put("minimumPrivateCreditAtoms", "4")
        .put("expiresAtMs", 100L)
        .put("requestKind", "assets")
        .put("portions", org.json.JSONArray().put(JSONObject().put("selectedSharesAtoms", "5")))
    val digest = guardedWithdrawalApprovalDigest(snapshot)
    snapshot.put("revision", 3).put("phase", "returning")
    assertEquals(digest, guardedWithdrawalApprovalDigest(snapshot))
    snapshot.getJSONArray("portions").getJSONObject(0).put("selectedSharesAtoms", "9")
    assertNotEquals(digest, guardedWithdrawalApprovalDigest(snapshot))
  }

  @Test
  fun unknownRedeemReconcilesSavedChildAndReturnsOnlyCanonicalProceeds() =
    kotlinx.coroutines.runBlocking {
      for (chain in listOf(1, 143, 4663, 8453, 42161, 43114)) {
        val f = File()
        val id = "withdrawal_$chain"
        val capacity =
          JSONObject()
            .put("chainId", chain)
            .put("vaultAddress", "v")
            .put("assetAddress", "u")
            .put("recipient", "r")
            .put("privateRecipient", "c")
            .put("assetsAtoms", "100")
            .put("capacitySharesAtoms", "50")
        val portion =
          freezeVaultWithdrawalPortion(capacity, "20", "10", "20", "1", "2")
            .put("minimumPrivateCreditAtoms", "15")
        val ref = JSONObject().put("vaultId", "v$chain")
        journal(f).reserveVaultSelection(JSONObject().put("requestId", "req").put("vault", ref)) {
          JSONObject()
            .put("phase", "review")
            .put("revision", 1)
            .put("vault", ref)
            .put("withdrawalId", id)
            .put("expiresAtMs", 1000L)
            .put("portions", org.json.JSONArray().put(portion))
        }
        val statuses = mutableMapOf<String, String>()
        var redeems = 0
        var returns = 0
        var renewalCount = 0
        var corruptNonce = true
        val signedBytes = mutableMapOf<String, String>()
        val driver =
          object : GuardedWithdrawalChildren {
            override fun status(id: String) = statuses[id] ?: "prepared"

            override suspend fun authorize() {}

            override suspend fun reconcile(id: String) {
              assertEquals("uncertain", statuses[id])
              if (id.endsWith("private-return")) assertEquals("original-signed-7", signedBytes[id])
              statuses[id] = "complete"
            }

            override suspend fun canonicalReceipt(redeemId: String) =
              JSONObject(portion.toString())
                .put("burnedSharesAtoms", "10")
                .put("receivedAssetsAtoms", "22")
                .put("transactionHash", "0x" + "e".repeat(64))

            override suspend fun observeCredit(creditId: String) {
              assertTrue(creditId.endsWith("verify-credit"))
              statuses[creditId] = "complete"
            }

            override suspend fun authenticatedPrivateCredit(
              creditId: String,
              privateRecipient: String,
            ): String {
              assertEquals("c", privateRecipient)
              return "16"
            }

            override fun originalNonce(id: String) = "7"

            override fun currentProposalDigest(id: String) = "0x" + "d".repeat(64)

            override suspend fun renewUnsigned(
              id: String,
              portion: JSONObject,
              exitReceipt: JSONObject?,
            ): GuardedWithdrawalCandidate {
              check(
                id.endsWith("private-return") &&
                  status(id) == "prepared" &&
                  !signedBytes.containsKey(id)
              )
              renewalCount++
              return GuardedWithdrawalCandidate(
                if (corruptNonce) "8" else "7",
                2,
                currentProposalDigest(id),
                2000,
                "0x" + "3".repeat(40),
                "15",
                exitReceipt!!.getString("transactionHash"),
              )
            }

            override fun returnSpend(id: String) = GuardedReturnSpend("21", "1", "2")

            override suspend fun execute(
              id: String,
              portion: JSONObject,
              receiptBudgetAtoms: String?,
              reviewedReturn: GuardedReturnSpend?,
              assertCanSign: suspend () -> Unit,
            ) {
              if (!id.endsWith("verify-credit")) assertCanSign()
              if (id.endsWith("vault-withdraw")) {
                redeems++
                assertNull(receiptBudgetAtoms)
                statuses[id] = "uncertain"
              } else if (id.endsWith("private-return")) {
                returns++
                signedBytes[id] = "original-signed-7"
                statuses[id] = "uncertain"
                throw IllegalStateException("simulated process death after signature")
              } else {
                error("read-only verification must not dispatch execution")
              }
            }
          }
        var clock = 1L
        val engine = EarnVaultWithdrawalV3(now = { clock })
        var row = engine.advanceChildren(journal(f), id, 1, driver)
        clock = 1001L
        row =
          engine.advanceChildren(journal(f), id, row.getInt("revision"), driver, observeOnly = true)
        row =
          engine.advanceChildren(journal(f), id, row.getInt("revision"), driver, observeOnly = true)
        assertEquals("paused", row.getString("phase"))
        assertEquals("approvalRequired", row.getString("pauseReason"))
        assertTrue(
          runCatching {
              engine.advanceChildren(journal(f), id, row.getInt("revision"), driver, resume = true)
            }
            .isFailure
        )
        assertEquals(0, returns)
        corruptNonce = false
        val crash =
          runCatching {
              engine.advanceChildren(
                journal(f),
                id,
                row.getInt("revision"),
                driver,
                resume = true,
                beforeSpend = { review ->
                  val renewed = review.getJSONObject("activeRenewal")
                  assertEquals("7", renewed.getString("nonce"))
                  assertEquals(
                    "22",
                    renewed
                      .getString("transferAtoms")
                      .toLong()
                      .plus(renewed.getString("assetFeeAtoms").toLong())
                      .toString(),
                  )
                },
              )
            }
            .exceptionOrNull()
        assertEquals("simulated process death after signature", crash?.message)
        row = journal(f).vaultSelection(id)
        assertEquals(1000L, row.getLong("expiresAtMs"))
        assertEquals(
          "10",
          row.getJSONArray("portions").getJSONObject(0).getString("selectedSharesAtoms"),
        )
        clock = 2400L
        row =
          engine.advanceChildren(
            journal(f),
            id,
            row.getInt("revision"),
            driver,
            observeOnly = true,
          ) {
            error("must not prompt to reconcile")
          }
        row =
          engine.advanceChildren(
            journal(f),
            id,
            row.getInt("revision"),
            driver,
            observeOnly = true,
          ) {
            error("must not prompt to verify")
          }
        assertEquals("completed", row.getString("phase"))
        assertEquals(1, returns)
        assertEquals(2, renewalCount)
        assertEquals(1, redeems)
      }
    }

  @Test
  fun pendingVaultLookupAndSigningExcludeCancellationAcrossRestart() {
    val f = File()
    val ref = JSONObject().put("vaultId", "same-symbol-vault")
    journal(f).reserveVaultSelection(JSONObject().put("requestId", "test").put("vault", ref)) {
      JSONObject()
        .put("revision", 1)
        .put("phase", "review")
        .put("vault", ref)
        .put("withdrawalId", "w1")
    }
    val changedRevision = JSONObject(ref.toString()).put("registryRevision", "new-release")
    assertThrows(IllegalStateException::class.java) {
      journal(f).reserveVaultSelection(
        JSONObject().put("requestId", "overlap").put("vault", changedRevision)
      ) {
        JSONObject()
          .put("revision", 1)
          .put("phase", "review")
          .put("vault", changedRevision)
          .put("withdrawalId", "w2")
      }
    }
    val found = journal(f).findVaultSelection("same-symbol-vault")
    assertEquals("w1", found!!.getString("withdrawalId"))
    assertNull(journal(f).findVaultSelection("other-vault"))
    journal(f).markVaultProgress("w1", 1, "withdrawing", JSONObject().put("child", "uncertain"))
    val stopped = journal(f).vaultSelection("w1", 1)
    assertEquals("paused", stopped.getString("phase"))
    assertEquals("cancelled", stopped.getString("pauseReason"))
    assertEquals(
      "uncertain",
      journal(f).vaultSelection("w1").getJSONObject("observed").getString("child"),
    )
  }

  @Test
  fun preparedVaultRequestIsFrozenAcrossRestartAndLegacyWrites() {
    val f = File()
    val request = JSONObject().put("requestId", "max_1").put("amountAtoms", "50")
    val first =
      journal(f).reserveVaultSelection(request) { JSONObject().put("selectedSharesAtoms", "20") }
    journal(f).create(proposal(), "body", "nonce", hash, hash)
    val saved = journal(f).reserveVaultSelection(request) { error("must not reprice saved Max") }
    assertEquals(first.toString(), saved.toString())
    assertFalse(String(f.bytes!!).contains("selectedSharesAtoms"))
    assertThrows(IllegalStateException::class.java) {
      journal(f).reserveVaultSelection(request.put("amountAtoms", "99")) { JSONObject() }
    }
  }

  @Test
  fun signedChildIsEncryptedAndRetryOnlyAcrossRestart() {
    val f = File()
    val j = journal(f)
    val op = j.create(proposal(), "private body", "nonce1", hash, hash, "source")
    val id = op.getString("operationId")
    j.saveSigned(id, "withdrawal", 1, "private signature", "review", hash)
    assertFalse(String(f.bytes!!).contains("private signature"))
    val saved = journal(f).get(id)
    assertEquals("private signature", saved.getString("signedData"))
    assertFalse(j.public(saved).toString().contains("private"))
    assertEquals("return1", j.public(saved)["returnOperationId"])
    assertEquals(143L, j.public(saved)["chainId"])
    assertThrows(IllegalStateException::class.java) { j.cancelUnsigned(id, 2) }
  }

  @Test
  fun returnAliasesAndSeenNoncesCannotCreateAnotherPayout() {
    val j = journal(File())
    j.create(proposal(), "body", "nonce1", hash, hash)
    assertThrows(IllegalStateException::class.java) {
      j.create(proposal("withdraw2", "alias"), "body", "nonce2", hash, hash)
    }
    assertThrows(IllegalStateException::class.java) {
      j.create(
        proposal("withdraw2", "return2", "0x" + "b".repeat(64)),
        "body",
        "nonce1",
        hash,
        hash,
      )
    }
    j.create(proposal("withdraw2", "return2", "0x" + "b".repeat(64)), "body", "nonce2", hash, hash)
    assertEquals(2, j.all().size)
  }

  @Test
  fun refreshCannotChangeCycleReturnRecipientOrCredit() {
    val j = journal(File())
    val p = proposal()
    val id = j.create(p, "body", "nonce1", hash, hash, "source").getString("operationId")
    j.cancelUnsigned(id, 1)
    for ((field, value) in
      listOf(
        "cycleIndex" to 3,
        "recipientIndex" to 5,
        "returnOperationId" to "alias",
        "creditedAtoms" to "998",
        "expectedRecipient" to "other",
      )) {
      assertThrows(IllegalStateException::class.java) {
        j.refreshUnsigned(id, 2, JSONObject(p.toString()).put(field, value), "body", "nonce2", hash)
      }
    }
    val fresh = j.refreshUnsigned(id, 2, p, "fresh", "nonce2", hash)
    assertEquals(3, fresh.getInt("revision"))
    assertEquals(2, fresh.getJSONArray("nonceHistory").length())
    assertEquals("withdrawal", j.evidence(id, "withdrawal", 3, 100).leg)
  }

  @Test
  fun existingPrivatePayoutNonceCannotBeReusedForWithdrawal() {
    val f = File()
    var seen = false
    val j =
      EarnWithdrawalJournal(f, { key }, "wallet", "generation") { _, nonce ->
        seen && nonce == "nonce1"
      }
    seen = true
    assertThrows(IllegalStateException::class.java) {
      j.create(proposal(), "body", "nonce1", hash, hash)
    }
    seen = false
    val id = j.create(proposal(), "body", "nonce1", hash, hash).getString("operationId")
    seen = true
    assertThrows(IllegalStateException::class.java) { j.evidence(id, "withdrawal", 1, 100) }
  }
}
