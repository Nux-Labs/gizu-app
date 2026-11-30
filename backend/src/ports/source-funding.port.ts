import { z } from "zod";
const address = z.string().regex(/^0x[0-9a-f]{40}$/i);
const hash = z.string().regex(/^0x[0-9a-f]{64}$/i);
const uint = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,77})$/)
  .refine((v) => /^(0|[1-9][0-9]{0,77})$/.test(v) && BigInt(v) < 1n << 256n);
const bytes = z
  .string()
  .regex(/^0x(?:[0-9a-f]{2})*$/i)
  .max(65538);
const timestamp = z.number().int().nonnegative().max(281474976710655);
export const permitUserOperationSchema = z
  .object({
    sender: address,
    nonce: uint,
    initCode: bytes,
    callData: bytes,
    callGasLimit: uint,
    verificationGasLimit: uint,
    maxFeePerGas: uint,
    maxPriorityFeePerGas: uint,
    paymasterAndData: bytes,
    preVerificationGas: uint,
  })
  .strict();
const metadata = z
  .object({
    type: z.literal("TRANSFER"),
    tokenAddress: address,
    fromAddress: address,
    toAddress: address,
    amount: z.union([uint, z.literal("RUNTIME_VALUE")]),
    chainId: z.literal(43114),
  })
  .strict();
export const permitQuoteSchema = z
  .object({
    hash,
    node: address,
    commitment: bytes,
    paymentInfo: z
      .object({
        sender: address,
        initCode: bytes,
        nonce: uint,
        token: address,
        chainId: z.literal("43114"),
        verificationGasLimit: uint,
        eoa: address,
        shortEncoding: z.literal(false),
        callGasLimit: uint,
        sponsored: z.literal(false),
        tokenAmount: z.string().max(100),
        tokenWeiAmount: uint,
        tokenValue: z.string().max(100),
        gasFee: z.string().max(100),
        orchestrationFee: z.string().max(100),
      })
      .strict(),
    userOps: z
      .array(
        z
          .object({
            userOpHash: hash,
            meeUserOpHash: hash,
            lowerBoundTimestamp: timestamp,
            upperBoundTimestamp: timestamp,
            maxGasLimit: uint,
            maxFeePerGas: uint,
            chainId: z.literal("43114"),
            isCleanUpUserOp: z.boolean().optional(),
            shortEncoding: z.literal(false),
            metadata: z.array(metadata).max(8),
            userOp: permitUserOperationSchema,
          })
          .strict(),
      )
      .length(3),
    quoteType: z.literal("permit"),
  })
  .strict();
export const permitTriggerSchema = z
  .object({
    tokenAddress: address,
    chainId: z.literal(43114),
    gasLimit: uint,
    amount: uint,
  })
  .strict();
/** Strict only for the new transport. Legacy v1/v2 operation bytes are unchanged. */
export const preparedPermitFundingSchema = z
  .object({
    version: z.literal(3),
    transport: z.literal("biconomy-permit"),
    chainId: z.literal(43114),
    owner: address,
    token: address,
    originAsset: z.literal(
      "nep141:avax-0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e.omdep.near",
    ),
    depositAddress: address,
    refundOwner: address,
    principalAtoms: uint,
    budgetAtoms: uint,
    maximumSourceDebitAtoms: uint,
    maximumFeeAtoms: uint,
    permitNonce: uint,
    companion: address,
    meeVersion: z.literal("2.2.3"),
    quote: permitQuoteSchema,
    trigger: permitTriggerSchema,
  })
  .strict();
export const signedPermitQuoteSchema = permitQuoteSchema
  .extend({ signature: z.string().regex(/^0x177eee02[0-9a-f]{640}$/i) })
  .strict();
export const submitPermitFundingSchema = z
  .object({
    prepared: preparedPermitFundingSchema,
    signedQuote: signedPermitQuoteSchema,
  })
  .strict();
export const receiptPermitFundingSchema = z
  .object({ prepared: preparedPermitFundingSchema, quoteHash: hash })
  .strict();
export type PreparedPermitFunding = z.infer<typeof preparedPermitFundingSchema>;
export type SubmitPermitFunding = z.infer<typeof submitPermitFundingSchema>;
export type ReceiptPermitFunding = z.infer<typeof receiptPermitFundingSchema>;
export type PermitFundingInput = {
  owner: `0x${string}`;
  recipient: `0x${string}`;
  amount: string;
  budget: string;
};
export type PermitFundingReceipt = {
  version: 3;
  transport: "biconomy-permit";
  sourceChainId: 43114;
  quoteHash: string;
  status: "pending" | "confirmed" | "failed" | "refunded" | "uncertain";
  found: boolean;
  success?: boolean;
  transactionHash?: string;
  sourceDebitAtoms?: string;
  principalAtoms?: string;
  refundAtoms?: string;
  cleanupComplete: boolean;
  receipts: unknown[];
};
export interface PermitSourceFunding {
  readonly configured: boolean;
  plan(input: PermitFundingInput): Promise<unknown>;
  prepare(input: PermitFundingInput): Promise<PreparedPermitFunding>;
  submit(input: SubmitPermitFunding): Promise<`0x${string}`>;
  receipt(input: ReceiptPermitFunding): Promise<PermitFundingReceipt>;
}
