import { Message } from '@/components/ui/message';
import type { AccountDeletionReceipt } from '@/lib/account-deletion-receipt';

export function AccountDeletionNotice({ receipt }: { receipt: AccountDeletionReceipt }) {
  return (
    <Message severity={receipt.revokeUnconfirmed || receipt.avatarCleanupFailed ? 'warn' : 'success'}>
      <p className="font-semibold">Account deleted</p>
      {receipt.revokeUnconfirmed && (
        <p>Sampolio could not confirm that all bank consents were revoked. Check access at your bank.</p>
      )}
      {receipt.avatarCleanupFailed && (
        <p>Sampolio could not remove the stored profile picture. Contact your Sampolio administrator for help.</p>
      )}
    </Message>
  );
}
