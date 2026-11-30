package io.gizu.storedwallet.swap

/**
 * The funding-batch review text (built by [SwapEngine]) split into typed fields so the screen can
 * lay it out. Presentation only: the passkey stays bound to the exact text, so [parse] accepts a
 * text only when [text] rebuilds it byte for byte. Anything else returns null and the screen falls
 * back to showing the raw paragraphs. Nothing can be dropped or reworded on the way.
 */
internal data class SwapBatchReview(
  val heading: String,
  val sourceCount: Int,
  val totalBudget: String,
  val authorization: String,
  val completed: String?,
  val pool: Pool?,
  val sources: List<Source>,
) {
  /** Present only for a pooled (version 2) batch: one private-funded swap follows the funding. */
  data class Pool(val existingAtoms: String, val savedPlan: String, val note: String)

  data class Source(
    val index: Int,
    val of: Int,
    /** The per-source native review; [fundOnly] holds its fields when it is the funding form. */
    val native: String,
    val fundOnly: FundOnly?,
    val budget: String,
    val transfer: String,
    val fee: String,
    val creditMin: String,
    val deposit: String,
  ) {
    /** The estimate in [native] matches the current terms, so showing it again adds nothing. */
    val estimateMatches: Boolean
      get() =
        fundOnly != null &&
          fundOnly.grossBudget == budget &&
          fundOnly.principal == transfer &&
          fundOnly.maxGas == fee &&
          fundOnly.creditMin == creditMin
  }

  data class FundOnly(
    val heading: String,
    val network: Long,
    val grossBudget: String,
    val principal: String,
    val maxGas: String,
    val creditMin: String,
    val creditQuoted: String,
    val confidential: String,
    val scope: String,
  ) {
    fun text() =
      "$heading\nSource network $network\nGross budget $grossBudget USDC including gas\n" +
        "Principal $principal USDC; maximum gas $maxGas USDC\n" +
        "Private USDC credit at least $creditMin (quoted $creditQuoted)\n" +
        "Funds remain in the confidential account $confidential.\n$scope"
  }

  /** The exact review text these fields came from. */
  fun text(): String = buildString {
    append("$heading\nTotal source debit at most $totalBudget USDC, including funding fees.\n")
    append("$authorization\n")
    if (completed != null) append("$completed\n")
    if (pool != null) {
      append("Approved existing private USDC: ${pool.existingAtoms} atoms.\n")
      append("Saved downstream distribution: ${pool.savedPlan}\n")
      append("${pool.note}\n")
    }
    for (source in sources) {
      append("\nSOURCE ${source.index} OF ${source.of}\n")
      append(source.native)
      append(
        "\nCURRENT FUNDING TERMS: these amounts supersede any earlier source estimate above.\n" +
          "Budget ${source.budget} USDC; source transfer ${source.transfer} USDC; fee at most ${source.fee} USDC.\n"
      )
      append("Private credit at least ${source.creditMin} USDC. Source deposit ${source.deposit}.\n")
    }
  }

  companion object {
    private const val ADDRESS = "0x[0-9a-fA-F]{40}"
    private const val AMOUNT = "[0-9]+(?:\\.[0-9]+)?"
    private val heading = Regex("REVIEW FUNDING BATCH · ([0-9]+) SOURCES")
    private val total = Regex("Total source debit at most ($AMOUNT) USDC, including funding fees\\.")
    private val completed = Regex("[0-9]+ source\\(s\\) already completed;.*")
    private val existing = Regex("Approved existing private USDC: ([0-9]+) atoms\\.")
    private val plan = Regex("Saved downstream distribution: (\\{.*\\})")
    private val source = Regex("SOURCE ([0-9]+) OF ([0-9]+)")
    private const val CURRENT =
      "CURRENT FUNDING TERMS: these amounts supersede any earlier source estimate above."
    private val terms =
      Regex(
        "Budget ($AMOUNT) USDC; source transfer ($AMOUNT) USDC; fee at most ($AMOUNT) USDC\\."
      )
    private val credit = Regex("Private credit at least ($AMOUNT) USDC\\. Source deposit ($ADDRESS)\\.")
    private val fundOnly =
      Regex(
        "(CONFIDENTIAL FUNDING · [A-Z]+)\n" +
          "Source network ([0-9]{1,12})\n" +
          "Gross budget ($AMOUNT) USDC including gas\n" +
          "Principal ($AMOUNT) USDC; maximum gas ($AMOUNT) USDC\n" +
          "Private USDC credit at least ((?:$AMOUNT)?) \\(quoted ((?:$AMOUNT)?)\\)\n" +
          "Funds remain in the confidential account ($ADDRESS)\\.\n" +
          "(One approval authorizes funding only\\..*)"
      )

    fun parse(text: String): SwapBatchReview? =
      try {
        read(text)?.takeIf { it.text() == text }
      } catch (_: RuntimeException) {
        null
      }

    private fun read(text: String): SwapBatchReview? {
      val lines = text.split('\n')
      var at = 0
      fun next(): String? = lines.getOrNull(at)?.also { at++ }
      fun peek(): String? = lines.getOrNull(at)

      val head = next() ?: return null
      val count = heading.matchEntire(head)?.groupValues?.get(1)?.toInt() ?: return null
      val budget = total.matchEntire(next() ?: return null)?.groupValues?.get(1) ?: return null
      val authorization = next()?.takeIf { it.startsWith("One passkey approves") } ?: return null
      val done = peek()?.takeIf { completed.matches(it) }?.also { at++ }
      val pool =
        existing.matchEntire(peek() ?: return null)?.let { match ->
          at++
          val saved = plan.matchEntire(next() ?: return null)?.groupValues?.get(1) ?: return null
          val note = next()?.takeIf { it.startsWith("All source credits remain private") }
          Pool(match.groupValues[1], saved, note ?: return null)
        }

      val sources = mutableListOf<Source>()
      while (at < lines.size - 1) {
        if (next() != "") return null
        val (index, of) = source.matchEntire(next() ?: return null)?.destructured ?: return null
        val nativeLines = mutableListOf<String>()
        while (true) {
          val line = next() ?: return null
          if (line == CURRENT) break
          nativeLines += line
        }
        val (b, t, f) = terms.matchEntire(next() ?: return null)?.destructured ?: return null
        val (min, deposit) = credit.matchEntire(next() ?: return null)?.destructured ?: return null
        val native = nativeLines.joinToString("\n")
        sources +=
          Source(
            index.toInt(),
            of.toInt(),
            native,
            fundOnly.matchEntire(native)?.let { match ->
              val g = match.groupValues
              FundOnly(g[1], g[2].toLong(), g[3], g[4], g[5], g[6], g[7], g[8], g[9])
            },
            b,
            t,
            f,
            min,
            deposit,
          )
      }
      if (sources.isEmpty()) return null
      return SwapBatchReview(head, count, budget, authorization, done, pool, sources)
    }
  }
}
