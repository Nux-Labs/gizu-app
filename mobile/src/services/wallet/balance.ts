export interface WalletBalanceService {
  getBalance(address: string, signal: AbortSignal): Promise<string>;
}
