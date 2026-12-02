import type { SponsoredReturnBinding } from "../earn/vault-sponsored-transport.ts";
import { InfrastructureError } from "../../domain/errors/infrastructure-error.ts";
import {
  ConfidentialBalance,
  authenticateEarnRead,
  type PrivateBalanceDiagnostic,
  type ReadAuthentication,
} from "./confidential-balance.ts";
import {
  privateUsdcAssetId,
  monadUsdcAssetId,
  baseUsdcAssetId,
  arbitrumUsdcAssetId,
  avalancheUsdcAssetId,
  ethereumUsdcAssetId,
  robinhoodUsdgAssetId,
} from "./assets.ts";
import { auroraApi, AuroraHistoryAccessRequired } from "./http.ts";
import { EarnRecoveryEnvelope } from "../earn/recovery-envelope.ts";
import {
  receiptPermitFundingSchema,
  type ReceiptPermitFunding,
  type PermitSourceFunding,
} from "../../ports/source-funding.port.ts";
export type SettlementExpectation = {
  sponsoredTransfer?: SponsoredReturnBinding;
  userOperationHash?: string;
  vaultQuoteVersion?: 3;
  transferNonce?: number; // Server-sealed direct EOA return only.
  sourceProof?: ReceiptPermitFunding;
  operationId: string;
  revision: number;
  depositAddress: string;
  sourceOwner: string;
  confidentialAccount: string;
  originAsset: string;
  amountAtoms: string;
  minimumCreditAtoms: string;
  transactionHash: string;
  maximumCreditAtoms?: string;
  baselineEnvelope?: string;
  quoteEnvelope?: string;
  settlementEnvelope?: string;
};
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid history");
  return value as Record<string, unknown>;
}
function same(a: unknown, b: string) {
  return typeof a === "string" && a.toLowerCase() === b.toLowerCase();
}
function atoms(a: unknown): a is string {
  return (
    typeof a === "string" &&
    /^[1-9][0-9]{0,77}$/.test(a) &&
    BigInt(a) < 1n << 256n
  );
}
function decimalAtoms(value: unknown, decimals: number): bigint {
  if (
    typeof value !== "string" ||
    value.length > 100 ||
    !/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value)
  )
    throw new Error("Invalid history quantity");
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > decimals) throw new Error("Unexpected precision");
  const result = BigInt(whole + fraction.padEnd(decimals, "0"));
  if (result >= 1n << 256n) throw new Error("History quantity too large");
  return result;
}
/** Native journals bind verified origin receipts, saved quotes and pre-spend snapshots.
 * Route SUCCESS alone is insufficient: a bounded authenticated balance delta is required.
 * Legacy journals without snapshots retain history reconciliation. */
/** Sanitized settlement observation: no amounts, addresses, tokens or signed data. */
export type SettlementDiagnostic = {
  event: "earn.settlement";
  route: string;
  credit: "routePending" | "negative" | "zero" | "below" | "met" | "aboveMax";
  entries: string[];
  entryFields?: string[];
  availableZero?: boolean;
  baselineZero?: boolean;
  baselineAtMs?: number;
};
export type SettlementHistoryDiagnostic = {
  event: "earn.settlement-history";
  stage: "authenticate" | "history" | "route" | "origin" | "input" | "credit";
  httpStatus: number;
  reason:
    | "provider"
    | "history-access-required"
    | "malformed"
    | "session"
    | "ambiguous"
    | "not-found"
    | "not-settled"
    | "route-type"
    | "origin-asset"
    | "destination-asset"
    | "recipient"
    | "refund-owner"
    | "memo"
    | "transaction-count"
    | "timestamp"
    | "origin-transaction"
    | "origin-owner"
    | "input-amount"
    | "minimum-credit"
    | "balance-delta";
};
class HistoryProofError extends Error {
  constructor(readonly reason: SettlementHistoryDiagnostic["reason"]) {
    super("Authenticated history did not match");
  }
}
export class ConfidentialSettlement {
  private occupied = new Set<string>();
  private recovery: EarnRecoveryEnvelope;
  private balances: ConfidentialBalance;
  constructor(
    private key?: string,
    private fetcher: typeof fetch = fetch,
    private now: () => number = Date.now,
    recoveryKey?: string,
    private diagnose?: (
      event:
        | SettlementDiagnostic
        | SettlementHistoryDiagnostic
        | PrivateBalanceDiagnostic,
    ) => void,
    private sourceFunding?: Pick<PermitSourceFunding, "receipt">,
  ) {
    this.recovery = new EarnRecoveryEnvelope(recoveryKey);
    this.balances = new ConfidentialBalance(key, fetcher, now, diagnose);
  }

  private historyDiagnostic(
    stage: SettlementHistoryDiagnostic["stage"],
    httpStatus: number,
    reason: SettlementHistoryDiagnostic["reason"],
  ) {
    try {
      this.diagnose?.({
        event: "earn.settlement-history",
        stage,
        httpStatus,
        reason,
      });
    } catch {
      /* Diagnostics cannot change verification. */
    }
  }
  async baseline(auth: ReadAuthentication) {
    if (!this.recovery.configured)
      throw new InfrastructureError(
        503,
        "EARN_RECOVERY_UNCONFIGURED",
        "Earn recovery is not configured.",
      );
    const balance = await this.balances.read(auth);
    return {
      ...balance,
      baselineEnvelope: this.recovery.seal("private-balance", balance),
    };
  }
  private binding(expected: SettlementExpectation) {
    const fields = [
      "operationId",
      "depositAddress",
      "sourceOwner",
      "confidentialAccount",
      "originAsset",
      "amountAtoms",
      "minimumCreditAtoms",
      "transactionHash",
      "maximumCreditAtoms",
      "baselineEnvelope",
      "quoteEnvelope",
      "sourceProof",
      "sponsoredTransfer",
      "userOperationHash",
    ] as const;
    return Object.fromEntries(
      fields
        .filter((k) => expected[k] !== undefined)
        .sort()
        .map((k) => {
          const value = expected[k];
          return [
            k,
            typeof value === "string" && value.startsWith("0x")
              ? value.toLowerCase()
              : value,
          ];
        }),
    );
  }

  /** Actual operation history, not the quote's estimated output or an aggregate balance. */
  /** Caller must first authenticate the signer and validate its saved route expectation. */
  async historyCredit(
    auth: ReadAuthentication,
    expected: SettlementExpectation,
    signer: string,
  ): Promise<string> {
    let stage: SettlementHistoryDiagnostic["stage"] = "authenticate",
      httpStatus = 0;
    const fetcher: typeof fetch = async (input, init) => {
      httpStatus = 0;
      const response = await this.fetcher(input, init);
      httpStatus = response.status;
      return response;
    };
    const fail = (reason: SettlementHistoryDiagnostic["reason"]): never => {
      throw new HistoryProofError(reason);
    };
    try {
      const session = await auroraApi(
        this.key!,
        fetcher,
        "auth/authenticate/{key}",
        { signedData: auth },
      );
      if (
        typeof session.accessToken !== "string" ||
        !session.accessToken ||
        session.accessToken.length > 8192
      )
        fail("session");
      stage = "history";
      const query = new URLSearchParams({
        depositAddress: expected.depositAddress,
        status: "SUCCESS",
        depositType: "ORIGIN_CHAIN",
        recipientType: "CONFIDENTIAL_INTENTS",
        refundType: "ORIGIN_CHAIN",
        limit: "100",
      });
      const history = await auroraApi(
        this.key!,
        fetcher,
        `account/history/{key}?${query}`,
        undefined,
        session.accessToken as string,
      );
      if (!Array.isArray(history.items) || history.items.length > 100)
        fail("malformed");
      const matches = (history.items as unknown[])
        .map(object)
        .filter((row) => same(row.depositAddress, expected.depositAddress));
      if (matches.length > 1) fail("ambiguous");
      const row = matches[0];
      if (row?.status !== "SUCCESS") {
        this.historyDiagnostic(
          stage,
          httpStatus,
          row ? "not-settled" : "not-found",
        );
        return "0";
      }
      stage = "route";
      if (
        row.depositType !== "ORIGIN_CHAIN" ||
        row.recipientType !== "CONFIDENTIAL_INTENTS" ||
        row.refundType !== "ORIGIN_CHAIN"
      )
        fail("route-type");
      if (row.originAsset !== expected.originAsset) fail("origin-asset");
      if (row.destinationAsset !== privateUsdcAssetId)
        fail("destination-asset");
      if (!same(row.recipient, signer)) fail("recipient");
      if (!same(row.refundTo, expected.sourceOwner)) fail("refund-owner");
      if (row.depositMemo != null) fail("memo");
      if (
        !Array.isArray(row.quoteTransactions) ||
        row.quoteTransactions.length !== 1
      )
        fail("transaction-count");
      const created =
        typeof row.createdAt === "string" ? Date.parse(row.createdAt) : NaN;
      if (!Number.isSafeInteger(created) || created > this.now() + 5000)
        fail("timestamp");
      stage = "origin";
      const tx = object((row.quoteTransactions as unknown[])[0]);
      if (!same(tx.txHash, expected.transactionHash))
        fail("origin-transaction");
      if (!same(tx.sender, expected.sourceOwner)) fail("origin-owner");
      stage = "input";
      if (
        decimalAtoms(
          row.amountInFormatted,
          expected.originAsset === "nep141:eth.omft.near" ? 18 : 6,
        ) !== BigInt(expected.amountAtoms)
      )
        fail("input-amount");
      stage = "credit";
      const credit = decimalAtoms(row.amountOutFormatted, 6);
      if (credit < BigInt(expected.minimumCreditAtoms)) fail("minimum-credit");
      return credit.toString();
    } catch (error) {
      this.historyDiagnostic(
        stage,
        httpStatus,
        error instanceof HistoryProofError
          ? error.reason
          : error instanceof AuroraHistoryAccessRequired
            ? "history-access-required"
            : httpStatus >= 200 && httpStatus < 300
              ? "malformed"
              : "provider",
      );
      throw error;
    }
  }

  private async balanceCredit(
    auth: ReadAuthentication,
    expected: SettlementExpectation,
    signer: string,
    allowOperationHistory: boolean,
  ) {
    const base = {
      operationId: expected.operationId,
      revision: expected.revision,
      confidentialAddress: signer,
      assetId: privateUsdcAssetId,
      depositAddress: expected.depositAddress,
      transactionHash: expected.transactionHash,
      timestampMs: this.now(),
      authenticated: true as const,
      operationScoped: true as const,
    };
    if (expected.settlementEnvelope) {
      const saved = object(
        this.recovery.open("source-credit", expected.settlementEnvelope),
      );
      if (
        JSON.stringify(saved.binding) !== JSON.stringify(this.binding(expected))
      )
        throw new Error("Credit binding changed");
      const proof = object(saved.proof);
      const verification =
        proof.verification === undefined
          ? "balance-delta-v1"
          : proof.verification;
      if (
        proof.assetId !== privateUsdcAssetId ||
        proof.status !== "credited" ||
        !atoms(proof.creditedAtoms) ||
        BigInt(proof.creditedAtoms) < BigInt(expected.minimumCreditAtoms) ||
        (verification !== "balance-delta-v1" &&
          verification !== "operation-history-v1") ||
        (verification === "operation-history-v1" && !allowOperationHistory) ||
        (verification === "balance-delta-v1" &&
          expected.maximumCreditAtoms !== undefined &&
          BigInt(proof.creditedAtoms) > BigInt(expected.maximumCreditAtoms))
      )
        throw new Error("Invalid saved credit");
      return {
        ...base,
        creditedAtoms: proof.creditedAtoms,
        status: "credited" as const,
        verification,
        settlementEnvelope: expected.settlementEnvelope,
      };
    }
    if (!expected.baselineEnvelope || !expected.quoteEnvelope)
      throw new Error("Saved native baseline and quote required");
    const baseline = object(
      this.recovery.open("private-balance", expected.baselineEnvelope),
    );
    const saved = object(
        this.recovery.open("native-quote", expected.quoteEnvelope),
      ),
      quote = object(saved.settlement);
    if (
      !same(baseline.confidentialAddress, signer) ||
      baseline.assetId !== privateUsdcAssetId ||
      baseline.authenticated !== true ||
      baseline.operationScoped !== false ||
      typeof baseline.available !== "string" ||
      !/^(0|[1-9][0-9]{0,77})$/.test(baseline.available) ||
      BigInt(baseline.available) >= 1n << 256n ||
      typeof baseline.timestampMs !== "number" ||
      !Number.isSafeInteger(baseline.timestampMs) ||
      baseline.timestampMs > this.now() + 5000
    )
      throw new Error("Invalid baseline");
    for (const [field, value] of Object.entries({
      operationId: expected.operationId,
      recipient: expected.depositAddress,
      refundOwner: expected.sourceOwner,
      confidentialAccount: signer,
      originAsset: expected.originAsset,
      destinationAsset: privateUsdcAssetId,
      amountAtoms: expected.amountAtoms,
      minimumCreditAtoms: expected.minimumCreditAtoms,
    })) {
      if (
        typeof value === "string" && value.startsWith("0x")
          ? !same(quote[field], value)
          : quote[field] !== value
      )
        throw new Error("Saved route changed");
    }
    if (
      expected.maximumCreditAtoms !== undefined &&
      expected.maximumCreditAtoms !== quote.maximumCreditAtoms
    )
      throw new Error("Credit ceiling changed");
    if (
      typeof quote.quoteCreatedAt !== "number" ||
      typeof quote.expiresAt !== "number" ||
      baseline.timestampMs < quote.quoteCreatedAt * 1000 - 60000 ||
      baseline.timestampMs > quote.expiresAt * 1000
    )
      throw new Error("Baseline outside funding window");
    if (
      !atoms(quote.maximumCreditAtoms) ||
      BigInt(quote.maximumCreditAtoms) < BigInt(expected.minimumCreditAtoms)
    )
      throw new Error("Missing credit ceiling");
    const route = await auroraApi(
      this.key!,
      this.fetcher,
      `status/{key}?depositAddress=${encodeURIComponent(expected.depositAddress)}`,
    );
    const pending = {
      ...base,
      creditedAtoms: "0",
      status: "awaitingSettlement" as const,
      verification: "balance-delta-v1" as const,
    };
    const report = (
      credit: SettlementDiagnostic["credit"],
      entries: string[] = [],
      facts: Partial<SettlementDiagnostic> = {},
    ) => {
      try {
        this.diagnose?.({
          event: "earn.settlement",
          route: /^[A-Z_]{1,32}$/.test(String(route.status))
            ? String(route.status)
            : "OTHER",
          credit,
          entries,
          ...facts,
        });
      } catch {
        /* logging only */
      }
    };
    if (route.status !== "SUCCESS") {
      report("routePending");
      if (
        ![
          "KNOWN_DEPOSIT_TX",
          "PENDING_DEPOSIT",
          "INCOMPLETE_DEPOSIT",
          "PROCESSING",
        ].includes(String(route.status))
      )
        throw new Error("Funding route failed");
      return pending;
    }
    const balance = await this.balances.read(auth, this.diagnose !== undefined);
    const delta = BigInt(balance.available) - BigInt(baseline.available);
    report(
      delta < 0n
        ? "negative"
        : delta > BigInt(quote.maximumCreditAtoms)
          ? "aboveMax"
          : delta === 0n
            ? "zero"
            : delta < BigInt(expected.minimumCreditAtoms)
              ? "below"
              : "met",
      balance.entryKinds,
      {
        entryFields: balance.entryFields ?? [],
        availableZero: balance.available === "0",
        baselineZero: baseline.available === "0",
        baselineAtMs: baseline.timestampMs as number,
      },
    );
    if (delta < 0n) throw new Error("Ambiguous private credit");
    let verification: "balance-delta-v1" | "operation-history-v1" =
      "balance-delta-v1";
    if (delta > BigInt(quote.maximumCreditAtoms)) {
      if (!allowOperationHistory) throw new Error("Ambiguous private credit");
      try {
        // amountOut is an estimate. Better execution needs an exact operation record;
        // never enlarge a tolerance or attribute unrelated extra balance to this route.
        const actual = await this.historyCredit(auth, expected, signer);
        if (BigInt(actual) !== delta) {
          this.historyDiagnostic("credit", 200, "balance-delta");
          throw new Error("History and private credit differ");
        }
        verification = "operation-history-v1";
      } catch {
        throw new InfrastructureError(
          503,
          "EARN_SETTLEMENT_HISTORY_UNAVAILABLE",
          "The exact private return record could not be verified. Retry verification; do not withdraw again.",
        );
      }
    }
    if (delta < BigInt(expected.minimumCreditAtoms)) return pending;
    const verifiedAt = this.now();
    if (
      verifiedAt - balance.timestampMs < -5000 ||
      verifiedAt - balance.timestampMs > 60000
    )
      throw new Error("Private balance evidence expired during verification");
    const proof = {
      ...base,
      timestampMs: verifiedAt,
      creditedAtoms: delta.toString(),
      status: "credited" as const,
      verification,
    };
    return {
      ...proof,
      settlementEnvelope: this.recovery.seal("source-credit", {
        binding: this.binding(expected),
        proof,
      }),
    };
  }
  async read(
    auth: ReadAuthentication,
    expected: SettlementExpectation,
    allowOperationHistory = false,
  ) {
    if (!this.key)
      throw new InfrastructureError(
        503,
        "EARN_SETTLEMENT_UNCONFIGURED",
        "Authenticated settlement provider is not configured.",
      );
    let signer: string;
    try {
      const addr = (a: string) =>
        /^0x[0-9a-f]{40}$/i.test(a) && !/^0x0{40}$/i.test(a);
      if (
        !/^[-a-zA-Z0-9_]{1,128}$/.test(expected.operationId) ||
        !Number.isSafeInteger(expected.revision) ||
        expected.revision < 1 ||
        ![
          expected.sourceOwner,
          expected.confidentialAccount,
          expected.depositAddress,
        ].every(addr) ||
        new Set(
          [
            expected.sourceOwner,
            expected.confidentialAccount,
            expected.depositAddress,
          ].map((a) => a.toLowerCase()),
        ).size !== 3 ||
        !atoms(expected.amountAtoms) ||
        !atoms(expected.minimumCreditAtoms) ||
        !/^0x[0-9a-f]{64}$/i.test(expected.transactionHash) ||
        !new Set([
          monadUsdcAssetId,
          baseUsdcAssetId,
          arbitrumUsdcAssetId,
          avalancheUsdcAssetId,
          ethereumUsdcAssetId,
          robinhoodUsdgAssetId,
          "nep141:eth.omft.near",
        ]).has(expected.originAsset)
      )
        throw new Error("Invalid settlement expectation");
      signer = await authenticateEarnRead(auth, this.now);
      if (!same(signer, expected.confidentialAccount))
        throw new Error("Wrong confidential owner");
    } catch {
      throw new InfrastructureError(
        400,
        "INVALID_EARN_SETTLEMENT_AUTH",
        "A fresh native read authorization and saved origin operation are required.",
      );
    }
    if (expected.originAsset === avalancheUsdcAssetId) {
      if (
        !expected.sourceProof ||
        !this.sourceFunding ||
        !expected.baselineEnvelope ||
        !expected.quoteEnvelope ||
        allowOperationHistory
      )
        throw new InfrastructureError(
          400,
          "INVALID_AVALANCHE_SOURCE_PROOF",
          "A saved source permit, baseline and protected quote are required.",
        );
      const proof = receiptPermitFundingSchema.parse(expected.sourceProof),
        p = proof.prepared;
      if (
        !same(p.owner, expected.sourceOwner) ||
        !same(p.refundOwner, expected.sourceOwner) ||
        !same(p.depositAddress, expected.depositAddress) ||
        p.principalAtoms !== expected.amountAtoms ||
        p.originAsset !== expected.originAsset
      )
        throw new InfrastructureError(
          400,
          "INVALID_AVALANCHE_SOURCE_PROOF",
          "The saved source permit binding changed.",
        );
      const receipt = await this.sourceFunding.receipt(proof);
      if (
        receipt.status !== "confirmed" ||
        !receipt.success ||
        !receipt.cleanupComplete
      )
        return {
          operationId: expected.operationId,
          revision: expected.revision,
          confidentialAddress: signer,
          assetId: privateUsdcAssetId,
          depositAddress: expected.depositAddress,
          transactionHash: expected.transactionHash,
          timestampMs: this.now(),
          authenticated: true as const,
          operationScoped: true as const,
          creditedAtoms: "0",
          status: "awaitingSettlement" as const,
          verification: "balance-delta-v1" as const,
        };
      if (
        !receipt.transactionHash ||
        !same(receipt.transactionHash, expected.transactionHash) ||
        receipt.principalAtoms !== expected.amountAtoms
      )
        throw new InfrastructureError(
          400,
          "INVALID_AVALANCHE_SOURCE_PROOF",
          "The source receipt does not match the protected route.",
        );
    } else if (expected.sourceProof) {
      throw new InfrastructureError(
        400,
        "INVALID_AVALANCHE_SOURCE_PROOF",
        "Unexpected source permit proof.",
      );
    }
    const scope = signer + ":" + expected.depositAddress.toLowerCase();
    if (this.occupied.has(scope) || this.occupied.size >= 32)
      throw new InfrastructureError(
        429,
        "EARN_SETTLEMENT_BUSY",
        "Settlement reconciliation is already running.",
      );
    this.occupied.add(scope);
    try {
      if (
        expected.baselineEnvelope ||
        expected.quoteEnvelope ||
        expected.settlementEnvelope
      )
        return await this.balanceCredit(
          auth,
          expected,
          signer,
          allowOperationHistory,
        );
      const creditedAtoms = await this.historyCredit(auth, expected, signer);
      const status =
        creditedAtoms === "0"
          ? ("awaitingSettlement" as const)
          : ("credited" as const);
      return {
        operationId: expected.operationId,
        revision: expected.revision,
        confidentialAddress: signer,
        assetId: privateUsdcAssetId,
        depositAddress: expected.depositAddress,
        transactionHash: expected.transactionHash,
        creditedAtoms,
        timestampMs: this.now(),
        authenticated: true as const,
        operationScoped: true as const,
        status,
      };
    } catch (error) {
      if (
        error instanceof InfrastructureError &&
        error.code === "EARN_SETTLEMENT_HISTORY_UNAVAILABLE"
      )
        throw error;
      throw new InfrastructureError(
        502,
        "EARN_SETTLEMENT_UNAVAILABLE",
        "Could not verify operation-specific confidential credit. Reconcile before proceeding.",
      );
    } finally {
      this.occupied.delete(scope);
    }
  }
}
