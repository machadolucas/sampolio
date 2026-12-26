'use client';

import { useRef, useState } from 'react';
import { ChevronDown, X } from 'lucide-react';
import { useToast } from '@/components/providers/toast-provider';
import { Button } from '@/components/ui/button';
import { removeMerchantRule } from '@/lib/actions/spending';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import { useUndoToast } from '@/lib/hooks/use-undo-toast';
import { shopRuleKey } from '@/lib/spending';
import type { MerchantRule } from '@/types';

/** Rules are owned by the user. They can outlive every linked bank account. */
export function ShopRules({ rules, onRefresh }: { rules: MerchantRule[]; onRefresh: () => void }) {
  const toast = useToast();
  const announceDeleted = useUndoToast();
  const busy = useRef(false);
  const [removing, setRemoving] = useState<string | null>(null);
  if (!rules.length) return null;

  // Older imports may include several IDs for the same normalized name.
  // createCategorizer takes the last rule in this same list.
  const groups = new Map<string, MerchantRule[]>();
  for (const rule of rules) {
    const group = groups.get(rule.merchantKey);
    if (group) group.push(rule);
    else groups.set(rule.merchantKey, [rule]);
  }
  const duplicates = groups.size !== rules.length;

  const remove = async (rule: MerchantRule) => {
    if (busy.current) return;
    busy.current = true;
    setRemoving(rule.id);
    try {
      const result = await removeMerchantRule(rule.id, {
        merchantKey: rule.merchantKey, category: rule.category, updatedAt: rule.updatedAt ?? '',
      }).catch(() => null);
      if (!result?.success) {
        toast.error("Couldn't remove the rule", result?.error ?? 'Check your connection and try again.');
        onRefresh();
        return;
      }
      notifyDataChanged();
      announceDeleted(`Shop rule for ${rule.merchantName}`, result.data?.undoId);
    } finally {
      busy.current = false;
      setRemoving(null);
    }
  };

  return (
    <details className="group rounded-xl border border-border bg-card px-4 py-1">
      <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-2 font-medium">
        Shops you sorted ({rules.length})
        <ChevronDown size={18} className="shrink-0 group-open:rotate-180" aria-hidden />
      </summary>
      <p className="mb-2 text-sm text-muted-foreground">
        {duplicates
          ? 'Some shops have several rules. Keep one per shop. Removing the active rule can bring an older one back into use.'
          : 'Removing a rule keeps categories you chose for individual purchases.'}
      </p>
      <ul className="divide-y divide-border pb-2">
        {Array.from(groups.values()).map((group) => group.map((rule, index) => {
          const inactive = !shopRuleKey({ counterpartyName: rule.merchantName });
          return (
            <li key={rule.id} className="flex min-h-14 items-center gap-2 py-1 text-sm">
              <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <div className="font-medium">{rule.merchantName}</div>
                <div className="text-muted-foreground">
                  {rule.category}
                  {inactive ? ' · Inactive (no shop name)' : group.length > 1 && (index === group.length - 1 ? ' · Active' : ' · Overridden')}
                </div>
              </div>
              <Button
                icon={<X size={16} />}
                text
                severity="secondary"
                loading={removing === rule.id}
                disabled={removing !== null}
                aria-label={`Remove rule for ${rule.merchantName}, ${rule.category}`}
                onClick={() => void remove(rule)}
              />
            </li>
          );
        }))}
      </ul>
    </details>
  );
}
