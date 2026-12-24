'use client';

import { useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Dropdown } from '@/components/ui/dropdown';
import { SelectButton } from '@/components/ui/select-button';
import { useToast } from '@/components/providers/toast-provider';
import { categorizeTransaction } from '@/lib/actions/spending';
import { formatDate } from '@/lib/constants';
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
  const id = useId();
  const toast = useToast();
  const [category, setCategory] = useState<string | null>(null);
  const [scope, setScope] = useState<'shop' | 'one'>('shop');
  const [saving, setSaving] = useState(false);

  useOnOpen(entry !== null, () => {
    setCategory(entry && entry.category !== UNCATEGORIZED ? entry.category : null);
    // A purchase sorted on its own stays that way; otherwise one tap sorts the shop.
    setScope(entry?.source === 'choice' ? 'one' : 'shop');
  }, entry?.txId);

  const save = async (next: string | null) => {
    if (!entry || saving) return;
    setSaving(true);
    const wholeShop = next !== null && scope === 'shop';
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
          <p className="text-sm text-muted-foreground">
            {entry.merchant}, {formatDate(entry.date)}
          </p>
          <div>
            <label htmlFor={`${id}-category`} className="mb-1 block text-sm font-medium">Category</label>
            <Dropdown
              inputId={`${id}-category`}
              className="w-full"
              value={category}
              options={categories.map((c) => ({ label: c, value: c }))}
              placeholder="Pick a category"
              filter
              onChange={({ value }) => setCategory(value)}
            />
          </div>
          <div>
            <span id={`${id}-scope`} className="mb-1 block text-sm font-medium">Use it for</span>
            <SelectButton
              aria-labelledby={`${id}-scope`}
              value={scope}
              allowEmpty={false}
              options={[
                { label: 'Everything from this shop', value: 'shop' },
                { label: 'Just this purchase', value: 'one' },
              ]}
              onChange={({ value }) => { if (value) setScope(value as 'shop' | 'one'); }}
            />
          </div>
        </div>
      )}
    </Dialog>
  );
}
