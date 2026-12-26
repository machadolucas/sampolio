'use client';

import { useId, useState } from 'react';
import { Dialog } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { DemoMoney } from '@/components/ui/demo-money';
import { InputNumber } from '@/components/ui/input-number';
import { Message } from '@/components/ui/message';
import { SelectButton } from '@/components/ui/select-button';
import { useToast } from '@/components/providers/toast-provider';
import { addToGoal } from '@/lib/actions/goals';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import { useFormSubmit } from '@/lib/hooks/use-form-submit';
import { useOnOpen } from '@/lib/hooks/use-on-open';
import type { Goal } from '@/types';

const DIRECTIONS = [
  { label: 'Add', value: 'add' },
  { label: 'Take out', value: 'take' },
];

/** One number to move a manual goal along, without the full editor. */
export function AddMoneyDialog({ goal, onHide }: { goal: Goal | null; onHide: () => void }) {
  const uid = useId();
  const toast = useToast();
  const [amount, setAmount] = useState<number | null>(null);
  const [direction, setDirection] = useState('add');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useOnOpen(goal !== null, () => {
    setAmount(null);
    setDirection('add');
    setError('');
  }, goal?.id);

  const save = async () => {
    if (!goal || saving) return;
    if (!amount || amount <= 0) return setError('Enter an amount');
    setSaving(true);
    setError('');
    const res = await addToGoal(goal.id, direction === 'add' ? amount : -amount).catch(() => null);
    setSaving(false);
    if (!res?.success) return setError(res?.error ?? 'Could not save. Check your connection and try again.');
    notifyDataChanged();
    toast.success(
      direction === 'add' ? 'Money added' : 'Money taken out',
      <>{goal.name}: <DemoMoney amount={res.data?.currentManualAmount ?? 0} currency={goal.currency} /></>,
    );
    onHide();
  };
  const onSubmit = useFormSubmit(save, { disabled: saving });

  return (
    <Dialog
      header={goal ? `${goal.emoji ? `${goal.emoji} ` : ''}${goal.name}` : ''}
      visible={goal !== null}
      onHide={onHide}
      modal
      style={{ width: '24rem' }}
      footer={
        <div className="flex justify-end gap-2">
          <Button type="button" label="Cancel" text severity="secondary" onClick={onHide} disabled={saving} />
          <Button type="submit" form={`${uid}-form`} label="Save" loading={saving} />
        </div>
      }
    >
      <form id={`${uid}-form`} onSubmit={onSubmit} noValidate className="space-y-3">
        <SelectButton aria-label="Direction" value={direction} options={DIRECTIONS} onChange={(e) => e.value && setDirection(e.value)} />
        <div>
          <label htmlFor={`${uid}-amount`} className="mb-1 block text-sm font-medium">Amount</label>
          <InputNumber
            inputId={`${uid}-amount`}
            value={amount}
            onValueChange={(e) => setAmount(e.value)}
            mode="currency"
            currency={goal?.currency ?? 'EUR'}
            locale="fi-FI"
            placeholder="0,00"
            autoFocus
            className="w-full"
            inputClassName="w-full text-2xl font-semibold"
          />
        </div>
        {error && <Message severity="error" text={error} />}
      </form>
    </Dialog>
  );
}
