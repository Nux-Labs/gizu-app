import { z } from "zod";
import { earnChainSchema } from "./domain/earn-vaults.ts";
import {
  catalogChainsSchema,
  catalogVaultsSchema,
  jsonEnvironment,
  defaultCatalogChains,
  vaultChainsEnvironment,
} from "./domain/catalog.ts";

const apiEnvSchema = z
  .object({
    NODE_ENV: z.enum(["local", "production", "test"]),
    PORT: z.coerce.number().int().positive(),
    DATABASE_URL: z.string().min(1),
    ONEINCH_API_KEY: z.string().min(1),
    AURORA_API_KEY: z.string().min(1),
    PIMLICO_API_KEY: z.string().min(1),
    FUNDING_CHAIN_IDS: z
      .string()
      .default("143")
      .transform((value, context) => {
        const parts = value.split(",").map((part) => part.trim());
        if (
          parts.length === 0 ||
          parts.some(
            (part) => !["143", "8453", "42161", "43114"].includes(part),
          ) ||
          new Set(parts).size !== parts.length
        ) {
          context.addIssue({
            code: "custom",
            message:
              "expected a unique comma-separated subset of 143,8453,42161,43114",
          });
          return z.NEVER;
        }
        return parts.map((part) => Number(part) as 143 | 8453 | 42161 | 43114);
      }),
    BICONOMY_API_KEY: z.string().min(1).optional(),
    AVALANCHE_RPC_URL: z
      .url()
      .refine((value) => value.startsWith("https://"))
      .optional(),
    ETHEREUM_RPC_URL: z
      .url()
      .refine((value) => value.startsWith("https://"))
      .optional(),
    ROBINHOOD_RPC_URL: z
      .url()
      .refine((value) => value.startsWith("https://"))
      .optional(),
    BASE_RPC_URL: z
      .url()
      .refine((value) => value.startsWith("https://"))
      .optional(),
    ARBITRUM_RPC_URL: z
      .url()
      .refine((value) => value.startsWith("https://"))
      .optional(),
    EARN_GATEWAY_RECOVERY_KEY: z
      .string()
      .regex(/^[0-9a-f]{64}$/i)
      .optional(),
    RECOVERY_UPLOAD_CALLS_PER_MINUTE: z.coerce
      .number()
      .int()
      .positive()
      .max(100000)
      .optional(),
    RECOVERY_UPLOAD_BYTES_PER_MINUTE: z.coerce
      .number()
      .int()
      .positive()
      .max(1024 * 1024 * 1024)
      .optional(),
    RECOVERY_UPLOAD_BYTES_PER_DAY: z.coerce
      .number()
      .int()
      .positive()
      .max(1024 * 1024 * 1024 * 1024)
      .optional(),
    RECOVERY_UPLOAD_MAX_CLIENTS: z.coerce
      .number()
      .int()
      .positive()
      .max(1000000)
      .optional(),
    RECOVERY_STORAGE_MAX_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .max(1024 * 1024 * 1024 * 1024)
      .optional(),
    RECOVERY_STORAGE_MAX_OBJECTS: z.coerce
      .number()
      .int()
      .positive()
      .max(10000000)
      .optional(),
    // Legacy client admission only; new native settlement uses balance snapshots.
    EARN_AURORA_HISTORY_QUALIFIED: z.enum(["true", "false"]).optional(),
    EARN_ANVIL_PATH: z.string().min(1).optional(),
    EARN_CHAIN_IDS: z
      .string()
      .max(128)
      .transform((s) =>
        s === "" ? [] : s.split(",").map((id) => Number(id.trim())),
      )
      .pipe(
        z
          .array(earnChainSchema)
          .max(6)
          .refine((ids) => new Set(ids).size === ids.length),
      )
      .catch([])
      .optional(),
    // v3 is optional. Its bootstrap validates these independently so a failed
    // rollout cannot take down legacy balances, saved operations or public funding.
    EARN_VAULTS_JSON: z.string().max(262144).optional().catch(undefined),
    EARN_V3_PROVIDER_ASSETS_JSON: z
      .string()
      .max(65536)
      .optional()
      .catch(undefined),
    EARN_V3_EXECUTION_CONFIG_JSON: z
      .string()
      .max(262144)
      .optional()
      .catch(undefined),
    EARN_V3_GAS_ASSETS_JSON: z.string().max(16384).optional().catch(undefined),
    EARN_V3_BASE_SPONSOR_PINS_JSON: z
      .string()
      .max(8192)
      .optional()
      .catch(undefined),
    EARN_REGISTRY_MANIFEST_JSON: z
      .string()
      .max(1048576)
      .optional()
      .catch(undefined),
    EARN_REGISTRY_SIGNER_ADDRESS: z.string().optional().catch(undefined),
    EARN_AURORA_FEE_QUALIFICATION_JSON: z.string().min(1).max(16384).optional(),
    VAULT_CHAINS: vaultChainsEnvironment.optional(),
    CATALOG_CHAINS_JSON: jsonEnvironment(catalogChainsSchema).optional(),
    CATALOG_VAULTS_JSON: jsonEnvironment(catalogVaultsSchema).optional(),
    POSTMARK_SERVER_TOKEN: z.string().trim().min(1).optional(),
    POSTMARK_FROM: z.string().trim().min(1).optional(),
    POSTMARK_REPLY_TO: z.email().optional(),
    POSTMARK_MESSAGE_STREAM: z.string().trim().min(1).optional(),
    TELEGRAM_BOT_TOKEN: z.string().trim().min(1).optional(),
    TELEGRAM_CHAT_ID: z.string().regex(/^-[1-9]\d*$/).optional(),
    TELEGRAM_BOT_USERNAME: z.string().regex(/^[A-Za-z0-9_]{5,32}$/).optional(),
    TELEGRAM_WEBHOOK_SECRET: z.string().regex(/^[A-Za-z0-9_-]{32,256}$/).optional(),
    TELEGRAM_SIGNUP_OPERATOR_IDS: z.string().trim().regex(/^[1-9]\d*(\s*,\s*[1-9]\d*)*$/).optional(),
    MORPHO_API_URL: z
      .url()
      .refine((value) => value.startsWith("https://"))
      .optional(),
  })
  .superRefine((env, context) => {
    if (env.POSTMARK_SERVER_TOKEN && !env.POSTMARK_REPLY_TO) {
      context.addIssue({ code: "custom", path: ["POSTMARK_REPLY_TO"], message: "required with POSTMARK_SERVER_TOKEN" });
    }
    if (env.TELEGRAM_BOT_TOKEN && !env.TELEGRAM_CHAT_ID) {
      context.addIssue({ code: "custom", path: ["TELEGRAM_CHAT_ID"], message: "required with TELEGRAM_BOT_TOKEN" });
    }
    if (env.TELEGRAM_WEBHOOK_SECRET || env.TELEGRAM_SIGNUP_OPERATOR_IDS) {
      for (const key of ["TELEGRAM_WEBHOOK_SECRET", "TELEGRAM_SIGNUP_OPERATOR_IDS", "TELEGRAM_BOT_TOKEN",
        "TELEGRAM_BOT_USERNAME", "TELEGRAM_CHAT_ID"] as const) {
        if (!env[key]) context.addIssue({ code: "custom", path: [key], message: "required for the Telegram signup command" });
      }
    }
    const known = new Set(
      (env.VAULT_CHAINS
        ? [...defaultCatalogChains, ...(env.CATALOG_CHAINS_JSON ?? [])]
        : (env.CATALOG_CHAINS_JSON ?? defaultCatalogChains)
      ).map((chain) => chain.id),
    );
    if (env.VAULT_CHAINS?.some((id) => !known.has(id))) {
      context.addIssue({
        code: "custom",
        path: ["VAULT_CHAINS"],
        message: "unknown chain IDs require metadata in CATALOG_CHAINS_JSON",
      });
    }
    if (env.CATALOG_VAULTS_JSON?.some((vault) => !known.has(vault.chainId))) {
      context.addIssue({
        code: "custom",
        path: ["CATALOG_VAULTS_JSON"],
        message: env.VAULT_CHAINS
          ? "every vault must belong to a known catalog chain"
          : "every vault must belong to an enabled catalog chain",
      });
    }
  });

export type ApiEnv = z.infer<typeof apiEnvSchema>;

export function parseApiEnv(source: unknown): ApiEnv {
  const result = apiEnvSchema.safeParse(source);
  if (result.success) {
    return result.data;
  }
  const details = result.error.issues
    .map((issue) => {
      let key = "env";
      if (issue.path.length > 0) {
        key = issue.path.map(String).join(".");
      }
      return `${key}: ${issue.message}`;
    })
    .join("; ");
  throw new Error(`invalid env: ${details}`);
}
