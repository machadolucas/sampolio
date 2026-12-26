import type { AccountDeletionOutcome } from '@/types';

export type AccountDeletionReceipt = AccountDeletionOutcome;

const RECEIPT_KEY = 'sampolio-account-deletion';
const RECEIPT_MAX_AGE_MS = 5 * 60 * 1000;

export function saveAccountDeletionReceipt({ revokeUnconfirmed, avatarCleanupFailed }: AccountDeletionReceipt): boolean {
  try {
    window.sessionStorage.setItem(RECEIPT_KEY, JSON.stringify({
      revokeUnconfirmed,
      avatarCleanupFailed,
      createdAt: Date.now(),
    }));
    return true;
  } catch {
    return false;
  }
}

export function takeAccountDeletionReceipt(): AccountDeletionReceipt | null {
  try {
    const raw = window.sessionStorage.getItem(RECEIPT_KEY);
    if (!raw) return null;
    window.sessionStorage.removeItem(RECEIPT_KEY);
    const receipt = JSON.parse(raw) as Partial<AccountDeletionReceipt & { createdAt: number }> | null;
    if (!receipt || typeof receipt.revokeUnconfirmed !== 'boolean' || typeof receipt.avatarCleanupFailed !== 'boolean'
      || typeof receipt.createdAt !== 'number' || !Number.isFinite(receipt.createdAt)) return null;
    const age = Date.now() - receipt.createdAt;
    if (age < 0 || age > RECEIPT_MAX_AGE_MS) return null;
    return { revokeUnconfirmed: receipt.revokeUnconfirmed, avatarCleanupFailed: receipt.avatarCleanupFailed };
  } catch {
    return null;
  }
}

export function goToSignIn(): void {
  window.location.replace('/auth/signin');
}
