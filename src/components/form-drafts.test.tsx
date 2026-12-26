// @vitest-environment jsdom
/**
 * A data refresh (returning to the app, another tab, a live event) hands every
 * open dialog new arrays and objects with the same content. None of them may
 * reset what the user has typed.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { GoalDialog } from './goals/goal-dialog';
import { TripDialog } from './trips/trip-dialog';
import { RecurrenceRuleDialog } from './split/recurrence-rule-dialog';
import { GroupFormDialog } from './split/group-form-dialog';
import type { FinancialAccount, Goal, SplitGroup } from '@/types';

vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ visible, children, footer }: { visible: boolean; children: React.ReactNode; footer?: React.ReactNode }) =>
    visible ? <div role="dialog">{children}<footer>{footer}</footer></div> : null,
}));
vi.mock('@/components/ui/input-text', () => ({
  InputText: ({ value, onChange }: React.InputHTMLAttributes<HTMLInputElement>) => <input value={value} onChange={onChange} />,
}));
vi.mock('@/components/ui/input-textarea', () => ({ InputTextarea: () => <textarea aria-label="Notes" readOnly /> }));
vi.mock('@/components/ui/input-number', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/components/ui/input-number')>(),
  InputNumber: () => <input aria-label="Number" readOnly />,
}));
vi.mock('@/components/ui/dropdown', () => ({ Dropdown: () => <span /> }));
vi.mock('@/components/ui/select-button', () => ({ SelectButton: () => <span /> }));
vi.mock('@/components/ui/calendar', () => ({ Calendar: () => <span /> }));
vi.mock('@/components/ui/checkbox', () => ({ Checkbox: () => <span /> }));
vi.mock('@/components/ui/panel', () => ({ Panel: () => <span /> }));
vi.mock('@/components/ui/button', () => ({
  Button: ({ label, onClick }: { label?: string; onClick?: () => void }) => <button type="button" onClick={onClick}>{label}</button>,
}));
vi.mock('@/components/providers/toast-provider', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), show: vi.fn() }),
}));
vi.mock('@/lib/auth-client', () => ({ useSession: () => ({ data: { user: { id: 'alex' } } }) }));
vi.mock('@/lib/hooks/use-media-query', () => ({ useIsMobile: () => false }));
vi.mock('./split/split-editor', () => ({
  SplitEditor: () => <span />,
  emptyDraft: () => ({}),
  draftFromSpec: () => ({}),
  resolveDraftSpec: () => ({}),
}));
vi.mock('@/lib/actions/goals', () => ({ createGoal: vi.fn(), updateGoal: vi.fn() }));
vi.mock('@/lib/actions/trips', () => ({ createTrip: vi.fn(), updateTrip: vi.fn() }));
vi.mock('@/lib/actions/split-groups', () => ({
  createSplitGroup: vi.fn(),
  updateSplitGroup: vi.fn(),
  addSplitGroupMember: vi.fn(),
  removeSplitGroupMember: vi.fn(),
  leaveSplitGroup: vi.fn(),
  updateSplitGroupMemberRole: vi.fn(),
  createSplitRecurrenceRule: vi.fn(),
  updateSplitRecurrenceRule: vi.fn(),
}));

const account = {
  id: 'account-1', userId: 'alex', name: 'Everyday', currency: 'EUR', startingBalance: 0,
  startingDate: '2026-01', planningHorizonMonths: 12, isArchived: false, createdAt: '', updatedAt: '',
} as FinancialAccount;
const goal = {
  id: 'goal-1', userId: 'alex', name: 'Rainy day', targetAmount: 1000, currency: 'EUR',
  trackingMethod: 'manual', createdAt: '', updatedAt: '',
} as Goal;
const members = [
  { userId: 'alex', name: 'Alex', email: 'alex@example.com', role: 'owner' as const },
  { userId: 'sam', name: 'Sam', email: 'sam@example.com', role: 'member' as const },
];
const group = { id: 'group-1', name: 'Household', emoji: '🏠', currency: 'EUR', members } as SplitGroup;

/** The first text field of each form is its name/description. */
const field = () => screen.getAllByRole('textbox').find((el) => !el.hasAttribute('readonly')) as HTMLInputElement;

function typeThenRefresh(element: (refresh: number) => React.ReactElement) {
  const view = render(element(0));
  fireEvent.change(field(), { target: { value: 'Half-typed' } });
  expect(field().value).toBe('Half-typed');
  view.rerender(element(1));
  return view;
}

describe('open dialogs keep their draft through a data refresh', () => {
  it('new goal', () => {
    typeThenRefresh(() => (
      <GoalDialog visible goal={null} accounts={[{ ...account }]} onHide={vi.fn()} onSaved={vi.fn()} />
    ));
    expect(field().value).toBe('Half-typed');
  });

  it('existing goal', () => {
    typeThenRefresh(() => (
      <GoalDialog visible goal={{ ...goal }} accounts={[{ ...account }]} onHide={vi.fn()} onSaved={vi.fn()} />
    ));
    expect(field().value).toBe('Half-typed');
  });

  it('new trip', () => {
    typeThenRefresh(() => (
      <TripDialog visible trip={null} accounts={[{ ...account }]} onHide={vi.fn()} onSaved={vi.fn()} />
    ));
    expect(field().value).toBe('Half-typed');
  });

  it('recurring shared expense', () => {
    typeThenRefresh(() => (
      <RecurrenceRuleDialog
        visible groupId="group-1" members={members.map((m) => ({ ...m, joinedAt: '' }))} currency="EUR" myId="alex"
        onHide={vi.fn()} onSaved={vi.fn()}
      />
    ));
    expect(field().value).toBe('Half-typed');
  });

  it('split group settings', () => {
    typeThenRefresh(() => (
      <GroupFormDialog visible group={{ ...group }} onHide={vi.fn()} onSaved={vi.fn()} />
    ));
    expect(field().value).toBe('Half-typed');
  });

  it('still loads the record when the dialog opens', () => {
    const props = { accounts: [account], onHide: vi.fn(), onSaved: vi.fn() };
    const view = render(<GoalDialog visible={false} goal={null} {...props} />);
    view.rerender(<GoalDialog visible goal={goal} {...props} />);
    expect(field().value).toBe('Rainy day');
  });
});
