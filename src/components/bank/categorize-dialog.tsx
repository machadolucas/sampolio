'use client';

import { useId, useState } from 'react';
import { useAppContext } from '@/components/layout/app-layout';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Dropdown } from '@/components/ui/dropdown';
import { SelectButton } from '@/components/ui/select-button';
import { useToast } from '@/components/providers/toast-provider';
import { categorizeTransaction } from '@/lib/actions/spending';
import { formatCurrency, formatDate } from '@/lib/constants';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import { useOnOpen } from '@/lib/hooks/use-on-open';
import { UNCATEGORIZED, type SpendingEntry } from '@/lib/spending';

/** Put one purchase, or everything from its shop, in another category. */
export function CategorizeDialog({
  entry,
  categories,
  onHide,
}: {
  entry: SpendingEntry | null;
  categories: string[];
  onHide: () => void;
}) {
  useAppContext();
  const id = useId();
  const toast = useToast();
  const [category, setCategory] = useState<string | null>(null);
  const [scope, setScope] = useState<'shop' | 'one'>('shop');
  const [saving, setSaving] = useState(false);

  useOnOpen(entry !== null, () => {
    setCategory(entry && entry.category !== UNCATEGORIZED ? entry.category : null);
    // A purchase sorted on its own stays that way; otherwise one tap sorts the shop.
    setScope(entry?.unidentifiedMerchant || entry?.source === 'choice' ? 'one' : 'shop');
  }, entry && `${entry.linkedAccountId}:${entry.txId}`);

  const save = async (next: string | null) => {
    if (!entry || saving) return;
    setSaving(true);
    const wholeShop = next !== null && !entry.unidentifiedMerchant && scope === 'shop';
    const res = await categorizeTransaction({
      linkedAccountId: entry.linkedAccountId, txId: entry.txId, category: next, applyToShop: wholeShop,
    }).catch(() => null);
    setSaving(false);
    if (!res?.success) {
      toast.error("Couldn't save the category", res?.error ?? 'Check your connection and try again.');
      return;
    }
    notifyDataChanged();
    toast.success(next === null ? 'Back to automatic' : wholeShop ? `${entry.merchant} now counts as ${next}` : `Moved to ${next}`);
    onHide();
  };

  return (
    <Dialog
      header="Change category"
      visible={entry !== null}
      draft={{ category, scope }}
      closable={!saving}
      closeOnEscape={!saving}
      onHide={onHide}
      style={{ width: '26rem' }}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          {entry?.source === 'choice' && (
            <Button label="Back to automatic" text severity="secondary" disabled={saving} onClick={() => void save(null)} />
          )}
          <Button label="Save" loading={saving} disabled={!category} onClick={() => void save(category)} />
        </div>
      }
    >
      {entry && (
        <div className="space-y-4">
          <div className="rounded-xl bg-muted p-3 [overflow-wrap:anywhere]">
            <p className="font-medium">{entry.merchant}</p>
            <p className="mt-1 text-sm text-muted-foreground">
              {formatDate(entry.date)} · {entry.accountLabel}
            </p>
            <p className="mt-1 font-semibold tabular-nums">
              {entry.amount < 0 && 'Refund '}{formatCurrency(Math.abs(entry.amount), entry.currency)}
              {entry.myShare !== undefined && entry.myShare !== entry.amount && (
                <span className="text-sm font-normal text-muted-foreground"> · Your share {formatCurrency(entry.myShare, entry.currency)}</span>
              )}
            </p>
          </div>
          <div>
            <label htmlFor={`${id}-category`} className="mb-1 block text-sm font-medium">Category</label>
            <Dropdown
              inputId={`${id}-category`}
              className="w-full"
              disabled={saving}
              value={category}
              options={categories.map((c) => ({ label: c, value: c }))}
              placeholder="Pick a category"
              filter
              onChange={({ value }) => setCategory(value)}
            />
          </div>
          {entry.unidentifiedMerchant ? (
            <p className="text-sm text-muted-foreground">Only this purchase will change. The bank did not identify a shop.</p>
          ) : <div>
            <span id={`${id}-scope`} className="mb-1 block text-sm font-medium">Use it for</span>
            <SelectButton
              aria-labelledby={`${id}-scope`}
              disabled={saving}
              className="grid w-full grid-cols-2"
              value={scope}
              allowEmpty={false}
              options={[
                { label: 'All at this shop', value: 'shop' },
                { label: 'Just this purchase', value: 'one' },
              ]}
              onChange={({ value }) => { if (value) setScope(value as 'shop' | 'one'); }}
            />
            {scope === 'shop' && (
              <p className="mt-2 text-sm text-muted-foreground">
                Applies to past and future purchases from this shop across your accounts. Other individual choices stay in place.
              </p>
            )}
          </div>}
        </div>
      )}
    </Dialog>
  );
}
