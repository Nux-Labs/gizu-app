import { earnChainNames, type EarnChainId } from "../earn/vaults";

type WalletDiscoveryFinding = {
  chainId: EarnChainId;
  cycle: number;
  role: "hold" | "invest" | "confidential";
  slot?: number;
  assets: string[];
};

export type WalletRecoveryStatus = {
  version: 1;
  phase: "idle" | "syncing" | "restoring" | "discovering" | "paused" | "ready" | "error";
  revision: number;
  synced: boolean;
  scannedThroughCycle: number;
  scannedCandidates?: number;
  canSyncCatalogue?: boolean;
  catalogueReadOnly?: boolean;
  savedSwapPhase?: string;
  findings?: WalletDiscoveryFinding[];
  scanTargetCycle: number;
  discoveredWallets: number;
  recoveryRequired: boolean;
  messageCode?: string;
};
export type WalletRecoveryCapabilities = { recovery: boolean; discovery: boolean };
export interface WalletRecoveryService {
  available(): Promise<WalletRecoveryCapabilities>;
  status(walletId: string): Promise<WalletRecoveryStatus>;
  sync(walletId: string): Promise<WalletRecoveryStatus>;
  restore(walletId: string): Promise<WalletRecoveryStatus>;
  discover(walletId: string, throughCycle: number): Promise<WalletRecoveryStatus>;
  cancel(walletId: string): Promise<WalletRecoveryStatus>;
}
function discoveryAssetLabel(asset: string): string {
  if (asset === "Private USDC" || asset === "Vault shares") return asset;
  if (/^eip155:[0-9]+:0x[0-9a-fA-F]{40}$/.test(asset)) return "Vault shares";
  return /^[A-Za-z][A-Za-z0-9.-]{0,11}$/.test(asset) ? asset : "Other asset";
}

export function parseWalletRecoveryStatus(value: unknown): WalletRecoveryStatus {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid wallet recovery status.");
  const row = value as Record<string, unknown>;
  const integer = (key: string, minimum: number, maximum = Number.MAX_SAFE_INTEGER) => {
    const n = row[key];
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < minimum || n > maximum)
      throw new Error("Invalid wallet recovery progress.");
    return n;
  };
  const phases: WalletRecoveryStatus["phase"][] = [
    "idle",
    "syncing",
    "restoring",
    "discovering",
    "paused",
    "ready",
    "error",
  ];
  if (
    row.version !== 1 ||
    !phases.includes(row.phase as WalletRecoveryStatus["phase"]) ||
    typeof row.synced !== "boolean" ||
    typeof row.recoveryRequired !== "boolean"
  )
    throw new Error("Invalid wallet recovery status.");
  const revision = integer("revision", 0);
  const scannedThroughCycle = integer("scannedThroughCycle", -1, 1_000_000);
  const scanTargetCycle = integer("scanTargetCycle", -1, 1_000_000);
  if (scannedThroughCycle > scanTargetCycle || (row.synced && revision === 0))
    throw new Error("Invalid wallet recovery progress.");
  const messageCodes = [
    "catalogueChanged",
    "incompatibleHistory",
    "backupUnavailable",
    "conflict",
    "tampered",
    "rollback",
    "reconciliationRequired",
    "scanIncomplete",
    "scanUnavailable",
    "cancelled",
    "storageUnavailable",
  ];
  const findings = row.findings;
  if (findings !== undefined && (!Array.isArray(findings) || findings.length > 50)) {
    throw new Error("Invalid wallet discovery findings.");
  }
  const parsedFindings = (findings as unknown[] | undefined)?.map((finding) => {
    const item = finding as Partial<WalletDiscoveryFinding> | null;
    if (
      !item ||
      typeof item.chainId !== "number" ||
      !Object.prototype.hasOwnProperty.call(earnChainNames, item.chainId) ||
      typeof item.cycle !== "number" ||
      !Number.isInteger(item.cycle) ||
      item.cycle < 0 ||
      item.cycle > scanTargetCycle ||
      (item.role !== "hold" && item.role !== "invest" && item.role !== "confidential") ||
      (item.slot !== undefined &&
        (!Number.isInteger(item.slot) || item.slot < 0 || item.slot > 4)) ||
      !Array.isArray(item.assets) ||
      item.assets.length === 0 ||
      !item.assets.every((asset) => typeof asset === "string")
    ) {
      throw new Error("Invalid wallet discovery finding.");
    }
    return {
      chainId: item.chainId,
      cycle: item.cycle,
      role: item.role,
      ...(item.slot !== undefined ? { slot: item.slot } : {}),
      assets: [...new Set(item.assets.map(discoveryAssetLabel))],
    };
  });
  return {
    version: 1,
    ...(row.canSyncCatalogue === true ? { canSyncCatalogue: true } : {}),
    phase: row.phase as WalletRecoveryStatus["phase"],
    revision,
    synced: row.synced,
    ...(row.catalogueReadOnly === true ? { catalogueReadOnly: true } : {}),
    ...(row.catalogueReadOnly === true &&
    typeof row.savedSwapPhase === "string" &&
    /^[A-Z][A-Z0-9_]{0,63}$/.test(row.savedSwapPhase)
      ? { savedSwapPhase: row.savedSwapPhase }
      : {}),
    scannedThroughCycle,
    ...(row.scannedCandidates !== undefined
      ? { scannedCandidates: integer("scannedCandidates", 0, 48_000_048) }
      : {}),
    ...(parsedFindings !== undefined ? { findings: parsedFindings } : {}),
    scanTargetCycle,
    discoveredWallets: integer("discoveredWallets", 0),
    recoveryRequired: row.recoveryRequired,
    ...(typeof row.messageCode === "string" && messageCodes.includes(row.messageCode)
      ? { messageCode: row.messageCode }
      : {}),
  };
}
export function recoveryScanBound(text: string): number | null {
  if (!/^(0|[1-9][0-9]{0,6})$/.test(text)) return null;
  const value = Number(text);
  return value <= 1_000_000 ? value : null;
}
