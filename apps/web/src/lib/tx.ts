import type { Abi, Address, Hex, PublicClient, TransactionReceipt, WalletClient } from 'viem';
import { walletError } from './wallet.tsx';

/** Simulate first (a revert is reported before the wallet pops up), then send and wait. */
export async function sendTx(
  pub: PublicClient,
  w: WalletClient,
  call: { address: Address; abi: Abi; functionName: string; args: readonly unknown[] },
): Promise<TransactionReceipt> {
  const account = w.account!;
  try {
    await pub.simulateContract({ ...call, account } as never);
  } catch (e) {
    throw new Error(`This transaction would fail: ${walletError(e)}`);
  }
  const hash: Hex = await w.writeContract({ ...call, account, chain: w.chain } as never);
  const rcpt = await pub.waitForTransactionReceipt({ hash });
  if (rcpt.status !== 'success') throw new Error(`Transaction reverted (${hash})`);
  return rcpt;
}
