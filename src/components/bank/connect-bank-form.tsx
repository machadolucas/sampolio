'use client';

import { useEffect, useState } from 'react';
import { useToast } from '@/components/providers/toast-provider';
import { Button } from '@/components/ui/button';
import { Dropdown } from '@/components/ui/dropdown';
import { listBankAspsps, startBankConnection } from '@/lib/actions/bank';

/** Pick a bank and go there to approve read-only access. */
export function ConnectBankForm({ onCancel }: { onCancel?: () => void }) {
  const toast = useToast();
  const [banks, setBanks] = useState<{ label: string; value: string; country: string }[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);

  useEffect(() => {
    let active = true;
    void listBankAspsps('FI').catch(() => null).then((res) => {
      if (!active) return;
      if (res?.success && res.data) setBanks(res.data.map((a) => ({ label: a.name, value: a.name, country: a.country })));
      else toast.error('Error', 'Could not load banks. Please try again.');
    });
    return () => { active = false; };
  }, [toast]);

  const connect = async () => {
    if (!selected) return;
    setConnecting(true);
    const res = await startBankConnection({
      aspspName: selected,
      aspspCountry: banks.find((b) => b.value === selected)?.country ?? 'FI',
    }).catch(() => null);
    if (res?.success && res.data?.authUrl) {
      window.location.href = res.data.authUrl;
      return;
    }
    setConnecting(false);
    toast.error('Error', 'Could not start the bank connection. Please try again.');
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        You&apos;ll sign in at your bank and approve that Sampolio may read your balances and
        transactions. It can never make payments. To access older transaction history, your
        bank may ask you to sign in again.
      </p>
      <Dropdown
        value={selected}
        aria-label="Your bank"
        options={banks}
        onChange={(e) => setSelected(e.value)}
        placeholder={banks.length ? 'Select your bank' : 'Loading banks…'}
        filter
        className="w-full"
      />
      <div className="flex justify-end gap-2">
        {onCancel && <Button label="Cancel" text onClick={onCancel} />}
        <Button label="Continue to bank" disabled={!selected} loading={connecting} onClick={connect} />
      </div>
    </div>
  );
}
