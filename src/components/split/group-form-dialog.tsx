'use client';

import { ControlGroup } from '@/components/ui/page-header';

import { TriangleAlert } from 'lucide-react';

import { useState } from 'react';
import { useSession } from '@/lib/auth-client';
import { Dialog } from '@/components/ui/dialog';
import { InputText } from '@/components/ui/input-text';
import { Dropdown } from '@/components/ui/dropdown';
import { Button } from '@/components/ui/button';
import { Message } from '@/components/ui/message';
import { confirmDialog } from '@/components/ui/confirm-dialog';
import { MdClose } from 'react-icons/md';
import {
  createSplitGroup,
  deleteSplitGroup,
  updateSplitGroup,
  addSplitGroupMember,
  removeSplitGroupMember,
  leaveSplitGroup,
  updateSplitGroupMemberRole,
} from '@/lib/actions/split-groups';
import { useToast } from '@/components/providers/toast-provider';
import { CURRENCIES } from '@/lib/constants';
import type { Currency, SplitGroup, SplitGroupMemberRole } from '@/types';
import { notifyDataChanged } from '@/lib/hooks/use-data-refresh';
import { useOnOpen } from '@/lib/hooks/use-on-open';

const EMOJI_CHOICES = ['🏠', '💞', '✈️', '🍽️', '🎉', '🛒', '🚗', '🏖️', '👨‍👩‍👧', '💡'];
const ROLE_OPTIONS: { label: string; value: SplitGroupMemberRole }[] = [
  { label: 'Owner', value: 'owner' },
  { label: 'Member', value: 'member' },
];

export function GroupFormDialog({
  visible,
  onHide,
  group,
  onSaved,
  onLeft,
}: {
  visible: boolean;
  onHide: () => void;
  group?: SplitGroup;
  onSaved: (groupId?: string) => void;
  /** The viewer left, archived or deleted the group: leave its page. */
  onLeft?: () => void;
}) {
  const editing = !!group;
  const toast = useToast();
  const { data: session } = useSession();
  const myId = session?.user?.id ?? '';
  const myRole = group?.members.find((m) => m.userId === myId)?.role;
  const isOwner = myRole === 'owner';
  const [name, setName] = useState('');
  const [emoji, setEmoji] = useState('🏠');
  const [currency, setCurrency] = useState<Currency>('EUR');
  const [memberEmail, setMemberEmail] = useState('');
  const [pendingEmails, setPendingEmails] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useOnOpen(visible, () => {
    setName(group?.name ?? '');
    setEmoji(group?.emoji ?? '🏠');
    setCurrency(group?.currency ?? 'EUR');
    setMemberEmail('');
    setPendingEmails([]);
    setError('');
  }, group?.id);

  const addPartner = async () => {
    const email = memberEmail.trim();
    if (!email) return;
    if (editing && group) {
      setSaving(true);
      const res = await addSplitGroupMember(group.id, { email });
      setSaving(false);
      if (!res.success) return setError(res.error ?? 'Could not add member');
      setMemberEmail('');
      notifyDataChanged();
      onSaved(group.id);
    } else {
      if (!pendingEmails.includes(email)) setPendingEmails((p) => [...p, email]);
      setMemberEmail('');
    }
  };

  const confirmRemove = (member: SplitGroup['members'][number]) => {
    if (!group) return;
    confirmDialog({
      header: 'Remove member',
      message: `Remove ${member.name} from ${group.name}? They will lose access to this group and its expenses.`,
      icon: <TriangleAlert size={16} />,
      acceptLabel: 'Remove',
      rejectLabel: 'Cancel',
      defaultFocus: 'reject',
      severity: 'danger',
      accept: async () => {
        setSaving(true);
        setError('');
        const res = await removeSplitGroupMember(group.id, member.userId);
        setSaving(false);
        if (!res.success) {
          toast.error('Could not remove member', res.error);
          return;
        }
        notifyDataChanged();
        onSaved(group.id);
      },
    });
  };

  const confirmLeave = () => {
    if (!group) return;
    confirmDialog({
      header: 'Leave group',
      message: `Leave ${group.name}? You will lose access to its expenses. You can leave once your balance is €0.`,
      icon: <TriangleAlert size={16} />,
      acceptLabel: 'Leave',
      rejectLabel: 'Cancel',
      defaultFocus: 'reject',
      severity: 'danger',
      accept: async () => {
        setSaving(true);
        const res = await leaveSplitGroup(group.id);
        setSaving(false);
        if (!res.success) {
          toast.error('Could not leave the group', res.error);
          return;
        }
        toast.success('You left the group', group.name);
        notifyDataChanged();
        onHide();
        onLeft?.();
      },
    });
  };

  const setArchived = async (isArchived: boolean) => {
    if (!group) return;
    setSaving(true);
    setError('');
    const res = await updateSplitGroup(group.id, { isArchived }).catch(() => null);
    setSaving(false);
    if (!res?.success) return setError(res?.error ?? "Couldn't save. Check your connection and try again.");
    notifyDataChanged();
    toast.success(isArchived ? `${group.name} is archived` : `${group.name} is back`);
    onHide();
    if (isArchived) onLeft?.();
  };

  const confirmDelete = () => {
    if (!group) return;
    confirmDialog({
      header: `Delete ${group.name}?`,
      message: 'This removes the group and all its expenses for everyone. This cannot be undone. Archive it instead to keep the history.',
      icon: <TriangleAlert size={16} />,
      acceptLabel: 'Delete for everyone',
      severity: 'danger',
      accept: async () => {
        setSaving(true);
        const res = await deleteSplitGroup(group.id).catch(() => null);
        setSaving(false);
        if (!res?.success) {
          toast.error("Couldn't delete the group", res?.error ?? 'Check your connection and try again.');
          return;
        }
        toast.success(`${group.name} is deleted`);
        notifyDataChanged();
        onHide();
        onLeft?.();
      },
    });
  };

  const save = async () => {
    if (!name.trim()) return setError('Name is required');
    setSaving(true);
    setError('');
    if (editing && group) {
      const res = await updateSplitGroup(group.id, { name: name.trim(), emoji });
      setSaving(false);
      if (!res.success) return setError(res.error ?? 'Failed to save');
      notifyDataChanged();
      onSaved(group.id);
      onHide();
    } else {
      const res = await createSplitGroup({
        name: name.trim(),
        emoji,
        currency,
        members: pendingEmails.map((email) => ({ email })),
      });
      setSaving(false);
      if (!res.success) return setError(res.error ?? 'Failed to create');
      notifyDataChanged();
      onSaved(res.data?.id);
      onHide();
    }
  };

  return (
    <Dialog
      header={editing ? 'Group settings' : 'New split group'}
      visible={visible}
      onHide={onHide}
      modal
      dismissableMask
      draft={{ name, emoji, currency, memberEmail, pendingEmails }}
      style={{ width: '28rem' }}
    >
      <div className="flex flex-col gap-3 pt-1">
        <div className="flex items-center gap-2">
          <Dropdown
            aria-label="Icon"
            value={emoji}
            onChange={(e) => { if (e.value !== null) setEmoji(e.value); }}
            options={EMOJI_CHOICES.map((x) => ({ label: x, value: x }))}
            className="w-20"
          />
          <InputText value={name} onChange={(e) => setName(e.target.value)} placeholder="Group name" aria-label="Group name" className="flex-1" />
        </div>

        {!editing && (
          <div className="flex items-center gap-2">
            <span className="text-sm text-foreground w-20 shrink-0">Currency</span>
            <Dropdown
              aria-label="Currency"
              value={currency}
              onChange={(e) => { if (e.value !== null) setCurrency(e.value); }}
              options={CURRENCIES.map((c) => ({ label: `${c.symbol} ${c.value}`, value: c.value }))}
              className="flex-1"
            />
          </div>
        )}

        {/* Members */}
        <div className="flex flex-col gap-2">
          <span className="text-sm text-foreground">Members</span>
          {editing &&
            group!.members.map((m) => (
              <div key={m.userId} className="flex items-center justify-between gap-2 text-sm">
                <span className="flex-1 min-w-0 truncate">{m.name}</span>
                <div className="flex items-center gap-1 shrink-0">
                  {isOwner ? (
                    <Dropdown
                      aria-label={`Role of ${m.name}`}
                      value={m.role}
                      options={ROLE_OPTIONS}
                      className="w-28"
                      disabled={saving}
                      onChange={async (e) => {
                        const newRole = e.value as SplitGroupMemberRole;
                        if (newRole === m.role) return;
                        setSaving(true);
                        setError('');
                        const res = await updateSplitGroupMemberRole(group!.id, m.userId, newRole);
                        setSaving(false);
                        if (!res.success) return setError(res.error ?? 'Could not update role');
                        notifyDataChanged();
                        onSaved(group!.id);
                      }}
                    />
                  ) : (
                    <span className="text-xs text-muted-foreground capitalize">{m.role}</span>
                  )}
                  {isOwner && m.role !== 'owner' && m.userId !== myId && (
                    <Button
                      icon={<MdClose />}
                      text
                      rounded
                      severity="danger"
                      className="w-11 h-11"
                      aria-label={`Remove ${m.name}`}
                      title={`Remove ${m.name}`}
                      disabled={saving}
                      onClick={() => confirmRemove(m)}
                    />
                  )}
                </div>
              </div>
            ))}
          {!editing &&
            pendingEmails.map((e) => (
              <div key={e} className="flex items-center justify-between text-sm">
                <span>{e}</span>
                <Button icon={<MdClose />} text rounded aria-label={`Remove ${e}`} onClick={() => setPendingEmails((p) => p.filter((x) => x !== e))} />
              </div>
            ))}
          {(!editing || isOwner) && (
            <div className="flex gap-2">
              <InputText
                value={memberEmail}
                onChange={(e) => setMemberEmail(e.target.value)}
                placeholder="Partner's account email"
                aria-label="Email of someone to add"
                className="flex-1"
                onKeyDown={(e) => e.key === 'Enter' && addPartner()}
              />
              <Button label="Add" outlined onClick={addPartner} disabled={saving} />
            </div>
          )}
          {editing && (
            <Button
              label="Leave group"
              text
              severity="danger"
              className="self-start min-h-[44px]"
              disabled={saving}
              onClick={confirmLeave}
            />
          )}
        </div>

        {editing && isOwner && (
          <div className="flex flex-col gap-1 border-t border-border pt-3">
            <Button
              label={group!.isArchived ? 'Bring group back' : 'Archive group'}
              text
              className="min-h-11 self-start"
              disabled={saving}
              onClick={() => void setArchived(!group!.isArchived)}
            />
            <p className="px-3 text-xs text-muted-foreground">
              {group!.isArchived
                ? 'Everyone can add expenses again. Repeating ones start from today.'
                : 'Hides it for everyone and stops repeating expenses. Balances stay, and you can bring it back.'}
            </p>
            <Button label="Delete group" text severity="danger" className="min-h-11 self-start" disabled={saving} onClick={confirmDelete} />
          </div>
        )}

        {error && <Message severity="error" text={error} />}
        <ControlGroup aria-label="Group actions" className="justify-end mt-1">
          <Button label="Cancel" text onClick={onHide} disabled={saving} />
          <Button label={editing ? 'Save' : 'Create group'} severity="success" loading={saving} onClick={save} />
        </ControlGroup>
      </div>
    </Dialog>
  );
}
