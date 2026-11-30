package io.gizu.storedwallet.swap

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import io.gizu.storedwallet.NativeStyle
import java.math.BigDecimal
import org.json.JSONObject

/**
 * Layout for the funding-batch review. Every field of the signed text is shown (see
 * [SwapBatchReview]); the headings and short titles around them are the only words added, so the
 * person can see why they sign and what can happen next without reading one wall of text.
 */
internal object SwapBatchReviewScreen {
  private val violetFill = Color.argb(20, 185, 166, 255)
  private val violetBorder = Color.argb(64, 185, 166, 255)
  private val neonBorder = Color.argb(64, 124, 232, 242)
  private val sentence = Regex("(?<=\\.)\\s+(?=[A-Z])")

  private fun dp(context: Context, value: Int) = NativeStyle.dp(context, value)

  private fun params(context: Context, top: Int = 0) = SwapScreens.params(context, top)

  private fun text(
    context: Context,
    value: String,
    size: Float = 14f,
    color: Int = NativeStyle.secondary,
    medium: Boolean = false,
  ) = SwapScreens.text(context, value, size, color, medium)

  fun view(context: Context, review: SwapBatchReview): View {
    val column = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
    val fundOnly = review.sources.all { it.fundOnly != null }
    // A scope sentence shared by every source is explained once; differing ones stay per source.
    val sharedScope = review.sources.mapNotNull { it.fundOnly?.scope }.distinct().singleOrNull()
      ?.takeIf { fundOnly }
    val scope = sharedScope?.split(sentence).orEmpty()
    val authorization = review.authorization.split(sentence)

    column.addView(NativeStyle.label(context, review.heading, NativeStyle.neon))
    review.completed?.let {
      column.addView(
        notice(context, "✓", it, NativeStyle.neon, NativeStyle.neonFill, neonBorder),
        params(context, 12),
      )
    }
    column.addView(hero(context, review), params(context, 14))
    column.addView(why(context, review, fundOnly, authorization, scope), params(context, 12))
    column.addView(expect(context, review, authorization, scope), params(context, 12))
    for (source in review.sources)
      column.addView(sourceCard(context, source, sharedScope == null), params(context, 12))
    review.pool?.let { column.addView(after(context, it), params(context, 12)) }
    return column
  }

  // ── Hero: the most money that can leave, and what it becomes ────────────────────────────

  private fun hero(context: Context, review: SwapBatchReview): View {
    val card = SwapScreens.card(context, NativeStyle.cardFill, neonBorder)
    card.addView(NativeStyle.label(context, "Most you can spend", NativeStyle.faint))
    card.addView(amount(context, review.totalBudget, 34f), params(context, 6))
    card.addView(
      text(
        context,
        "Total source debit at most ${review.totalBudget} USDC, including funding fees.",
        13f,
      ),
      params(context, 4),
    )
    card.addView(divider(context), params(context, 16))
    val tiles = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
    val sources = review.sources
    tiles.addView(tile(context, "You send", sum(sources.map { it.transfer }), null), weight())
    tiles.addView(
      tile(context, "Fee", sum(sources.map { it.fee }), "at most"),
      weight(dp(context, 8)),
    )
    tiles.addView(
      tile(context, "Lands privately", sum(sources.map { it.creditMin }), "at least"),
      weight(dp(context, 8)),
    )
    card.addView(tiles, params(context, 16))
    return card
  }

  private fun amount(context: Context, value: String, size: Float, prefix: String = ""): TextView =
    TextView(context).apply {
      val builder = SpannableStringBuilder("$prefix$value")
      val unit = " USDC"
      builder.append(unit)
      builder.setSpan(
        ForegroundColorSpan(NativeStyle.secondary),
        builder.length - unit.length,
        builder.length,
        Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
      )
      builder.setSpan(
        android.text.style.RelativeSizeSpan(0.5f),
        builder.length - unit.length,
        builder.length,
        Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
      )
      text = builder
      textSize = size
      setTextColor(NativeStyle.primaryText)
      typeface = NativeStyle.font(context, true)
      includeFontPadding = false
    }

  private fun tile(context: Context, label: String, value: String, qualifier: String?): View {
    val box =
      LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        background = NativeStyle.rounded(context, NativeStyle.well, 14, NativeStyle.borderSoft)
        setPadding(dp(context, 10), dp(context, 10), dp(context, 10), dp(context, 10))
      }
    box.addView(text(context, label, 11.5f, NativeStyle.faint))
    box.addView(text(context, value, 14f, NativeStyle.primaryText, true), params(context, 4))
    box.addView(
      text(context, listOfNotNull(qualifier, "USDC").joinToString(" "), 11f, NativeStyle.faint),
      params(context, 1),
    )
    return box
  }

  // ── Why this signature ──────────────────────────────────────────────────────────────────

  private fun why(
    context: Context,
    review: SwapBatchReview,
    fundOnly: Boolean,
    authorization: List<String>,
    scope: List<String>,
  ): View {
    val card = SwapScreens.card(context, violetFill, violetBorder, 20)
    card.addView(NativeStyle.label(context, "Why you are signing", NativeStyle.violet))
    card.addView(
      text(
        context,
        if (fundOnly)
          "This signature moves USDC into your private balance. It does not buy anything yet."
        else "This signature approves each source's limits and its swap steps listed below.",
        17f,
        NativeStyle.primaryText,
        true,
      ),
      params(context, 10),
    )
    scope.firstOrNull()?.let {
      card.addView(point(context, "✓", "Funding only", it, NativeStyle.violet), params(context, 14))
    }
    authorization.firstOrNull()?.let {
      card.addView(
        point(context, "⏱", "One passkey, one short session", it, NativeStyle.violet),
        params(context, 12),
      )
    }
    if (review.pool != null)
      card.addView(
        point(
          context,
          "◎",
          "The swap gets its own review",
          "After funding, the purchase is shown on a separate screen before anything is bought.",
          NativeStyle.violet,
        ),
        params(context, 12),
      )
    return card
  }

  // ── What happens next and what may interrupt it ────────────────────────────────────────

  private fun expect(
    context: Context,
    review: SwapBatchReview,
    authorization: List<String>,
    scope: List<String>,
  ): View {
    val card = SwapScreens.card(context)
    card.addView(NativeStyle.label(context, "What happens next", NativeStyle.faint))
    val network = review.sources.mapNotNull { it.fundOnly?.network }.distinct().singleOrNull()
    val steps =
      buildList {
        add(
          "USDC leaves your wallet" to
            "Up to ${review.totalBudget} USDC${network?.let { " on ${chainName(it)}" }.orEmpty()} goes to the source deposit address."
        )
        add(
          "It is credited privately" to
            "At least ${sum(review.sources.map { it.creditMin })} USDC lands in your confidential account."
        )
        if (review.pool != null)
          add("You review the swap" to "A second screen shows the purchase for a separate approval.")
      }
    for ((i, step) in steps.withIndex())
      card.addView(
        stepRow(context, i + 1, step.first, step.second, i == steps.lastIndex),
        params(context, if (i == 0) 12 else 0),
      )

    val cautions = authorization.drop(1) + scope.drop(1)
    if (cautions.isNotEmpty()) {
      card.addView(divider(context), params(context, 6))
      card.addView(NativeStyle.label(context, "You may see", NativeStyle.faint), params(context, 14))
      for ((i, caution) in cautions.withIndex()) {
        val (glyph, title) = cautionTitle(caution)
        card.addView(
          point(context, glyph, title, caution, NativeStyle.danger),
          params(context, if (i == 0) 10 else 12),
        )
      }
    }
    return card
  }

  private fun cautionTitle(sentence: String): Pair<String, String?> =
    when {
      sentence.contains("fresh review") -> "↻" to "A request to review again"
      sentence.contains("finishes before") -> "→" to "Sources run one at a time"
      sentence.contains("pauses") -> "Ⅱ" to "A safe pause"
      else -> "!" to null
    }

  private fun stepRow(context: Context, n: Int, title: String, body: String, last: Boolean): View {
    val row = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
    val rail = LinearLayout(context).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
    }
    rail.addView(
      badge(context, "$n", NativeStyle.neon, NativeStyle.neonFill),
      LinearLayout.LayoutParams(dp(context, 24), dp(context, 24)),
    )
    if (!last)
      rail.addView(
        View(context).apply { setBackgroundColor(NativeStyle.cardEdge) },
        LinearLayout.LayoutParams(dp(context, 1), 0, 1f).apply {
          topMargin = dp(context, 4)
          bottomMargin = dp(context, 4)
        },
      )
    row.addView(rail, LinearLayout.LayoutParams(dp(context, 24), -1))
    val content =
      LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(0, dp(context, 2), 0, if (last) 0 else dp(context, 16))
      }
    content.addView(text(context, title, 15f, NativeStyle.primaryText, true))
    content.addView(text(context, body, 13.5f), params(context, 3))
    row.addView(content, LinearLayout.LayoutParams(0, -2, 1f).apply { leftMargin = dp(context, 12) })
    return row
  }

  // ── One source: where the money goes ────────────────────────────────────────────────────

  private fun sourceCard(context: Context, source: SwapBatchReview.Source, ownScope: Boolean): View {
    val card = SwapScreens.card(context)
    val head = LinearLayout(context).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
    }
    head.addView(
      NativeStyle.label(context, "SOURCE ${source.index} OF ${source.of}", NativeStyle.neon),
      LinearLayout.LayoutParams(0, -2, 1f),
    )
    source.fundOnly?.let {
      head.addView(
        SwapScreens.chip(
          context,
          "${chainName(it.network)} · ${it.network}",
          NativeStyle.primaryText,
          NativeStyle.well,
          NativeStyle.cardEdge,
        )
      )
    }
    card.addView(head)

    val fund = source.fundOnly
    if (fund != null) {
      card.addView(text(context, fund.heading, 12f, NativeStyle.faint), params(context, 6))
    } else {
      // Not the funding form: show the source's own review as given.
      card.addView(SwapScreens.review(context, source.native), params(context, 12))
    }

    card.addView(
      flowNode(
        context,
        false,
        "From your wallet",
        source.transfer,
        "",
        "Budget ${source.budget} USDC · fee at most ${source.fee} USDC",
        "Source deposit",
        source.deposit,
        true,
      ),
      params(context, 16),
    )
    card.addView(
      flowNode(
        context,
        true,
        "Into your private balance",
        source.creditMin,
        "≥ ",
        fund?.creditQuoted?.takeIf { it.isNotEmpty() }?.let { "Quoted $it USDC · at least ${source.creditMin} USDC" }
          ?: "At least ${source.creditMin} USDC",
        if (fund != null) "Confidential account" else null,
        fund?.confidential,
        false,
      ),
      params(context, 0),
    )

    if (fund != null && !source.estimateMatches) {
      val earlier =
        SwapScreens.card(context, NativeStyle.dangerFill, NativeStyle.dangerBorder, 14).apply {
          addView(NativeStyle.label(context, "Earlier estimate · replaced", NativeStyle.danger))
          addView(
            text(
              context,
              "Gross budget ${fund.grossBudget} USDC including gas\nPrincipal ${fund.principal} USDC; maximum gas ${fund.maxGas} USDC\nPrivate USDC credit at least ${fund.creditMin}",
              13f,
            ),
            params(context, 6),
          )
        }
      card.addView(earlier, params(context, 14))
    }
    if (fund != null && ownScope)
      card.addView(text(context, fund.scope, 13f), params(context, 12))
    card.addView(
      text(
        context,
        "Current funding terms: these amounts supersede any earlier source estimate above.",
        11.5f,
        NativeStyle.disabledText,
      ),
      params(context, 14),
    )
    return card
  }

  private fun flowNode(
    context: Context,
    filled: Boolean,
    title: String,
    value: String,
    prefix: String,
    caption: String,
    addressLabel: String?,
    address: String?,
    connect: Boolean,
  ): View {
    val row = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
    val rail = LinearLayout(context).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
    }
    rail.addView(
      View(context).apply {
        background =
          GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(if (filled) NativeStyle.neon else Color.TRANSPARENT)
            setStroke(dp(context, 2), NativeStyle.neon)
          }
      },
      LinearLayout.LayoutParams(dp(context, 12), dp(context, 12)).apply {
        topMargin = dp(context, 4)
      },
    )
    if (connect)
      rail.addView(
        View(context).apply { setBackgroundColor(neonBorder) },
        LinearLayout.LayoutParams(dp(context, 2), 0, 1f).apply {
          topMargin = dp(context, 4)
        },
      )
    row.addView(rail, LinearLayout.LayoutParams(dp(context, 14), -1))
    val body =
      LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(0, 0, 0, if (connect) dp(context, 18) else 0)
      }
    body.addView(text(context, title, 13f, NativeStyle.faint))
    body.addView(amount(context, value, 22f, prefix), params(context, 4))
    body.addView(text(context, caption, 12.5f), params(context, 4))
    if (addressLabel != null && address != null)
      body.addView(addressWell(context, addressLabel, address), params(context, 10))
    row.addView(body, LinearLayout.LayoutParams(0, -2, 1f).apply { leftMargin = dp(context, 12) })
    return row
  }

  // ── After funding: the saved payout plan ───────────────────────────────────────────────

  private fun after(context: Context, pool: SwapBatchReview.Pool): View {
    val card = SwapScreens.card(context)
    card.addView(NativeStyle.label(context, "After funding", NativeStyle.faint))
    card.addView(
      text(context, "Saved plan for the swap", 17f, NativeStyle.primaryText, true),
      params(context, 8),
    )
    card.addView(text(context, pool.note, 13.5f), params(context, 6))

    val plan = runCatching { JSONObject(pool.savedPlan) }.getOrNull()
    if (plan == null) {
      card.addView(row(context, "Saved downstream distribution", pool.savedPlan), params(context, 14))
    } else {
      val shown = mutableSetOf("kind", "target", "chainId", "recipientIndices", "weights")
      card.addView(row(context, "Plan", planKind(plan.optString("kind"))), params(context, 14))
      if (plan.has("chainId")) {
        val chain = plan.getLong("chainId")
        card.addView(row(context, "Network", "${chainName(chain)} · $chain"), params(context, 10))
      }
      card.addView(row(context, "Receiving wallets", recipients(plan)), params(context, 10))
      for (key in plan.keys().asSequence().filter { it !in shown }.toList())
        card.addView(row(context, key, plan.get(key).toString()), params(context, 10))
      plan.optString("target").takeIf { it.isNotEmpty() }?.let {
        card.addView(addressWell(context, "Token contract", it), params(context, 12))
      }
    }
    val atoms = pool.existingAtoms
    card.addView(
      row(
        context,
        "Existing private USDC used",
        "${BigDecimal(atoms.toBigInteger(), 6).toPlainString()} USDC",
        "$atoms atoms",
      ),
      params(context, 12),
    )
    return card
  }

  private fun planKind(kind: String) =
    when (kind) {
      "confidentialPayout" -> "Buy from private balance"
      "confidentialSwap" -> "Private swap"
      else -> kind
    }

  private fun recipients(plan: JSONObject): String {
    val indices = plan.optJSONArray("recipientIndices") ?: return "—"
    val weights = plan.optJSONArray("weights")
    return (0 until indices.length()).joinToString("\n") { i ->
      val share =
        weights?.optLong(i, -1)?.takeIf { it >= 0 }?.let {
          " · " + BigDecimal(it).movePointLeft(2).stripTrailingZeros().toPlainString() + "%"
        }
      "Wallet #${indices.get(i)}${share.orEmpty()}"
    }
  }

  // ── Small pieces ───────────────────────────────────────────────────────────────────────

  private fun row(context: Context, label: String, value: String, caption: String? = null): View {
    val line = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
    line.addView(text(context, label, 13.5f), LinearLayout.LayoutParams(0, -2, 1f))
    val right = LinearLayout(context).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.END
    }
    right.addView(
      text(context, value, 14f, NativeStyle.primaryText, true).apply { gravity = Gravity.END }
    )
    caption?.let {
      right.addView(text(context, it, 11.5f, NativeStyle.faint).apply { gravity = Gravity.END })
    }
    line.addView(right, LinearLayout.LayoutParams(-2, -2).apply { leftMargin = dp(context, 12) })
    return line
  }

  /** A full address with its start and end brighter, the part people compare first. */
  private fun addressWell(context: Context, label: String, address: String): View {
    val box =
      LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        background = NativeStyle.rounded(context, NativeStyle.well, 12, NativeStyle.borderSoft)
        setPadding(dp(context, 12), dp(context, 10), dp(context, 12), dp(context, 10))
      }
    box.addView(NativeStyle.label(context, label, NativeStyle.faint))
    val spans = SpannableStringBuilder(address)
    if (address.length > 12) {
      spans.setSpan(
        ForegroundColorSpan(NativeStyle.cyanSoft),
        0,
        6,
        Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
      )
      spans.setSpan(
        ForegroundColorSpan(NativeStyle.secondary),
        6,
        address.length - 4,
        Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
      )
      spans.setSpan(
        ForegroundColorSpan(NativeStyle.cyanSoft),
        address.length - 4,
        address.length,
        Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
      )
    }
    box.addView(
      TextView(context).apply {
        text = spans
        textSize = 13f
        typeface = Typeface.MONOSPACE
        setTextColor(NativeStyle.cyanSoft)
        setLineSpacing(dp(context, 2).toFloat(), 1f)
      },
      params(context, 4),
    )
    return box
  }

  private fun point(context: Context, glyph: String, title: String?, body: String, color: Int): View {
    val row = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
    row.addView(
      badge(context, glyph, color, Color.argb(26, Color.red(color), Color.green(color), Color.blue(color))),
      LinearLayout.LayoutParams(dp(context, 24), dp(context, 24)),
    )
    val column = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
    if (title != null) column.addView(text(context, title, 14.5f, NativeStyle.primaryText, true))
    column.addView(
      text(context, body, 13.5f),
      params(context, 2),
    )
    row.addView(column, LinearLayout.LayoutParams(0, -2, 1f).apply { leftMargin = dp(context, 12) })
    return row
  }

  private fun notice(
    context: Context,
    glyph: String,
    body: String,
    color: Int,
    fill: Int,
    border: Int,
  ): View {
    val card = SwapScreens.card(context, fill, border, 16)
    card.addView(point(context, glyph, null, body, color))
    return card
  }

  private fun badge(context: Context, glyph: String, color: Int, fill: Int) =
    TextView(context).apply {
      text = glyph
      gravity = Gravity.CENTER
      textSize = 12f
      includeFontPadding = false
      setTextColor(color)
      typeface = NativeStyle.font(context, true)
      background =
        GradientDrawable().apply {
          shape = GradientDrawable.OVAL
          setColor(fill)
        }
      importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
    }

  private fun divider(context: Context) =
    View(context).apply {
      setBackgroundColor(NativeStyle.cardEdge)
      layoutParams = LinearLayout.LayoutParams(-1, dp(context, 1))
    }.also { it.minimumHeight = dp(context, 1) }

  private fun weight(left: Int = 0) =
    LinearLayout.LayoutParams(0, -2, 1f).apply { leftMargin = left }

  /** Adds amounts as displayed; one source shows its own figure unchanged. */
  private fun sum(values: List<String>): String =
    values.singleOrNull()
      ?: values.fold(BigDecimal.ZERO) { total, value -> total + BigDecimal(value) }.toPlainString()

  private fun chainName(chainId: Long): String =
    when (chainId) {
      1L -> "Ethereum"
      10L -> "OP Mainnet"
      56L -> "BNB Chain"
      130L -> "Unichain"
      137L -> "Polygon"
      143L -> "Monad"
      146L -> "Sonic"
      4663L -> "Robinhood Chain"
      8453L -> "Base"
      42161L -> "Arbitrum One"
      43114L -> "Avalanche"
      59144L -> "Linea"
      else -> "Chain"
    }
}
