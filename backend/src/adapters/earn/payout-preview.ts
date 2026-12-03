import { createHash } from "node:crypto";
import { payoutLegSchema, type PayoutLeg } from "./distribution.ts";
import { auroraApi } from "../aurora/http.ts";
import {
  ethereumUsdcAssetId,
  privateUsdcAssetId,
  robinhoodUsdgAssetId,
} from "../aurora/assets.ts";
import {
  qualifyAuroraFees,
  type AuroraFeeQualification,
} from "./fee-policy.ts";
type Input = {
  profileChainId: 1 | 4663;
  confidentialAccount: string;
  recipient: string;
  amountAtoms: string;
  operationId: string;
  revision: number;
  leg: PayoutLeg;
};
function object(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw new Error("Malformed preview");
  return v as Record<string, unknown>;
}
function atoms(v: unknown): string {
  if (
    typeof v !== "string" ||
    !/^[1-9][0-9]{0,77}$/.test(v) ||
    BigInt(v) >= 1n << 256n
  )
    throw new Error("Invalid preview amount");
  return v;
}
export class EarnPayoutPreviewGateway {
  constructor(
    private config: {
      auroraApiKey?: string;
      auroraFeeQualification?: AuroraFeeQualification;
    },
    private fetcher: typeof fetch = fetch,
    private now: () => number = Date.now,
  ) {}
  async preview(input: Input) {
    if (
      ![1, 4663].includes(input.profileChainId) ||
      !this.config.auroraApiKey ||
      !/^[-a-zA-Z0-9_]{1,128}$/.test(input.operationId) ||
      !Number.isSafeInteger(input.revision) ||
      input.revision < 1 ||
      !payoutLegSchema.safeParse(input.leg).success
    )
      throw new Error("Invalid payout preview");
    for (const address of [input.recipient, input.confidentialAccount])
      if (!/^0x[0-9a-f]{40}$/i.test(address) || /^0x0{40}$/i.test(address))
        throw new Error("Invalid preview recipient");
    if (
      input.recipient.toLowerCase() === input.confidentialAccount.toLowerCase()
    )
      throw new Error("Self payout forbidden");
    const quotedAtMs = this.now(),
      request = {
        dry: true,
        swapType: "EXACT_INPUT",
        depositType: "CONFIDENTIAL_INTENTS",
        depositMode: "SIMPLE",
        confidentiality: "advanced",
        amount: atoms(input.amountAtoms),
        originAsset: privateUsdcAssetId,
        destinationAsset:
          input.profileChainId === 1
            ? ethereumUsdcAssetId
            : robinhoodUsdgAssetId,
        // The approved floor is 7% below the estimate: the signing quote uses 5% (see private-payout),
        // so its guaranteed minimum stays above this floor through ~2% of drift between review and signing.
        slippageTolerance: 700,
        refundTo: input.confidentialAccount.toLowerCase(),
        refundType: "CONFIDENTIAL_INTENTS",
        recipient: input.recipient.toLowerCase(),
        recipientType: "DESTINATION_CHAIN",
        deadline: new Date(quotedAtMs + 600000).toISOString(),
      };
    const checked = await inspectIndicativeQuote(
      {
        auroraApiKey: this.config.auroraApiKey,
        auroraFeeQualification: this.config.auroraFeeQualification,
      },
      this.fetcher,
      this.now,
      request,
      input.profileChainId === 1 ? "payoutEthereum" : "payoutRobinhood",
      quotedAtMs,
      input.profileChainId === 1,
    );
    return {
      kind: "preview" as const,
      readOnly: true as const,
      executionAvailable: false as const,
      assumption: "indicative-unfunded-confidential-route" as const,
      operationId: input.operationId,
      revision: input.revision,
      profileChainId: input.profileChainId,
      leg: input.leg,
      recipient: input.recipient,
      amountAtoms: input.amountAtoms,
      ...checked,
    };
  }
}

/** Shared dry-quote validation. The caller constructs and pins the route. */
export async function inspectIndicativeQuote(
  config: {
    auroraApiKey: string;
    auroraFeeQualification?: AuroraFeeQualification;
  },
  fetcher: typeof fetch,
  now: () => number,
  request: Record<string, unknown> & { amount: string; dry: boolean },
  feeRoute: string,
  quotedAtMs: number,
  verifyAllFeeFields = false,
) {
  if (request.dry !== true) throw Error("Indicative quote must be dry");
  const body = await auroraApi(
      config.auroraApiKey,
      fetcher,
      "quote/{key}",
      request,
    ),
    qr = object(body.quoteRequest),
    q = object(body.quote);
  for (const [key, value] of Object.entries(request))
    if (qr[key] !== value) throw new Error("Changed preview route");
  const feePolicy = qualifyAuroraFees(
    config.auroraFeeQualification,
    feeRoute,
    qr,
  );
  if (verifyAllFeeFields) {
    for (const row of [body, qr, q]) {
      if (row.feeBps != null && row.feeBps !== feePolicy.totalBps)
        throw Error("Changed provider fee");
      for (const field of [
        "applicationFeeAtoms",
        "integratorFee",
        "integratorFeeBps",
        "integratorFeeShare",
      ]) {
        if (row[field] != null && row[field] !== 0 && row[field] !== "0")
          throw Error("Unreviewed preview charge");
      }
      if (row.appFees !== undefined || row.referral !== undefined) {
        const claimed = qualifyAuroraFees(
          config.auroraFeeQualification,
          feeRoute,
          { ...qr, ...row },
        );
        if (JSON.stringify(claimed) !== JSON.stringify(feePolicy))
          throw Error("Inconsistent preview fees");
      }
      if (
        row.connectedWallets != null &&
        (!Array.isArray(row.connectedWallets) || row.connectedWallets.length)
      )
        throw Error("Extra preview wallets");
    }
  }
  for (const row of [qr, q])
    for (const field of [
      "depositMemo",
      "chainDepositAddresses",
      "virtualChainRecipient",
      "virtualChainRefundRecipient",
      "customRecipientMsg",
    ])
      if (row[field] != null) throw new Error("Additional preview effects");
  if (
    qr.connectedWallets != null &&
    (!Array.isArray(qr.connectedWallets) || qr.connectedWallets.length)
  )
    throw new Error("Extra preview wallets");
  const estimatedOutputAtoms = atoms(q.amountOut),
    minimumOutputAtoms = atoms(q.minAmountOut),
    observedAt = Date.parse(String(body.timestamp)),
    // Dry quotes have no executable deadline; this is only a short local preview lifetime.
    deadline = q.deadline == null ? Infinity : Date.parse(String(q.deadline)),
    inactive =
      q.timeWhenInactive == null
        ? Infinity
        : Date.parse(String(q.timeWhenInactive));
  if (
    q.amountIn !== request.amount ||
    q.minAmountIn !== request.amount ||
    BigInt(minimumOutputAtoms) > BigInt(estimatedOutputAtoms) ||
    !Number.isFinite(observedAt) ||
    Math.abs(observedAt - quotedAtMs) > 60000 ||
    now() - quotedAtMs > 60000
  )
    throw new Error("Unverified preview output");
  const expiresAtMs = Math.min(quotedAtMs + 45000, deadline, inactive);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now() + 15000)
    throw new Error("Expired preview route");
  return {
    estimatedOutputAtoms,
    minimumOutputAtoms,
    feePolicy,
    quotedAtMs,
    expiresAtMs,
    referenceHash:
      "0x" + createHash("sha256").update(JSON.stringify(body)).digest("hex"),
  };
}
