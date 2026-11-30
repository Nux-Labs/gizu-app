package io.gizu.storedwallet.swap

import org.junit.Assert.*
import org.junit.Test

class SwapBatchReviewTest {
  private val native =
    "CONFIDENTIAL FUNDING · MAINNET\nSource network 42161\nGross budget 1.500000 USDC including gas\n" +
      "Principal 1.476645 USDC; maximum gas 0.018627 USDC\n" +
      "Private USDC credit at least 1.457926 (quoted 1.472653)\n" +
      "Funds remain in the confidential account 0x97d34BCd38B495B84018f63c12B4E2d0805eD402.\n" +
      "One approval authorizes funding only. Uncertain credit pauses for recovery."

  private fun source(index: Int, of: Int, body: String = native, budget: String = "1.500000") =
    "\nSOURCE $index OF $of\n$body\nCURRENT FUNDING TERMS: these amounts supersede any earlier source estimate above.\n" +
      "Budget $budget USDC; source transfer 1.476645 USDC; fee at most 0.018627 USDC.\n" +
      "Private credit at least 1.457926 USDC. Source deposit 0x2C239d1187D497BF8cB64914687abDf25A8492b6.\n"

  private val pooled =
    "REVIEW FUNDING BATCH · 1 SOURCES\nTotal source debit at most 1.500000 USDC, including funding fees.\n" +
      "One passkey approves the listed source limits and their sequential swap steps for the existing fifteen-minute signing session. A changed quote, interrupted screen or expired approval requires a fresh review. Each source finishes before the next source deposits.\n" +
      "Approved existing private USDC: 0 atoms.\n" +
      "Saved downstream distribution: {\"kind\":\"confidentialPayout\",\"target\":\"0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC\",\"chainId\":4663,\"recipientIndices\":[42],\"weights\":[10000]}\n" +
      "All source credits remain private until every source is confirmed; one private-funded swap then receives a separate native review.\n" +
      source(1, 1)

  @Test
  fun parsesThePooledFundingReviewLosslessly() {
    val review = checkNotNull(SwapBatchReview.parse(pooled))
    assertEquals(pooled, review.text())
    assertEquals(1, review.sourceCount)
    assertEquals("1.500000", review.totalBudget)
    assertEquals("0", review.pool?.existingAtoms)
    val only = review.sources.single()
    assertEquals(42161L, only.fundOnly?.network)
    assertEquals("1.472653", only.fundOnly?.creditQuoted)
    assertEquals("0x2C239d1187D497BF8cB64914687abDf25A8492b6", only.deposit)
    assertTrue(only.estimateMatches)
  }

  @Test
  fun keepsCompletedNoteSeveralSourcesAndChangedEstimates() {
    val text =
      "REVIEW FUNDING BATCH · 3 SOURCES\nTotal source debit at most 4.000000 USDC, including funding fees.\n" +
        "One passkey approves the listed source limits.\n" +
        "1 source(s) already completed; their confirmed private credits remain saved.\n" +
        source(2, 3, budget = "1.400000") +
        source(3, 3, body = "CONFIDENTIAL SWAP · MAINNET\nSomething else\n\nWith a blank line")
    val review = checkNotNull(SwapBatchReview.parse(text))
    assertEquals(text, review.text())
    assertNull(review.pool)
    assertNotNull(review.completed)
    assertFalse(review.sources[0].estimateMatches)
    assertNull(review.sources[1].fundOnly)
  }

  @Test
  fun rejectsAnyTextItCannotRebuild() {
    assertNull(SwapBatchReview.parse("CONFIDENTIAL SWAP · MAINNET\nTarget X"))
    assertNull(SwapBatchReview.parse(pooled.replace("Source deposit", "Deposit")))
    assertNull(SwapBatchReview.parse(pooled + "extra"))
    assertNull(SwapBatchReview.parse(pooled.substringBefore("\nSOURCE") + "\n"))
  }
}
