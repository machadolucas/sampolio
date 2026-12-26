import { describe, expect, it } from 'vitest';
import { describeBankAccountSync, getLatestNonSuccessfulAttempt, isReferenceReviewRequired } from './bank-sync-display';
import { formatDateTime } from './constants';

describe('describeBankAccountSync', () => {
  const synced = '2026-11-02T10:35:00.000Z';
  const older = '2026-11-01T10:30:00.000Z';
  const cash = { accountRole: 'cash', lastSyncedAt: synced, lastBalance: 0 } as const;
  const syncedText = `Account last synced ${formatDateTime(synced)}`;

  it('distinguishes a retained balance from the latest sync', () => {
    expect(describeBankAccountSync({ ...cash, lastBalanceAt: older }))
      .toBe(`${syncedText} · Balance last fetched ${formatDateTime(older)}`);
  });

  it('shows a single time when the sync also fetched the balance', () => {
    expect(describeBankAccountSync({ ...cash, lastBalanceAt: '2026-11-02T12:35:00+02:00' }))
      .toBe(`${syncedText} (balance fetched)`);
  });

  it('distinguishes undated balances from missing balances', () => {
    expect(describeBankAccountSync(cash)).toBe(`${syncedText} · Balance fetch time unavailable`);
    expect(describeBankAccountSync({ ...cash, lastBalanceAt: 'invalid' }))
      .toBe(`${syncedText} · Balance fetch time unavailable`);
    expect(describeBankAccountSync({ accountRole: 'cash' })).toBe('Account not synced yet · Bank balance unavailable');
  });

  it('does not use a card’s manually entered limit as evidence of a balance fetch', () => {
    const card = { accountRole: 'credit-card', lastSyncedAt: synced, lastBalanceAt: older, manualCreditLimit: 1000 } as const;
    expect(describeBankAccountSync(card)).toBe(`${syncedText} · Bank balance unavailable`);
    expect(describeBankAccountSync({ ...card, outstanding: 0 }))
      .toBe(`${syncedText} · Balance last fetched ${formatDateTime(older)}`);
    expect(describeBankAccountSync({ ...card, availableCredit: 100 }))
      .toBe(`${syncedText} · Balance last fetched ${formatDateTime(older)}`);
  });
});

describe('getLatestNonSuccessfulAttempt', () => {
  it('recognizes only the app-owned reference review error', () => {
    expect(isReferenceReviewRequired('TRANSACTION_REFERENCE_CHANGED')).toBe(true);
    for (const error of [undefined, null, 'UNKNOWN', 'sensitive-provider-detail']) {
      expect(isReferenceReviewRequired(error)).toBe(false);
    }
  });
  it('returns failed and partial connection attempts separately from link success timestamps', () => {
    expect(getLatestNonSuccessfulAttempt({
      lastSyncAt: '2026-11-01T10:30:00.000Z',
      lastSyncStatus: 'partial',
    })).toEqual({ at: '2026-11-01T10:30:00.000Z', status: 'partial' });
    expect(getLatestNonSuccessfulAttempt({
      lastSyncAt: '2026-11-01T10:35:00.000Z',
      lastSyncStatus: 'error',
    })).toEqual({ at: '2026-11-01T10:35:00.000Z', status: 'error' });
  });

  it('does not present successful or timestamp-free connections as failed attempts', () => {
    expect(getLatestNonSuccessfulAttempt({
      lastSyncAt: '2026-11-01T10:30:00.000Z',
      lastSyncStatus: 'ok',
    })).toBeNull();
    expect(getLatestNonSuccessfulAttempt({ lastSyncStatus: 'error' })).toBeNull();
  });
});
