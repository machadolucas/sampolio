// @vitest-environment jsdom
import React from 'react';
import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SettleUpDialog } from './settle-up-dialog';
import { SplitExpenseDialog } from './split-expense-dialog';
import { maskMoney, setDemoMask } from '@/lib/demo-mode';

vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ visible, children, footer, onHide }: { visible: boolean; children: React.ReactNode; footer?: React.ReactNode; onHide: () => void }) =>
    visible ? <div role="dialog"><button onClick={onHide}>Close dialog</button>{children}<footer>{footer}</footer></div> : null,
}));
vi.mock('@/components/ui/page-header', () => ({ ControlGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('@/components/ui/input-number', () => ({
  InputNumber: ({ value, onValueChange }: { value: number | null; onValueChange: (event: { value: number | null }) => void }) => (
    <input aria-label="Amount" value={value ?? ''} onChange={(event) => onValueChange({ value: Number(event.target.value) })} />
  ),
}));
vi.mock('@/components/ui/input-text', () => ({ InputText: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} /> }));
vi.mock('@/components/ui/dropdown', () => ({
  Dropdown: ({ value, options, onChange, 'aria-label': label }: {
    value: string;
    options: (string | { value: string; label: string })[];
    onChange: (event: { value: string }) => void;
    'aria-label'?: string;
  }) => (
    <select aria-label={label} value={value} onChange={(event) => onChange({ value: event.target.value })}>
      {options.map((option) => typeof option === 'string'
        ? <option key={option} value={option}>{option}</option>
        : <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  ),
}));
vi.mock('@/components/ui/calendar', () => ({
  Calendar: ({ onChange }: { onChange: (event: { value: Date }) => void }) => (
    <input type="date" aria-label="Date" onChange={(event) => onChange({ value: new Date(`${event.target.value}T00:00:00`) })} />
  ),
}));
vi.mock('@/components/ui/button', () => ({
  Button: ({ label, onClick, loading, disabled }: { label: string; onClick?: () => void; loading?: boolean; disabled?: boolean }) => (
    <button type="button" onClick={onClick} disabled={loading || disabled}>{label}</button>
  ),
}));
vi.mock('@/components/ui/message', () => ({ Message: ({ text }: { text: string }) => <div role="alert">{text}</div> }));
const { toastError, requestConfirmation, draftFromExpense, resolveDraftSpec } = vi.hoisted(() => ({
  toastError: vi.fn(),
  requestConfirmation: vi.fn(),
  draftFromExpense: vi.fn(() => ({ paidByUserId: 'alex', splitMode: 'equal' })),
  resolveDraftSpec: vi.fn(() => ({ spec: { paidByUserId: 'alex', splitMode: 'equal' } })),
}));
vi.mock('@/components/providers/toast-provider', () => ({ useToast: () => ({ error: toastError }) }));
vi.mock('@/components/layout/app-layout', () => ({ useAppContext: () => undefined }));
vi.mock('@/components/ui/confirm-dialog', () => ({ requestConfirmation }));
vi.mock('@/lib/hooks/use-media-query', () => ({ useIsMobile: () => false }));
vi.mock('@/lib/hooks/use-user-profiles', () => ({ useUserProfiles: () => ({}) }));
vi.mock('@/components/ui/user-avatar', () => ({ UserAvatar: () => <span /> }));
vi.mock('./split-editor', () => ({
  SplitEditor: () => <div data-testid="split-editor" />,
  emptyDraft: () => ({ paidByUserId: 'alex', splitMode: 'equal' }),
  draftFromExpense,
  resolveDraftSpec,
}));
vi.mock('@/lib/actions/split-groups', () => ({
  recordSettleUp: vi.fn(),
  createSplitExpense: vi.fn(),
  updateSplitExpense: vi.fn(),
}));
vi.mock('@/lib/hooks/use-data-refresh', () => ({ notifyDataChanged: vi.fn() }));

const members = [
  { userId: 'alex', name: 'Alex', email: 'alex@example.com', role: 'owner' as const },
  { userId: 'sam', name: 'Sam', email: 'sam@example.com', role: 'member' as const },
];

it('keeps settlement edits when refreshed balances and member objects arrive while open', () => {
  const props = {
    visible: true,
    onHide: vi.fn(),
    groupId: 'group-1',
    members,
    currency: 'EUR' as const,
    myId: 'alex',
    balances: [
      { userId: 'alex', name: 'Alex', netCents: -10_000 },
      { userId: 'sam', name: 'Sam', netCents: 10_000 },
    ],
    onSaved: vi.fn(),
  };
  const view = render(<SettleUpDialog {...props} />);
  fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '12.34' } });
  const selects = screen.getAllByRole('combobox');
  fireEvent.change(selects[0], { target: { value: 'sam' } });
  fireEvent.change(selects[1], { target: { value: 'alex' } });

  view.rerender(<SettleUpDialog
    {...props}
    members={members.map((member) => ({ ...member }))}
    balances={[
      { userId: 'alex', name: 'Alex', netCents: 4_000 },
      { userId: 'sam', name: 'Sam', netCents: -4_000 },
    ]}
  />);

  expect(screen.getByLabelText('Amount')).toHaveValue('12.34');
  expect(screen.getAllByRole('combobox').map((select) => (select as HTMLSelectElement).value)).toEqual(['sam', 'alex']);
});

it('keeps an expense draft when the same saved row and member list are refreshed', () => {
  const expense = {
    kind: 'expense' as const,
    id: 'expense-1',
    groupId: 'group-1',
    date: '2026-10-10',
    currency: 'EUR' as const,
    netByUserId: { alex: 500, sam: -500 },
    source: 'manual' as const,
    createdByUserId: 'alex',
    createdAt: '2026-10-10T10:00:00.000Z',
    updatedAt: '2026-10-10T10:00:00.000Z',
    title: 'Saved title',
    category: 'General',
    amountCents: 1_000,
    paidBy: [{ userId: 'alex', amountCents: 1_000 }],
    owed: [{ userId: 'alex', amountCents: 500 }, { userId: 'sam', amountCents: 500 }],
  };
  const props = {
    visible: true,
    onHide: vi.fn(),
    groupId: 'group-1',
    members,
    currency: 'EUR' as const,
    myId: 'alex',
    expense,
    onSaved: vi.fn(),
  };
  const view = render(<SplitExpenseDialog {...props} />);
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Unsaved draft title' } });
  fireEvent.click(screen.getByRole('button', { name: 'Change amount or split' }));
  fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '18.75' } });

  view.rerender(<SplitExpenseDialog
    {...props}
    expense={{ ...expense, title: 'Fresh server title', updatedAt: '2026-11-01T00:00:00.000Z' }}
    members={members.map((member) => ({ ...member }))}
  />);

  expect(screen.getByLabelText('Description')).toHaveValue('Unsaved draft title');
  expect(screen.getByLabelText('Amount')).toHaveValue('18.75');
});

const editedExpense = {
  kind: 'expense' as const, id: 'expense-1', groupId: 'group-1', date: '2026-10-10', currency: 'EUR' as const,
  netByUserId: { alex: 500, sam: -500 }, source: 'manual' as const, createdByUserId: 'alex',
  createdAt: '2026-10-10T10:00:00.000Z', updatedAt: '2026-10-10T10:00:00.000Z',
  title: 'Saved title', category: 'General', amountCents: 1000,
  paidBy: [{ userId: 'alex', amountCents: 1000 }],
  owed: [{ userId: 'alex', amountCents: 500 }, { userId: 'sam', amountCents: 500 }],
};
const editorProps = { visible: true, onHide: vi.fn(), groupId: 'group-1', members, currency: 'EUR' as const, myId: 'alex', onSaved: vi.fn() };

it('keeps the recorded shares and submits only changed details against the opening row', async () => {
  const { updateSplitExpense } = await import('@/lib/actions/split-groups');
  vi.mocked(updateSplitExpense).mockClear().mockResolvedValueOnce({ success: true });
  draftFromExpense.mockClear();
  resolveDraftSpec.mockClear();
  const expense = { ...editedExpense, note: 'Opening note' };
  const view = render(<SplitExpenseDialog {...editorProps} expense={expense} />);
  const summary = screen.getByRole('region', { name: 'Recorded split' });
  expect(summary).toHaveTextContent('Paid by');
  expect(summary).toHaveTextContent('Shares of the expense');
  expect(within(summary).getAllByText('€5,00')).toHaveLength(2);
  expect(screen.queryByLabelText('Amount')).not.toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-11-02' } });
  fireEvent.change(screen.getByLabelText('Note (optional)'), { target: { value: '' } });
  view.rerender(<SplitExpenseDialog
    {...editorProps}
    expense={{ ...expense, title: 'Updated elsewhere', amountCents: 2_500 }}
    members={[members[0]]}
  />);
  expect(summary).toHaveTextContent('Former member');
  expect(within(summary).queryByText('€25,00')).not.toBeInTheDocument();
  expect(screen.queryByText(/Group members changed/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));

  await waitFor(() => expect(updateSplitExpense).toHaveBeenCalledWith(
    'group-1', expense.id, {
      preserveSplit: true,
      original: { title: expense.title, category: expense.category, date: expense.date, note: 'Opening note' },
      changes: { date: '2026-11-02', note: null },
    },
  ));
  expect(draftFromExpense).not.toHaveBeenCalled();
  expect(resolveDraftSpec).not.toHaveBeenCalled();
});

it('lets the user keep a recorded split after trying to change it', async () => {
  const { updateSplitExpense } = await import('@/lib/actions/split-groups');
  vi.mocked(updateSplitExpense).mockClear().mockResolvedValueOnce({ success: true });
  render(<SplitExpenseDialog {...editorProps} expense={editedExpense} />);
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'New title' } });
  fireEvent.click(screen.getByRole('button', { name: 'Change amount or split' }));
  fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '28' } });
  fireEvent.click(screen.getByRole('button', { name: 'Keep recorded split' }));
  expect(screen.queryByLabelText('Amount')).not.toBeInTheDocument();
  expect(screen.getByLabelText('Description')).toHaveValue('New title');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(updateSplitExpense).toHaveBeenCalledWith(
    'group-1', editedExpense.id, expect.objectContaining({ preserveSplit: true, changes: { title: 'New title' } }),
  ));
});

it('requires a new roster review for an explicit allocation edit', async () => {
  const { updateSplitExpense } = await import('@/lib/actions/split-groups');
  vi.mocked(updateSplitExpense).mockClear().mockResolvedValueOnce({ success: true });
  requestConfirmation.mockClear();
  const view = render(<SplitExpenseDialog {...editorProps} expense={editedExpense} />);
  fireEvent.click(screen.getByRole('button', { name: 'Change amount or split' }));
  view.rerender(<SplitExpenseDialog {...editorProps} expense={editedExpense} members={[members[0]]} />);
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  expect(screen.getByText(/Former members’ balances must stay the same/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Review new split' }));
  fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '42' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(updateSplitExpense).toHaveBeenCalledWith(
    'group-1', editedExpense.id, expect.objectContaining({
      amountCents: 4200,
      expectedUpdatedAt: editedExpense.updatedAt,
      reviewedMemberIds: ['alex'],
    }),
  ));
  expect(requestConfirmation).not.toHaveBeenCalled();
});

const importedExpense = { ...editedExpense, source: 'import' as const, paidBy: undefined, owed: undefined };

it('shows only imported balances and lets a zero-cost import be renamed', async () => {
  const { updateSplitExpense } = await import('@/lib/actions/split-groups');
  vi.mocked(updateSplitExpense).mockClear().mockResolvedValueOnce({ success: true });
  const expense = { ...importedExpense, amountCents: 0, category: 'Imported category' };
  render(<SplitExpenseDialog {...editorProps} expense={expense} />);
  const summary = screen.getByRole('region', { name: 'Recorded split' });
  expect(summary).toHaveTextContent('Recorded balances');
  expect(summary).toHaveTextContent('Get back €5,00');
  expect(summary).toHaveTextContent('Owes €5,00');
  expect(summary).not.toHaveTextContent('Paid by');
  expect(screen.getByLabelText('Category')).toHaveValue('Imported category');
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Corrected import' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(updateSplitExpense).toHaveBeenCalledWith(
    'group-1', expense.id, expect.objectContaining({ preserveSplit: true, changes: { title: 'Corrected import' } }),
  ));
});

it('masks monetary values in the recorded split in Demo mode', () => {
  setDemoMask(true);
  try {
    render(<SplitExpenseDialog {...editorProps} expense={importedExpense} />);
    const summary = screen.getByRole('region', { name: 'Recorded split' });
    expect(summary).toHaveTextContent(maskMoney('€', false));
    expect(summary).not.toHaveTextContent('€5,00');
    expect(summary).not.toHaveTextContent('€10,00');
  } finally {
    setDemoMask(false);
  }
});

it('looking at the allocation controls does not mean the user changed a split', async () => {
  const { updateSplitExpense } = await import('@/lib/actions/split-groups');
  vi.mocked(updateSplitExpense).mockClear().mockResolvedValueOnce({ success: true });
  render(<SplitExpenseDialog {...editorProps} expense={editedExpense} />);
  fireEvent.click(screen.getByRole('button', { name: 'Change amount or split' }));
  fireEvent.change(screen.getByLabelText('Note (optional)'), { target: { value: 'Shared lunch' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(updateSplitExpense).toHaveBeenCalledWith(
    'group-1', editedExpense.id, expect.objectContaining({ preserveSplit: true, changes: { note: 'Shared lunch' } }),
  ));
});

it('asks before replacing imported balances and uses the opening revision on confirmation', async () => {
  const { updateSplitExpense } = await import('@/lib/actions/split-groups');
  vi.mocked(updateSplitExpense).mockClear().mockResolvedValueOnce({ success: true });
  requestConfirmation.mockClear().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const view = render(<SplitExpenseDialog {...editorProps} expense={importedExpense} />);
  fireEvent.click(screen.getByRole('button', { name: 'Change amount or split' }));
  fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '18.75' } });
  view.rerender(<SplitExpenseDialog {...editorProps} expense={{ ...importedExpense, updatedAt: '2026-11-01T00:00:00.000Z' }} />);

  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
  expect(requestConfirmation).toHaveBeenCalledWith(expect.objectContaining({ acceptLabel: 'Replace balances', defaultFocus: 'reject' }));
  expect(updateSplitExpense).not.toHaveBeenCalled();
  expect(screen.getByLabelText('Amount')).toHaveValue('18.75');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(updateSplitExpense).toHaveBeenCalledWith(
    'group-1', importedExpense.id, expect.objectContaining({
      confirmReplaceImported: true,
      amountCents: 1875,
      reviewedMemberIds: ['alex', 'sam'],
      expectedUpdatedAt: importedExpense.updatedAt,
    }),
  ));
});

it('shows delete only for an existing expense with a delete callback', () => {
  const onDelete = vi.fn();
  const view = render(<SplitExpenseDialog {...editorProps} onDelete={onDelete} />);
  expect(screen.queryByRole('button', { name: 'Delete expense' })).not.toBeInTheDocument();
  view.rerender(<SplitExpenseDialog {...editorProps} expense={editedExpense} onDelete={onDelete} />);
  expect(screen.getByRole('button', { name: 'Delete expense' })).toBeInTheDocument();
  view.rerender(<SplitExpenseDialog {...editorProps} expense={editedExpense} />);
  expect(screen.queryByRole('button', { name: 'Delete expense' })).not.toBeInTheDocument();
});

it('cancels without saving', async () => {
  const { updateSplitExpense } = await import('@/lib/actions/split-groups');
  vi.mocked(updateSplitExpense).mockClear();
  const onHide = vi.fn();
  render(<SplitExpenseDialog {...editorProps} expense={editedExpense} onHide={onHide} />);
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Draft' } });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(onHide).toHaveBeenCalledTimes(1);
  expect(updateSplitExpense).not.toHaveBeenCalled();
});

it('keeps a draft on cancelled or failed delete and closes only on success', async () => {
  const onHide = vi.fn();
  const onDelete = vi.fn().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('Delete failed')).mockResolvedValueOnce(true);
  render(<SplitExpenseDialog {...editorProps} expense={editedExpense} onHide={onHide} onDelete={onDelete} />);
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Draft' } });
  fireEvent.click(screen.getByRole('button', { name: 'Delete expense' }));
  await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Delete expense' })).not.toBeDisabled());
  expect(onHide).not.toHaveBeenCalled();
  expect(screen.getByLabelText('Description')).toHaveValue('Draft');
  fireEvent.click(screen.getByRole('button', { name: 'Delete expense' }));
  expect(await screen.findByText('Delete failed')).toBeInTheDocument();
  expect(screen.getByLabelText('Description')).toHaveValue('Draft');
  fireEvent.click(screen.getByRole('button', { name: 'Delete expense' }));
  await waitFor(() => expect(onHide).toHaveBeenCalledTimes(1));
});

it('blocks conflicting actions while deletion is pending', async () => {
  let resolve!: (value: boolean) => void;
  const onDelete = vi.fn(() => new Promise<boolean>(r => { resolve = r; }));
  const onHide = vi.fn();
  render(<SplitExpenseDialog {...editorProps} expense={editedExpense} onHide={onHide} onDelete={onDelete} />);
  fireEvent.click(screen.getByRole('button', { name: 'Delete expense' }));
  fireEvent.click(screen.getByRole('button', { name: 'Delete expense' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
  expect(onDelete).toHaveBeenCalledTimes(1);
  expect(onHide).not.toHaveBeenCalled();
  resolve(false);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Delete expense' })).not.toBeDisabled());
});

it('recovers from a thrown save without closing or losing the draft', async () => {
  const { updateSplitExpense } = await import('@/lib/actions/split-groups');
  vi.mocked(updateSplitExpense).mockRejectedValueOnce(new Error('Save failed'));
  const onHide = vi.fn();
  render(<SplitExpenseDialog {...editorProps} expense={editedExpense} onHide={onHide} />);
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Draft' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Save failed')).toBeInTheDocument();
  expect(screen.getByLabelText('Description')).toHaveValue('Draft');
  expect(screen.getByRole('button', { name: 'Save' })).not.toBeDisabled();
  expect(onHide).not.toHaveBeenCalled();
});

it('announces a rejected save response and preserves the draft', async () => {
  const { updateSplitExpense } = await import('@/lib/actions/split-groups');
  vi.mocked(updateSplitExpense).mockResolvedValueOnce({ success: false, error: 'Save rejected' });
  toastError.mockClear();
  const onHide = vi.fn();
  render(<SplitExpenseDialog {...editorProps} expense={editedExpense} onHide={onHide} />);
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Draft' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Save rejected')).toBeInTheDocument();
  expect(toastError).toHaveBeenCalledWith('Could not save expense', 'Save rejected');
  expect(screen.getByLabelText('Description')).toHaveValue('Draft');
  expect(onHide).not.toHaveBeenCalled();
});

it('prefills a payment to the person who is really owed in a group of three', () => {
  const three = [...members, { userId: 'kim', name: 'Kim', email: 'kim@example.com', role: 'member' as const }];
  render(<SettleUpDialog
    visible onHide={vi.fn()} groupId="group-1" currency="EUR" myId="alex" onSaved={vi.fn()} members={three}
    balances={[
      { userId: 'alex', name: 'Alex', netCents: -3_000 },
      { userId: 'sam', name: 'Sam', netCents: -1_000 },
      { userId: 'kim', name: 'Kim', netCents: 4_000 },
    ]}
  />);
  const [from, to] = screen.getAllByRole('combobox') as HTMLSelectElement[];
  expect([from.value, to.value]).toEqual(['alex', 'kim']);
  expect((screen.getByLabelText('Amount') as HTMLInputElement).value).toBe('30');

  // The other open payment is offered too, and picking it fills the form.
  const other = screen.getByRole('button', { name: /Sam pays Kim/ });
  expect(other.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(other);
  expect([from.value, to.value]).toEqual(['sam', 'kim']);
  expect(other.getAttribute('aria-pressed')).toBe('true');
});

it('requires a new split review if the members change but keeps the receipt draft', async () => {
  const { createSplitExpense } = await import('@/lib/actions/split-groups');
  vi.mocked(createSplitExpense).mockClear().mockResolvedValueOnce({ success: true });
  const view = render(<SplitExpenseDialog {...editorProps} />);
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Shared dinner' } });
  fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '24.6' } });
  const next = [members[0], { ...members[1], userId: 'sam2', name: 'Sam 2', email: 'sam2@example.com' }];
  view.rerender(<SplitExpenseDialog {...editorProps} members={next} />);
  expect(screen.getByRole('alert')).toHaveTextContent('Sam 2');
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Save & add another' })).toBeDisabled();
  expect(createSplitExpense).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Review new split' }));
  expect(screen.getByLabelText('Description')).toHaveValue('Shared dinner');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(createSplitExpense).toHaveBeenCalledWith(
    'group-1', expect.objectContaining({ title: 'Shared dinner', amountCents: 2460, reviewedMemberIds: ['alex', 'sam2'] }),
  ));
});
