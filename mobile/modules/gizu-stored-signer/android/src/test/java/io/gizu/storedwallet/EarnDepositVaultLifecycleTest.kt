package io.gizu.storedwallet

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import uniffi.gizu_stored_signer_core.EarnChildEngine

class EarnDepositVaultLifecycleTest {
  private val stages =
    listOf(
      "source-funding",
      "private-credit",
      "private-payout",
      "gas-bootstrap",
      "vault-deposit",
      "verify-shares",
    )

  private val hashes =
    mapOf(
      1 to "cf0672a32885c077bb976cd6134f58dd3e28664c11224f39b9333e7bfee2dd85",
      143 to "f26bc29118e1c623889e5bfb850397514ccedf054eb60ebf0334be3a0d43f349",
      4663 to "b6436b249f0650155c572177b3f0452f82ba6a3d45009e850bc33ec74f8133c3",
      8453 to "4b8a9d72fa6b730e0f17d64c927dd8f6bc4012e4d1e15b0912b0708cba193631",
      42161 to "8394fcb356920ca03f69ab00705c6b1edf4ca08f8a9a55af149f0ab8d21d25b5",
      43114 to "0ef536d4b5081374605355338467152f6ecb9ba4ac0c07f9bb35410b1658290a",
    )

  private suspend fun verifyNativeWithdrawalSelection(
    record: WalletRecord,
    deposits: EarnDepositJournal,
    fixture: JSONObject,
    descriptor: JSONObject,
  ) {
    val pin = "0x" + "a".repeat(64)
    val asset = descriptor.getJSONObject("asset").getString("address")
    var available = 100L
    val policy =
      object : GuardedWithdrawalPolicy {
        override val key = EarnVaultRouteKey.from(descriptor)
        override val routerAddress = "0x" + "e".repeat(40)
        override val supportedAssets = setOf(asset)
        override val vaultRuntimeHashes = setOf(pin)
        override val codeHashes = mapOf(routerAddress to pin, asset to pin)
        override val requiredActions = setOf("withdraw", "private-return", "gas-bootstrap")

        override suspend fun runtimeHash(chainId: Int, address: String) = pin

        override suspend fun checkLifecycleReadiness(descriptor: JSONObject) {}

        override suspend fun capacity(descriptor: JSONObject, recipient: String) =
          Pair(available.toString(), (available * 2).toString())

        override suspend fun quote(capacity: JSONObject, amountAtoms: String) =
          GuardedPortionQuote(
            (amountAtoms.toLong() * 2).toString(),
            amountAtoms,
            "1",
            "2",
            "1",
            1000L,
          )

        override fun children(
          activity: android.app.Activity,
          store: WalletStore,
          snapshot: JSONObject,
        ): GuardedWithdrawalChildren = error("prepare only")
      }
    val engine =
      EarnVaultWithdrawalV3(
        mapOf(policy.key to policy),
        { _, _ ->
          JSONObject()
            .put("descriptor", descriptor)
            .put("policy", fixture.getJSONObject("executionPolicy"))
            .toString()
        },
        now = { 1L },
      )
    val ref = fixture.getJSONObject("vaultRef")
    val file = DepositMemoryFile()
    val key = javax.crypto.KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    fun journal() = EarnWithdrawalJournal(file, { key }, record.id, record.journalId)
    fun request(id: String, amount: JSONObject) =
      JSONObject()
        .put("vault", ref)
        .put("earnContractVersion", 3)
        .put("requestId", id)
        .put("amount", amount)
    val partial = request("part", JSONObject().put("kind", "assets").put("atoms", "10"))
    val saved = engine.prepare(record, deposits.all(), partial, journal())
    assertEquals(
      "20",
      saved.getJSONArray("portions").getJSONObject(0).getString("selectedSharesAtoms"),
    )
    journal().vaultSelection(saved.getString("withdrawalId"), 1)
    val max = request("max", JSONObject().put("kind", "max"))
    val all = engine.prepare(record, deposits.all(), max, journal())
    assertEquals(
      "200",
      all.getJSONArray("portions").getJSONObject(0).getString("selectedSharesAtoms"),
    )
    available = 1000
    val replay = engine.prepare(record, deposits.all(), max, journal())
    assertEquals("100", replay.getString("amountAtoms"))
    journal().vaultSelection(all.getString("withdrawalId"), 1)
    val tooLarge = request("too-large", JSONObject().put("kind", "assets").put("atoms", "1001"))
    assertTrue(
      runCatching { engine.prepare(record, deposits.all(), tooLarge, journal()) }.isFailure
    )
    val dust = request("dust", JSONObject().put("kind", "assets").put("atoms", "1"))
    assertTrue(runCatching { engine.prepare(record, deposits.all(), dust, journal()) }.isFailure)
  }

  @Test
  fun sixChainBudgetsUseExistingGrossTiersAndTelescopingSourceOffsets() {
    for (chain in hashes.keys) for (boundary in listOf(5, 20, 100, 1000)) for (delta in -1..1) {
      val budget = boundary * 1_000_000L + delta
      val plan = chooseEarnDistribution(budget.toString())
      val count = distributionWeights(plan).size
      val tier =
        when {
          budget < 5_000_000 -> 1..1
          budget <= 20_000_000 -> 2..2
          budget <= 100_000_000 -> 2..3
          budget <= 1_000_000_000 -> 3..4
          else -> 4..5
        }
      assertTrue("chain $chain, budget $budget", count in tier)
      val first = budget.toBigInteger() / 3.toBigInteger()
      val second = budget.toBigInteger() - first
      val left = distributionAmounts(plan, first, java.math.BigInteger.ZERO)
      val right = distributionAmounts(JSONObject(plan.toString()), second, first)
      assertEquals(
        distributionAmounts(plan, budget.toBigInteger(), java.math.BigInteger.ZERO),
        left.zip(right, java.math.BigInteger::add),
      )
    }
  }

  @Test
  fun registryEntryCannotSupplyItsOwnRuntimePinOrOpenAnotherVault() = runBlocking {
    val cycle =
      JSONObject(
        checkNotNull(javaClass.getResourceAsStream("/vault-cycle-v3.json")).bufferedReader().use {
          it.readText()
        }
      )
    val ref = cycle.getJSONObject("vaultRef")
    val descriptor = cycle.getJSONObject("descriptor")
    val vault = descriptor.getString("address")
    val router = "0x" + "e".repeat(40)
    val route = EarnVaultRouteKey.from(descriptor)
    val pin = "0x" + "b".repeat(64)
    var runtime = "0x" + "a".repeat(64)
    var reads = 0
    val policy =
      object : EarnVaultDepositPolicy {
        override val key = route
        override val policyId = descriptor.getString("executionPolicyId")
        override val routerAddress = router
        override val supportedAssets = setOf(descriptor.getJSONObject("asset").getString("address"))
        override val vaultRuntimeHashes = setOf(pin)
        override val requiredActions =
          setOf("deposit", "withdraw", "private-payout", "private-return", "gas-bootstrap")
        override val codeHashes = mapOf(router to pin, supportedAssets.single() to pin)

        override suspend fun runtimeHash(chainId: Int, address: String): String {
          assertEquals(8453, chainId)
          reads++
          return runtime
        }

        override fun observer(
          context: android.content.Context,
          store: WalletStore,
          binding: EarnVaultDepositBinding,
        ): EarnVaultChildObserver = error("admission only")

        override suspend fun checkLifecycleReadiness(descriptor: JSONObject) {}

        override suspend fun prepareReview(
          context: android.content.Context,
          read: () -> Unit,
          record: WalletRecord,
          journal: EarnDepositJournal,
          id: String,
        ): JSONObject = error("not reached during admission")
      }
    val entry = JSONObject().put("descriptor", descriptor).put("depositEnabled", true)
    val response =
      JSONObject()
        .put("earnVaultContractVersion", 3)
        .put("registry", JSONObject())
        .put("entries", JSONArray().put(entry))
        .put("executionPolicies", JSONArray().put(cycle.getJSONObject("executionPolicy")))
    suspend fun admit(
      request: JSONObject,
      policies: Map<EarnVaultRouteKey, EarnVaultDepositPolicy>,
    ) =
      EarnDepositPreparer.admitVault(request, policies, { response }) { _, _ ->
        JSONObject()
          .put("descriptor", descriptor)
          .put("policy", cycle.getJSONObject("executionPolicy"))
          .toString()
      }
    assertTrue(runCatching { admit(ref, emptyMap()) }.isFailure)
    assertEquals(0, reads)
    val policies = mapOf(route to policy)
    assertTrue(
      runCatching {
          admit(
            JSONObject(ref.toString()).put("vaultId", ref.getString("vaultId").dropLast(1) + "2"),
            policies,
          )
        }
        .isFailure
    )
    assertEquals(0, reads)
    assertTrue(runCatching { admit(ref, policies) }.isFailure)
    runtime = pin
    assertEquals(policy, admit(ref, policies).policy)
    // A continuation keeps its original saved identity while validating N+1 admission.
    val saved = JSONObject(cycle.toString())
    val savedText = depositCanonical(saved)
    val nextRevision =
      (depositAtoms(ref.getString("registryRevision")) + java.math.BigInteger.ONE).toString()
    response.put("registry", JSONObject().put("body", JSONObject().put("revision", nextRevision)))
    var currentDescriptor = JSONObject(descriptor.toString())
    var currentPolicy = JSONObject(cycle.getJSONObject("executionPolicy").toString())
    suspend fun continueSaved() =
      EarnDepositPreparer.revalidateVault(saved, policies, { response }) { _, reference ->
        val currentRef = JSONObject(reference)
        assertEquals(nextRevision, currentRef.getString("registryRevision"))
        assertEquals(ref.getString("vaultId"), currentRef.getString("vaultId"))
        assertEquals(ref.getString("descriptorHash"), currentRef.getString("descriptorHash"))
        JSONObject().put("descriptor", currentDescriptor).put("policy", currentPolicy).toString()
      }
    assertEquals(policy, continueSaved().policy)
    assertEquals(savedText, depositCanonical(saved))
    if (System.getenv("GIZU_TEST_FIXTURE_JNA") == "1") {
      val signedRegistry =
        JSONObject(
          checkNotNull(javaClass.getResourceAsStream("/review-registry-continuation.json"))
            .bufferedReader()
            .use { it.readText() }
        )
      val signedResponse =
        JSONObject(response.toString()).put("registry", signedRegistry.getJSONObject("unchanged"))
      // The unmodified, authentically signed fixture admits its own saved revision.
      assertEquals(
        policy,
        EarnDepositPreparer.revalidateVault(saved, policies, { signedResponse }).policy,
      )
      val ahead = JSONObject(saved.toString())
      ahead
        .getJSONObject("vaultRef")
        .put("registryRevision", (depositAtoms(nextRevision) + java.math.BigInteger.ONE).toString())
      val original = depositCanonical(ahead)
      assertTrue(
        "Valid signed older manifest must not roll back saved authority",
        runCatching { EarnDepositPreparer.revalidateVault(ahead, policies, { signedResponse }) }
          .isFailure,
      )
      assertEquals(original, depositCanonical(ahead))
    }
    val ahead = JSONObject(saved.toString())
    ahead
      .getJSONObject("vaultRef")
      .put("registryRevision", (depositAtoms(nextRevision) + java.math.BigInteger.ONE).toString())
    assertTrue(
      runCatching {
          EarnDepositPreparer.revalidateVault(ahead, policies, { response }) { _, _ ->
            JSONObject()
              .put("descriptor", currentDescriptor)
              .put("policy", currentPolicy)
              .toString()
          }
        }
        .isFailure
    )
    currentDescriptor.put("shareDecimals", descriptor.getInt("shareDecimals") + 1)
    assertTrue(runCatching { continueSaved() }.isFailure)
    currentDescriptor = JSONObject(descriptor.toString())
    currentPolicy.put("withdrawalReserveAtoms", "999999")
    assertTrue(runCatching { continueSaved() }.isFailure)
    currentPolicy = JSONObject(cycle.getJSONObject("executionPolicy").toString())
    entry.put("depositEnabled", false)
    assertTrue(runCatching { continueSaved() }.isFailure)
    entry.put("depositEnabled", true)
    response.put("entries", JSONArray())
    assertTrue(runCatching { continueSaved() }.isFailure)
    response.put("entries", JSONArray().put(entry))
    assertTrue(
      runCatching {
          EarnDepositPreparer.revalidateVault(saved, policies, { response }) { _, _ ->
            error("Expired or unauthenticated current registry")
          }
        }
        .isFailure
    )
    assertEquals(savedText, depositCanonical(saved))
    val secondVault = "0x" + "3".repeat(40)
    descriptor
      .put("address", secondVault)
      .put("vaultId", "eip155:8453:$secondVault")
      .put("descriptorHash", "0x" + "c".repeat(64))
    val secondRef =
      JSONObject(ref.toString())
        .put("vaultId", descriptor.getString("vaultId"))
        .put("descriptorHash", descriptor.getString("descriptorHash"))
    assertEquals(policy, admit(secondRef, policies).policy)
    val asset = descriptor.getJSONObject("asset")
    val original = asset.getString("address")
    asset.put("address", "0x" + "f".repeat(40))
    assertTrue(runCatching { admit(secondRef, policies) }.isFailure)
    asset.put("address", original)
    entry.put("depositEnabled", false)
    assertTrue(runCatching { admit(secondRef, policies) }.isFailure)
  }

  @Test
  fun storedJourneyRecoversSignatureWithoutRepeatingItAndCompletesFromVerifiedShares() =
    runBlocking {
      for ((chain, hash) in hashes) {
        val fixture =
          JSONObject(
            checkNotNull(javaClass.getResourceAsStream("/vault-cycle-v3.json"))
              .bufferedReader()
              .use { it.readText() }
          )
        val descriptor = fixture.getJSONObject("descriptor")
        val vaultId = "eip155:$chain:" + descriptor.getString("address")
        val generation = DepositFixtures.wallet
        val id = "deposit_fixture_$chain"
        val distribution = chooseEarnDistribution("4999999")
        descriptor.put("chainId", chain).put("vaultId", vaultId).put("descriptorHash", "0x$hash")
        fixture.getJSONObject("vaultRef").put("vaultId", vaultId).put("descriptorHash", "0x$hash")
        fixture.getJSONObject("executionPolicy").put("chainId", chain)
        fixture
          .put("walletGeneration", generation)
          .put("depositJourneyId", id)
          .put("registryBodyHash", "0x" + "a".repeat(64))
          .put("intentId", "earn-v3:$generation:$vaultId:5")
          .put("chainId", chain)
          .put("distributionBudgetAtoms", "4999999")
          .put("distribution", distribution)
          .put("investmentSlot", 0)
          .put("privateAccount", "shared")
          .put("depositFinished", false)
        DepositFixtures.record().use { base ->
          WalletRecord(
              base.id,
              base.credential,
              base.entropy.copyOf(),
              true,
              generation,
              earnChain = chain,
              earnCycleIndex = 5,
              earnCycles = "[$fixture]",
            )
            .use { record ->
              val file = DepositMemoryFile()
              val j = testDepositJournal(file)
              j.loadVaultDraft(record, "sealed-fixture") { _, _ ->
                JSONObject()
                  .put("descriptor", descriptor)
                  .put("policy", fixture.getJSONObject("executionPolicy"))
                  .put("bodyHash", fixture.getString("registryBodyHash"))
                  .toString()
              }
              verifyNativeWithdrawalSelection(record, j, fixture, descriptor)
              val savedStatus = mutableMapOf<String, String>()
              val calls = mutableListOf<String>()
              val children =
                JSONArray(
                  stages.mapIndexed { i, stage ->
                    JSONObject()
                      .put("engine", stage)
                      .put("childId", "step-$i")
                      .put("status", "prepared")
                  }
                )
              val review =
                DistributionDepositFixtures.review(record, listOf("4979999")).put("journeyId", id)
              val perSlot = review.getJSONArray("deposits").getJSONObject(0)
              perSlot.put("assetCostAtoms", "21001")
              perSlot.put("maximumFeeAtoms", "1000000000000000")
              perSlot.put("withdrawalReserveAtoms", "2000000000000000")
              review
                .getJSONObject("deposit")
                .put("assetCostAtoms", "21000")
                .put("maximumFeeAtoms", "1000000000000000")
                .put("withdrawalReserveAtoms", "2000000000000000")
              assertTrue(runCatching { j.sealVaultManifest(id, 1, children, review) }.isFailure)
              perSlot.put("assetCostAtoms", "21000")
              assertTrue(runCatching { j.sealVaultManifest(id, 1, children, review) }.isFailure)
              children.getJSONObject(0).put("childId", "source0")
              children.getJSONObject(4).put("childId", depositChildId(id, 0))
              j.sealVaultManifest(id, 1, children, review)
              assertEquals(
                "21000",
                JSONObject(j.publicSnapshot(id))
                  .getJSONObject("review")
                  .getJSONArray("deposits")
                  .getJSONObject(0)
                  .getString("assetCostAtoms"),
              )
              var released = false
              assertTrue(runCatching { j.cancelUnsignedReview(id) { released = true } }.isFailure)
              assertFalse(released)
              assertEquals("review", j.get(id).getString("phase"))
              val pristineReview = checkNotNull(file.bytes).copyOf()
              var enabled = true
              var expires = 25L
              var activeBinding = EarnVaultDepositBinding.fromRow(j.get(id))
              val driver =
                object : EarnVaultDepositChildDriver {
                  override val boundJourney
                    get() = activeBinding

                  override fun durableStatus(childId: String, engine: EarnChildEngine) =
                    savedStatus[childId] ?: "prepared"

                  override fun verifiedCreditAtoms() = "4990000"

                  override fun verifiedPayouts() = mapOf(0 to "4979999")

                  override fun verifiedInvestments() =
                    mapOf(0 to DepositInvestment("4958999", "70000000", "0x" + "f".repeat(64)))

                  override fun assertFreshExecution(childId: String, engine: EarnChildEngine) {
                    check(enabled && expires > 20L)
                  }

                  override suspend fun execute(childId: String, engine: EarnChildEngine) {
                    calls.add("execute:$childId")
                    savedStatus[childId] =
                      if (engine == EarnChildEngine.SOURCE_FUNDING) "signed" else "complete"
                    if (engine == EarnChildEngine.SOURCE_FUNDING)
                      throw IllegalStateException("host interrupted after durable signature")
                  }

                  override suspend fun reconcile(childId: String, engine: EarnChildEngine) {
                    calls.add("observe:$childId")
                    savedStatus[childId] = "complete"
                  }
                }
              fun coordinator() =
                EarnDepositCoordinator(j, EarnDepositCoordinatorTest.Engines(record))
              activeBinding = activeBinding.copy(cycle = 6)
              assertTrue(
                runCatching { coordinator().advanceVaultJourney(id, driver, driver) }.isFailure
              )
              activeBinding = EarnVaultDepositBinding.fromRow(j.get(id))
              enabled = false
              assertTrue(
                runCatching { coordinator().advanceVaultJourney(id, driver, driver) }.isFailure
              )
              enabled = true
              expires = 20
              assertTrue(
                runCatching { coordinator().advanceVaultJourney(id, driver, driver) }.isFailure
              )
              assertTrue(calls.isEmpty())
              expires = 25
              assertTrue(
                runCatching { coordinator().advanceVaultJourney(id, driver, driver) }.isFailure
              )
              assertEquals(listOf("execute:source0"), calls)
              coordinator().advanceVaultJourney(id, null, driver)
              assertEquals(
                EarnVaultProgress.WAITING_APPROVAL,
                coordinator().advanceVaultJourney(id, null, driver),
              )
              savedStatus["source0"] = "prepared"
              assertTrue(
                runCatching { coordinator().advanceVaultJourney(id, driver, driver) }.isFailure
              )
              savedStatus["source0"] = "complete"
              repeat(5) { coordinator().advanceVaultJourney(id, driver, driver) }
              assertEquals(
                EarnVaultProgress.COMPLETE,
                coordinator().advanceVaultJourney(id, null, driver),
              )
              val snapshot = JSONObject(j.publicSnapshot(id))
              assertEquals("invested", snapshot.getString("phase"))
              assertEquals("70000000", snapshot.getString("sharesAtoms"))
              assertTrue(nativeJsonEqual(distribution, snapshot.getJSONObject("distribution")))
              assertEquals(
                listOf("execute:source0", "observe:source0") +
                  (1..5).map {
                    if (it == 4) "execute:" + depositChildId(id, 0) else "execute:step-$it"
                  },
                calls,
              )
              file.bytes = pristineReview
              savedStatus.clear()
              calls.clear()
              savedStatus["source0"] = "failed"
              assertEquals(
                EarnVaultProgress.RECOVERY_REQUIRED,
                coordinator().advanceVaultJourney(id, driver, driver),
              )
              assertEquals("recoveryRequired", j.publicSnapshot(id)["pauseReason"])
              assertTrue(calls.isEmpty())
            }
        }
      }
    }
}
