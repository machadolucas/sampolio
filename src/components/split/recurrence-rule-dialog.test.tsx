// @vitest-environment jsdom
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { updateSplitRecurrenceRule } from '@/lib/actions/split-groups';
import type { SplitDraft } from '@/lib/split-draft';
import type { SplitRecurrenceRule } from '@/types';
import { RecurrenceRuleDialog } from './recurrence-rule-dialog';
import { saveWithRecurrenceReview } from './recurrence-review';

vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, footer }: { children: ReactNode; footer: ReactNode }) => (
    <div role="dialog">{children}<footer>{footer}</footer></div>
  ),
}));
vi.mock('@/components/ui/input-number', () => ({
  InputNumber: ({ value, onValueChange }: { value: number; onValueChange: (event: { value: number }) => void }) => (
    <input value={value ?? ''} onChange={(event) => onValueChange({ value: Number(event.target.value) })} />
  ),
}));
vi.mock('@/components/ui/dropdown', () => ({ Dropdown: () => null }));
vi.mock('@/components/ui/calendar', () => ({
  Calendar: ({ onChange, 'aria-label': label }: { onChange: (event: { value: null }) => void; 'aria-label': string }) => (
    <button type="button" onClick={() => onChange({ value: null })}>Clear {label}</button>
  ),
}));
vi.mock('@/components/ui/button', () => ({
  Button: ({ label, onClick, type = 'button', form, disabled, loading }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; loading?: boolean }) => (
    <button type={type} form={form} onClick={onClick} disabled={disabled || loading}>{label}</button>
  ),
}));
vi.mock('@/components/ui/message', () => ({ Message: ({ text }: { text: string }) => <p role="alert">{text}</p> }));
vi.mock('@/components/providers/toast-provider', () => ({ useToast: () => ({ error: vi.fn() }) }));
vi.mock('@/lib/hooks/use-media-query', () => ({ useIsMobile: () => true }));
vi.mock('@/lib/hooks/use-data-refresh', () => ({ notifyDataChanged: vi.fn() }));
vi.mock('@/lib/actions/split-groups', () => ({ createSplitRecurrenceRule: vi.fn(), updateSplitRecurrenceRule: vi.fn() }));
vi.mock('./recurrence-review', () => ({ saveWithRecurrenceReview: vi.fn() }));
vi.mock('./split-editor', async () => ({
  ...(await import('@/lib/split-draft')),
  SplitEditor: ({ value, onChange }: { value: SplitDraft; onChange: (next: SplitDraft) => void }) => (
    <button type="button" onClick={() => onChange({ ...value, preset: 'me-equal' })}>You paid, split equally</button>
  ),
}));

const members = [
  { userId: 'alex', name: 'Alex', email: 'alex@example.com', role: 'owner' as const },
  { userId: 'sam', name: 'Sam', email: 'sam@example.com', role: 'member' as const },
];
const rule: SplitRecurrenceRule = {
  id: 'rule-1', title: 'Broadband', category: 'Services', amountCents: 5000,
  currency: 'EUR', split: { paidByUserId: 'alex', splitMode: 'shares', splitConfig: { alex: 1, sam: 3 } },
  interval: 'monthly', anchorDate: '2026-03-01', endDate: '2026-12-01', isActive: false,
  createdAt: '2026-03-01T10:00:00Z', updatedAt: '2026-03-01T10:00:00Z',
};

function renderRule(openingRule = rule) {
  const props = { visible: true, groupId: 'group-1', currency: 'EUR' as const, myId: 'alex', members, onSaved: vi.fn(), onHide: vi.fn() };
  const view = render(<RecurrenceRuleDialog {...props} rule={openingRule} />);
  return { view, props };
}

function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}

function save() {
  const footer = screen.getByRole('dialog').querySelector('footer')!;
  fireEvent.click(within(footer).getByRole('button', { name: 'Save' }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(saveWithRecurrenceReview).mockImplementation((attempt) => attempt(undefined));
  vi.mocked(updateSplitRecurrenceRule).mockResolvedValue({ success: true });
});

it('keeps the opening revision and weighted split when editing details despite a refresh', async () => {
  const { view, props } = renderRule();
  expect(screen.getByText('Weighted shares for selected members')).toBeVisible();
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Home broadband' } });
  const refreshedRule = { ...rule, title: 'Remote edit', updatedAt: '2026-03-02T10:00:00Z' };
  view.rerender(<RecurrenceRuleDialog {...props} rule={refreshedRule} />);
  click('Change split');
  click('Keep saved split');
  save();
  await waitFor(() => expect(updateSplitRecurrenceRule).toHaveBeenCalledWith('group-1', 'rule-1', {
    title: 'Home broadband', expectedUpdatedAt: rule.updatedAt, reviewedMemberIds: ['alex', 'sam'],
  }));
});

it('warns about a former payer and leaves the stored split alone when only clearing the end date', async () => {
  renderRule({ ...rule, split: { paidByUserId: 'former', splitMode: 'equal' } });
  expect(screen.getByText('The payer is no longer in this group. Choose a current member to pay.')).toBeVisible();
  click('Clear Ends');
  click('Change split');
  save();
  await waitFor(() => expect(updateSplitRecurrenceRule).toHaveBeenCalledWith('group-1', 'rule-1', {
    endDate: null, expectedUpdatedAt: rule.updatedAt, reviewedMemberIds: ['alex', 'sam'],
  }));
});

it('allows a new amount with the same weighted shares', async () => {
  renderRule();
  fireEvent.change(screen.getByLabelText('Amount per occurrence'), { target: { value: '60' } });
  save();
  await waitFor(() => expect(updateSplitRecurrenceRule).toHaveBeenCalledWith('group-1', 'rule-1', {
    amountCents: 6000, expectedUpdatedAt: rule.updatedAt, reviewedMemberIds: ['alex', 'sam'],
  }));
});

it('closes without submitting when the split controls were only opened for review', async () => {
  const { props: { onHide } } = renderRule();
  click('Change split');
  save();
  await waitFor(() => expect(onHide).toHaveBeenCalledOnce());
  expect(saveWithRecurrenceReview).not.toHaveBeenCalled();
  expect(updateSplitRecurrenceRule).not.toHaveBeenCalled();
});

it('requires a new roster review without discarding changes to the description', async () => {
  const { view, props } = renderRule();
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Home broadband' } });
  view.rerender(<RecurrenceRuleDialog {...props} rule={rule} members={members.slice(0, 1)} />);
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('Group members changed');
  click('Review new split');
  expect(screen.getByLabelText('Description')).toHaveValue('Home broadband');
  click('You paid, split equally');
  save();
  await waitFor(() => expect(updateSplitRecurrenceRule).toHaveBeenCalledWith('group-1', 'rule-1', {
    title: 'Home broadband', split: { paidByUserId: 'alex', splitMode: 'equal' },
    expectedUpdatedAt: rule.updatedAt, reviewedMemberIds: ['alex'],
  }));
});

it('requires compatible fixed shares or an explicit split replacement when the amount changes', async () => {
  renderRule({ ...rule, split: { paidByUserId: 'alex', splitMode: 'exact', splitConfig: { alex: 2000, sam: 3000 } } });
  fireEvent.change(screen.getByLabelText('Amount per occurrence'), { target: { value: '60' } });
  save();
  expect(await screen.findByRole('alert')).toHaveTextContent('The fixed shares must add up to the expense amount.');
  expect(updateSplitRecurrenceRule).not.toHaveBeenCalled();
  click('Change split');
  click('You paid, split equally');
  save();
  await waitFor(() => expect(updateSplitRecurrenceRule).toHaveBeenCalledWith('group-1', 'rule-1', {
    amountCents: 6000, split: { paidByUserId: 'alex', splitMode: 'equal' },
    expectedUpdatedAt: rule.updatedAt, reviewedMemberIds: ['alex', 'sam'],
  }));
});

it('keeps the draft and allows retry after a canceled review or failed save', async () => {
  const { props: { onHide } } = renderRule();
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Home broadband' } });
  vi.mocked(saveWithRecurrenceReview).mockResolvedValueOnce(null);
  save();
  await waitFor(() => expect(saveWithRecurrenceReview).toHaveBeenCalledTimes(1));
  expect(onHide).not.toHaveBeenCalled();
  vi.mocked(updateSplitRecurrenceRule).mockRejectedValueOnce(new Error('Connection interrupted'));
  save();
  expect(await screen.findByRole('alert')).toHaveTextContent('Connection interrupted');
  expect(screen.getByLabelText('Description')).toHaveValue('Home broadband');
  save();
  await waitFor(() => expect(onHide).toHaveBeenCalledOnce());
});
