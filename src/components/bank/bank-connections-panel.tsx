"use client";

import { ControlGroup } from '@/components/ui/page-header';

import { LoaderCircle, TriangleAlert } from "lucide-react";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Dropdown } from "@/components/ui/dropdown";
import { InputNumber } from "@/components/ui/input-number";
import { InputText } from "@/components/ui/input-text";
import { Tag } from "@/components/ui/tag";
import { Message } from "@/components/ui/message";
import { AlertBanner } from "@/components/ui/alert-banner";
import { Dialog } from "@/components/ui/dialog";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { ProgressSpinner } from "@/components/ui/progress-spinner";
import { InputSwitch } from "@/components/ui/input-switch";
import {
  MdAccountBalance,
  MdAdd,
  MdSync,
  MdLinkOff,
  MdHelpOutline,
  MdCheck,
  MdCreditCard,
  MdSavings,
  MdAutorenew,
} from "react-icons/md";
import { useAppContext } from "@/components/layout/app-layout";
import { useTheme } from "@/components/providers/theme-provider";
import { useToast } from "@/components/providers/toast-provider";
import { HelpHint } from "@/components/ui/help-hint";
import {
  getBankFeatureStatus,
  getBankConnections,
  listBankAspsps,
  startBankConnection,
  refreshBankConnection,
  reconnectBankConnection,
  disconnectBankConnection,
  updateBankAccountLink,
  setCardStatementCloseOverride,
} from "@/lib/actions/bank";
import { getAccounts } from "@/lib/actions/accounts";
import { notifyDataChanged, useDataRefresh } from "@/lib/hooks/use-data-refresh";
import {
  maskIban,
  getConsentExpiryInfo,
  effectiveCardNumbers,
} from "@/lib/bank-utils";
import { suggestStatementDay } from "@/lib/bank/card-billing";
import { bankConnectionFeedback } from "@/lib/bank/connection-feedback";
import { isReferenceReviewRequired, REFERENCE_REVIEW_MESSAGE } from "@/lib/bank-sync-display";
import { STATEMENT_GRACE_DAYS } from "@/lib/bank/constants";
import { formatCurrency, formatDate, formatDateTime } from "@/lib/constants";
import type { CardStatementCloseOverrideInput } from "@/lib/schemas/bank.schema";
import { CardStatementCloseSettings } from "./card-statement-close-settings";
import type {
  BankConnection,
  BankAccountLink,
  BankAccountRole,
  BankConnectionStatus,
  FinancialAccount,
} from "@/types";

const ROLE_OPTIONS: { label: string; value: BankAccountRole }[] = [
  { label: "Cash account", value: "cash" },
  { label: "Savings", value: "savings" },
  { label: "Credit card", value: "credit-card" },
  { label: "Other", value: "other" },
];

function statusSeverity(
  status: BankConnectionStatus,
): "success" | "warning" | "danger" | "info" {
  switch (status) {
    case "active":
      return "success";
    case "pending":
      return "info";
    case "expired":
    case "revoked":
      return "warning";
    case "error":
      return "danger";
  }
}

export function BankConnectionsPanel() {
  const { demoMasked = false } = useAppContext() ?? {};
  const { theme } = useTheme();
  const isDark = theme === "dark";
  const appToast = useToast();
  const hasLoadedOnce = useRef(false);
  const loadGeneration = useRef(0);

  const [loading, setLoading] = useState(true);
  const [configured, setConfigured] = useState(false);
  const [connections, setConnections] = useState<BankConnection[]>([]);
  const [accounts, setAccounts] = useState<FinancialAccount[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Connect dialog
  const [dialogOpen, setDialogOpen] = useState(false);
  const [aspsps, setAspsps] = useState<
    { label: string; value: string; country: string }[]
  >([]);
  const [selectedBank, setSelectedBank] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);

  const toast = useCallback(
    (msg: string, severity: "success" | "error" | "info" = "success") =>
      severity === "error"
        ? appToast.error("Error", msg)
        : severity === "info"
          ? appToast.info("Info", msg)
          : appToast.success("Done", msg),
    [appToast],
  );

  const load = useCallback(async () => {
    const generation = ++loadGeneration.current;
    if (!hasLoadedOnce.current) setLoading(true);
    try {
      const [status, connRes, acctRes] = await Promise.allSettled([
        getBankFeatureStatus(),
        getBankConnections(),
        getAccounts(),
      ]);
      if (generation !== loadGeneration.current) return;
      setConfigured(status.status === "fulfilled" && status.value.success && !!status.value.data?.configured);
      if (connRes.status === "fulfilled" && connRes.value.success && connRes.value.data)
        setConnections(connRes.value.data);
      if (acctRes.status === "fulfilled" && acctRes.value.success && acctRes.value.data)
        setAccounts(acctRes.value.data.filter((a) => !a.isArchived));
    } finally {
      if (generation === loadGeneration.current) {
        hasLoadedOnce.current = true;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Keep the panel current after another view, tab, or background sync changes
  // bank data. Successful reads replace snapshots; failed reads leave them intact.
  useDataRefresh(() => load());

  // Surface the result of a returning consent (?bankConnected / ?bankError).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const connected = params.get("bankConnected");
    const error = params.get("bankError");
    if (connected)
      toast(
        `Connected ${connected} — syncing your accounts`,
      );
    else if (error) {
      const feedback = bankConnectionFeedback(error);
      toast(feedback.message, feedback.severity);
    }
    if (connected || error) {
      const url = new URL(window.location.href);
      url.searchParams.delete("bankConnected");
      url.searchParams.delete("bankError");
      window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
    }
  }, [toast]);

  const openConnectDialog = async () => {
    setDialogOpen(true);
    setSelectedBank(null);
    try {
      const res = await listBankAspsps("FI");
      if (res.success && res.data) {
        setAspsps(res.data.map((a) => ({ label: a.name, value: a.name, country: a.country })));
      } else {
        toast("Could not load banks. Please try again.", "error");
      }
    } catch {
      toast("Could not load banks. Please try again.", "error");
    }
  };

  const handleConnect = async () => {
    if (!selectedBank) return;
    setConnecting(true);
    const country =
      aspsps.find((a) => a.value === selectedBank)?.country ?? "FI";
    try {
      const res = await startBankConnection({
        aspspName: selectedBank,
        aspspCountry: country,
      });
      if (res.success && res.data?.authUrl) {
        window.location.href = res.data.authUrl;
      } else {
        toast("Could not start the bank connection. Please try again.", "error");
      }
    } catch {
      toast("Could not start the bank connection. Please try again.", "error");
    } finally {
      setConnecting(false);
    }
  };

  const handleRefresh = async (connectionId: string) => {
    setBusyId(connectionId);
    try {
      const res = await refreshBankConnection(connectionId);
      if (res.success && res.data) {
        if (isReferenceReviewRequired(res.data.error) || res.data.perAccount.some((account) => isReferenceReviewRequired(account.error))) {
          toast(REFERENCE_REVIEW_MESSAGE, "error");
        } else if (res.data.status !== "ok") {
          toast("Bank refresh did not complete for every account. Please try again.", "error");
        } else {
          toast("Refreshed");
        }
        notifyDataChanged();
        load();
      } else {
        toast(res.error ?? "Refresh failed", "error");
      }
    } catch {
      toast("Bank refresh failed. Please try again.", "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleReconnect = async (connectionId: string) => {
    setBusyId(connectionId);
    try {
      const res = await reconnectBankConnection(connectionId);
      if (res.success && res.data?.authUrl) {
        window.location.href = res.data.authUrl;
      } else {
        toast("Could not start reconnection. Please try again.", "error");
      }
    } catch {
      toast("Could not start reconnection. Please try again.", "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleDisconnect = (conn: BankConnection) =>
    confirmDialog({
      message: `Disconnect ${conn.aspspName}? This removes the cached balances and transactions and revokes the bank consent. Your manually-entered data is untouched.`,
      header: "Disconnect bank",
      icon: <TriangleAlert size={16} />,
      severity: "danger",
      accept: async () => {
        setBusyId(conn.id);
        const res = await disconnectBankConnection(conn.id);
        setBusyId(null);
        if (res.success) {
          toast("Disconnected");
          notifyDataChanged();
          load();
        } else {
          toast(res.error ?? "Disconnect failed", "error");
        }
      },
    });

  const patchLink = async (
    connectionId: string,
    linkId: string,
    data: Parameters<typeof updateBankAccountLink>[2],
  ): Promise<boolean> => {
    const res = await updateBankAccountLink(connectionId, linkId, data);
    if (res.success && res.data) {
      setConnections((prev) =>
        prev.map((c) => (c.id === connectionId ? res.data! : c)),
      );
      notifyDataChanged();
      return true;
    }
    toast(res.error ?? "Update failed", "error");
    return false;
  };

  const saveClosingDate = async (
    connectionId: string,
    linkId: string,
    data: CardStatementCloseOverrideInput,
  ): Promise<boolean> => {
    const failure = "Could not update the statement closing date";
    try {
      const res = await setCardStatementCloseOverride(connectionId, linkId, data);
      if (res.success && res.data) {
        const updated = res.data;
        loadGeneration.current++;
        setConnections((prev) => prev.map((conn) => conn.id === connectionId ? updated : conn));
        toast(data.closeDate === null ? "Using the usual closing day" : "Statement closing date saved");
        notifyDataChanged();
        return true;
      }
      toast(res.error ?? failure, "error");
    } catch {
      toast(failure, "error");
    }
    return false;
  };

  const heading = `text-lg font-semibold mb-1 text-foreground`;
  const subtle = `text-sm text-muted-foreground`;

  if (loading) {
    return (
      <Card>
        <div className="flex items-center gap-3">
          <ProgressSpinner style={{ width: 24, height: 24 }} strokeWidth="6" />
          <span className={subtle}>Loading bank connections…</span>
        </div>
      </Card>
    );
  }

  return (
    <Card data-slot="bank-connections" data-demo-masked={demoMasked}>
      <div className="flex items-start justify-between gap-4 mb-3">
        <div>
          <h2 className={heading}>Bank connections</h2>
          <p className={subtle}>
            Read-only PSD2 (AIS) sync via Enable Banking. Balances auto-anchor
            your forecasts; the app only ever reads the local encrypted cache.
            IBANs are masked and never logged. Hover (or tap) the{" "}
            <MdHelpOutline className="inline align-text-bottom" /> icons for
            help. Account settings save as you edit them. Use the save button
            for individual statement closing dates.
          </p>
        </div>
        {configured && (
          <Button
            label="Connect a bank"
            icon={<MdAdd />}
            size="small"
            className="shrink-0 whitespace-nowrap"
            onClick={openConnectDialog}
          />
        )}
      </div>

      {!configured && (
        <Message
          severity="info"
          className="mb-3 w-full"
          text={connections.length > 0
            ? "Bank sync is unavailable. You can still edit settings for previously linked accounts."
            : "Bank sync is not configured on this server. Add the Enable Banking secrets (app id, redirect URL, private key) to enable it."}
        />
      )}

      {configured && connections.length === 0 && (
        <div
          className={`flex flex-col items-center text-center gap-2 py-6 ${subtle}`}
        >
          <MdAccountBalance size={32} className="text-muted-foreground" />
          <p>
            No banks connected yet. Connect one to pull balances and
            transactions automatically.
          </p>
        </div>
      )}

      <div className="space-y-4">
        {connections.map((conn) => {
          const expiry = getConsentExpiryInfo(conn);
          return (
            <div
              key={conn.id}
              className="rounded-lg border p-4 border-border"
            >
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-2">
                <div className="flex items-center gap-2 flex-wrap">
                  <MdAccountBalance className="text-muted-foreground" />
                  <span className="font-semibold">{conn.aspspName}</span>
                  <Tag
                    value={conn.status}
                    severity={statusSeverity(conn.status)}
                  />
                  {(expiry.expired || expiry.expiringSoon) && (
                    <Tag
                      value={
                        expiry.expired
                          ? "consent expired"
                          : `expires in ${expiry.daysUntilExpiry}d`
                      }
                      severity="warning"
                    />
                  )}
                  {conn.lastSyncStatus && conn.lastSyncStatus !== "ok" && (
                    <Tag
                      value={`sync ${conn.lastSyncStatus}${conn.lastError && !isReferenceReviewRequired(conn.lastError) ? `: ${conn.lastError}` : ""}`}
                      severity={
                        conn.lastSyncStatus === "error" ? "danger" : "warning"
                      }
                    />
                  )}
                </div>
                {configured && <ControlGroup aria-label="Bank connection actions" className="shrink-0">
                  <Button
                    label={expiry.expired ? "Reconnect" : "Renew consent"}
                    icon={<MdAutorenew />}
                    size="small"
                    outlined={!(expiry.expired || expiry.expiringSoon)}
                    severity={
                      expiry.expired || expiry.expiringSoon
                        ? "warning"
                        : "secondary"
                    }
                    loading={busyId === conn.id}
                    tooltip="Re-run the bank's secure authentication to renew consent (every ~180 days). Your account mappings and settings are kept, and full transaction history (~24 months) is re-fetched — deepening the cashflow retrospective."
                    tooltipOptions={{ position: "top" }}
                    onClick={() => handleReconnect(conn.id)}
                  />
                  <Button
                    label="Refresh now"
                    icon={<MdSync />}
                    size="small"
                    outlined
                    loading={busyId === conn.id}
                    onClick={() => handleRefresh(conn.id)}
                  />
                  <Button
                    icon={<MdLinkOff />}
                    size="small"
                    severity="danger"
                    text
                    tooltip="Disconnect"
                    aria-label={`Disconnect ${conn.aspspName}`}
                    onClick={() => handleDisconnect(conn)}
                  />
                </ControlGroup>}
              </div>

              {isReferenceReviewRequired(conn.lastError) && (
                <AlertBanner severity="warn" className="mb-3">
                  {REFERENCE_REVIEW_MESSAGE}
                </AlertBanner>
              )}

              <p className={`${subtle} mb-3`}>
                {conn.lastSyncAt
                  ? `Latest connection attempt ${formatDateTime(conn.lastSyncAt)} · ${conn.lastSyncStatus ?? "unknown"}`
                  : "No sync attempts yet"}
                {expiry.expiresAt &&
                  ` · consent valid until ${formatDate(expiry.expiresAt)}`}
                {/* The bank's own ceiling on consent length — makes it obvious
                    whether a short consent is the bank's rule or our request. */}
                {conn.aspspMaxConsentValiditySeconds != null &&
                  ` · bank max ${Math.round(conn.aspspMaxConsentValiditySeconds / 86400)}d`}
              </p>

              {conn.linkedAccounts.length === 0 && (
                <p className={subtle}>
                  {configured ? "No accounts returned yet — try Refresh now." : "No accounts linked yet."}
                </p>
              )}

              <div className="space-y-3">
                {conn.linkedAccounts.map((link) => (
                  <AccountLinkRow
                    key={link.id}
                    link={link}
                    accounts={accounts}
                    isDark={isDark}
                    onPatch={(data) => patchLink(conn.id, link.id, data)}
                    onSaveClosingDate={(data) => saveClosingDate(conn.id, link.id, data)}
                  />
                ))}
              </div>
            </div>
          );
        })}
      </div>

      <Dialog
        header="Connect a bank"
        visible={configured && dialogOpen}
        onHide={() => setDialogOpen(false)}
        style={{ width: "28rem" }}
      >
        <div className="space-y-4">
          <p className={subtle}>
            Pick your bank. You&apos;ll be sent to the bank to approve read-only
            access (strong authentication is required by law). Only whitelisted
            IBANs return data. To access older transaction history, your bank
            may ask you to authenticate again.
          </p>
          <Dropdown
            value={selectedBank}
            aria-label="Your bank"
            options={aspsps}
            onChange={(e) => setSelectedBank(e.value)}
            placeholder={aspsps.length ? "Select your bank" : "Loading banks…"}
            filter
            className="w-full"
          />
          <div className="flex justify-end gap-2">
            <Button label="Cancel" text onClick={() => setDialogOpen(false)} />
            <Button
              label="Continue to bank"
              disabled={!selectedBank}
              loading={connecting}
              onClick={handleConnect}
            />
          </div>
        </div>
      </Dialog>
    </Card>
  );
}

// Field help uses explicit tap/focus/hover triggers that remain attached as
// these independently saved fields update.
const TIPS = {
  customName:
    "A friendly name for this account, shown everywhere in Sampolio (cashflow lines, overview, the ledger). Cards often arrive unnamed from the bank — e.g. name it “Nordea Platinum”. Leave blank to use the bank’s name.",
  type: "How Sampolio uses this account. Cash / Savings: its balance auto-anchors the linked account’s forecast on every sync. Credit card: its statement is billed into the paying account and the outstanding counts as a liability. Other: synced for reference only — no forecast impact.",
  anchors:
    "The Sampolio cash account this bank account keeps truthful. After each sync, that account’s forecast re-anchors to this real balance (a “bank-sync” snapshot for the current month). Leave unlinked to store transactions only, without touching any forecast.",
  paidFrom:
    "The Sampolio cash account that pays this card. The latest statement balance is injected as a future expense on the payment-due day, and the current outstanding is subtracted from your net worth as a liability.",
  statementDay:
    "Day of the month your statement closes (1–31). Sampolio groups transactions into billing cycles around this day to work out each statement’s total. It’s printed on your card statement.",
  dueDay:
    "Day of the month the card bill must be paid (1–31). The statement total appears as an expense in the paying account’s cashflow on this day.",
  creditLimit:
    "Optional. Your card’s total credit limit. Only needed when your bank doesn’t report one (OP, for example, sends only the balance) — Sampolio then uses it to show your available credit (limit minus what you owe). Leave blank if your bank already reports a limit.",
  expectedSpend:
    "Forecast buffer for untracked card spend. Future card bills = your expenses tagged “paid by this card” that month + this amount. For the current, still-open cycle only the share of the days still ahead is added on top of the real synced transactions — so as the cycle progresses, actuals take over from the estimate. Set it to roughly your typical untracked monthly card spend; it replaces a manual lump “credit card” expense.",
  exclude:
    "Ignore this account completely — no balance, no transactions, no forecast or net-worth impact. Use it for accounts you don’t want Sampolio to track.",
};

type SaveState = "idle" | "saving" | "saved" | "error";

// The HelpHint sits beside (not inside) the <label> so the input's accessible
// name is just the caption, not the caption plus the help button and text.
function FieldLabel({
  label,
  tip,
  htmlFor,
}: {
  label: string;
  tip: string;
  isDark: boolean;
  htmlFor: string;
}) {
  return (
    <div
      className="flex items-center gap-1 pointer-coarse:gap-3 text-xs mb-1 pointer-coarse:mb-3 text-muted-foreground"
    >
      <label htmlFor={htmlFor}>{label}</label>
      <HelpHint text={tip} />
    </div>
  );
}

function ToggleField({
  label,
  tip,
  checked,
  onChange,
  isDark,
  inputId,
}: {
  label: string;
  tip: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  isDark: boolean;
  inputId: string;
}) {
  return (
    <div
      className="flex items-center justify-between gap-3 rounded-md px-3 py-2 border border-border"
    >
      <span
        className={`flex items-center gap-1 text-xs ${isDark ? "text-foreground" : "text-muted-foreground"}`}
      >
        <label htmlFor={inputId}>{label}</label>
        <HelpHint text={tip} />
      </span>
      <InputSwitch
        inputId={inputId}
        checked={checked}
        onChange={(e) => onChange(!!e.value)}
      />
    </div>
  );
}

function SaveIndicator({ state }: { state: SaveState }) {
  if (state === "saving")
    return (
      <span className="text-xs text-muted-foreground flex items-center gap-1">
        <LoaderCircle size={12} className="animate-spin" aria-hidden /> Saving…
      </span>
    );
  if (state === "saved")
    return (
      <span className="text-xs text-green-600 flex items-center gap-1">
        <MdCheck /> Saved
      </span>
    );
  if (state === "error")
    return <span className="text-xs text-red-500">Save failed — retry</span>;
  return null;
}

function AccountLinkRow({
  link,
  accounts,
  isDark,
  onPatch,
  onSaveClosingDate,
}: {
  link: BankAccountLink;
  accounts: FinancialAccount[];
  isDark: boolean;
  onPatch: (
    data: Parameters<typeof updateBankAccountLink>[2],
  ) => Promise<boolean>;
  onSaveClosingDate: (data: CardStatementCloseOverrideInput) => Promise<boolean>;
}) {
  const subtle = `text-xs text-muted-foreground`;
  const fieldId = useId();
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [nameDraft, setNameDraft] = useState(link.customName ?? "");
  const nameDirty = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!nameDirty.current) setNameDraft(link.customName ?? "");
  }, [link.customName]);

  // Clear the "Saved" auto-hide timer if the row unmounts mid-flight.
  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const patch = async (data: Parameters<typeof updateBankAccountLink>[2]) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setSaveState("saving");
    const ok = await onPatch(data);
    setSaveState(ok ? "saved" : "error");
    if (ok && "customName" in data) nameDirty.current = false;
    if (ok) timerRef.current = setTimeout(() => setSaveState("idle"), 1800);
  };

  const accountOptions = [
    { label: "— not linked —", value: null as string | null },
    ...accounts.map((a) => ({ label: a.name, value: a.id })),
  ];
  const isCard = link.accountRole === "credit-card";
  const roleIcon = isCard ? (
    <MdCreditCard />
  ) : link.accountRole === "savings" ? (
    <MdSavings />
  ) : (
    <MdAccountBalance />
  );
  const displayName =
    link.customName?.trim() ||
    link.name?.trim() ||
    (isCard ? "Credit card" : "Account");
  const fmt = (n: number) => formatCurrency(n, link.currency);
  const idParts: string[] = [maskIban(link.iban), link.currency].filter(
    Boolean,
  ) as string[];
  if (isCard) {
    // Card figures with the bank's gaps filled (owed from balance, limit from the
    // manual fallback, available derived) — see effectiveCardNumbers.
    const eff = effectiveCardNumbers(link);
    const before = idParts.length;
    if (typeof eff.outstanding === "number")
      idParts.push(`owed ${fmt(eff.outstanding)}`);
    if (typeof eff.availableCredit === "number")
      idParts.push(`${fmt(eff.availableCredit)} available`);
    if (typeof eff.creditLimit === "number")
      idParts.push(`limit ${fmt(eff.creditLimit)}`);
    // Nothing derivable → show the raw last balance, like a deposit account.
    if (idParts.length === before && typeof link.lastBalance === "number")
      idParts.push(fmt(link.lastBalance));
  } else if (typeof link.lastBalance === "number") {
    idParts.push(fmt(link.lastBalance));
  }

  return (
    <div
      data-slot="bank-account-config"
      className="rounded-lg border border-border bg-muted p-3"
    >
      <div className="flex items-start justify-between gap-2 mb-3">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-muted-foreground shrink-0">{roleIcon}</span>
          <div className="min-w-0">
            <div className="font-medium text-sm truncate">{displayName}</div>
            <div className={`${subtle} truncate`}>{idParts.join(" · ")}</div>
            <div className={`${subtle} truncate`}>
              {link.lastSyncedAt
                ? `Account last synced ${formatDateTime(link.lastSyncedAt)}`
                : "Account not synced yet"}
            </div>
          </div>
        </div>
        <div className="shrink-0 min-h-[1rem]">
          <SaveIndicator state={saveState} />
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-3">
        <div className="sm:col-span-2">
          <FieldLabel
            label="Display name"
            tip={TIPS.customName}
            isDark={isDark}
            htmlFor={`${fieldId}-name`}
          />
          <InputText
            id={`${fieldId}-name`}
            value={nameDraft}
            onChange={(e) => {
              nameDirty.current = true;
              setNameDraft(e.target.value);
            }}
            onBlur={() => {
              const next = nameDraft.trim();
              if (next !== (link.customName ?? ""))
                patch({ customName: next || null });
              else nameDirty.current = false;
            }}
            placeholder={
              link.name?.trim() ||
              (isCard ? "e.g. Nordea Platinum" : "Account name")
            }
            className="w-full"
            maxLength={60}
          />
        </div>

        <div>
          <FieldLabel
            label="Type"
            tip={TIPS.type}
            isDark={isDark}
            htmlFor={`${fieldId}-role`}
          />
          <Dropdown
            inputId={`${fieldId}-role`}
            value={link.accountRole}
            options={ROLE_OPTIONS}
            onChange={(e) => {
              if (e.value !== null) patch({ accountRole: e.value });
            }}
            className="w-full"
          />
        </div>

        <div>
          <FieldLabel
            label={isCard ? "Paid from account" : "Anchors account"}
            tip={isCard ? TIPS.paidFrom : TIPS.anchors}
            isDark={isDark}
            htmlFor={`${fieldId}-linked`}
          />
          <Dropdown
            inputId={`${fieldId}-linked`}
            value={link.linkedFinancialAccountId ?? null}
            options={accountOptions}
            // Keep the unlinked sentinel normalized at the action boundary.
            onChange={(e) =>
              patch({
                linkedFinancialAccountId:
                  typeof e.value === "string" ? e.value : null,
              })
            }
            className="w-full"
            placeholder="Choose account"
          />
        </div>

        {isCard && (
          <>
            <div>
              <FieldLabel
                label="Statement closes (day)"
                tip={TIPS.statementDay}
                isDark={isDark}
                htmlFor={`${fieldId}-statement`}
              />
              <InputNumber
                inputId={`${fieldId}-statement`}
                value={link.statementDay ?? null}
                onValueChange={(e) => patch({ statementDay: e.value ?? null })}
                min={1}
                max={31}
                useGrouping={false}
                placeholder="e.g. 20"
                className="w-full"
                inputClassName="w-full"
              />
            </div>
            <div>
              <FieldLabel
                label="Payment due (day)"
                tip={TIPS.dueDay}
                isDark={isDark}
                htmlFor={`${fieldId}-due`}
              />
              <InputNumber
                inputId={`${fieldId}-due`}
                value={link.paymentDueDay ?? null}
                onValueChange={(e) => {
                  const due = e.value ?? null;
                  // Convenience: when the close day isn't set yet, infer it from
                  // the due day (typical grace period). The user can adjust it.
                  if (due != null && link.statementDay == null) {
                    patch({
                      paymentDueDay: due,
                      statementDay: suggestStatementDay(
                        due,
                        STATEMENT_GRACE_DAYS,
                      ),
                    });
                  } else {
                    patch({ paymentDueDay: due });
                  }
                }}
                min={1}
                max={31}
                useGrouping={false}
                placeholder="e.g. 10"
                className="w-full"
                inputClassName="w-full"
              />
            </div>
            <div className="sm:col-span-2">
              <FieldLabel
                label="Credit limit"
                tip={TIPS.creditLimit}
                isDark={isDark}
                htmlFor={`${fieldId}-limit`}
              />
              <InputNumber
                inputId={`${fieldId}-limit`}
                value={link.manualCreditLimit ?? null}
                onValueChange={(e) =>
                  patch({ manualCreditLimit: e.value ?? null })
                }
                mode="currency"
                currency={link.currency}
                locale="fi-FI"
                min={0}
                placeholder="e.g. 5000"
                className="w-full"
                inputClassName="w-full"
              />
            </div>
            <div className="sm:col-span-2">
              <FieldLabel
                label="Expected monthly spend (forecast buffer)"
                tip={TIPS.expectedSpend}
                isDark={isDark}
                htmlFor={`${fieldId}-spend`}
              />
              <InputNumber
                inputId={`${fieldId}-spend`}
                value={link.expectedMonthlySpend ?? null}
                onValueChange={(e) =>
                  patch({ expectedMonthlySpend: e.value ?? null })
                }
                mode="currency"
                currency={link.currency}
                locale="fi-FI"
                min={0}
                placeholder="e.g. 200"
                className="w-full"
                inputClassName="w-full"
              />
            </div>
            <p
              className="sm:col-span-2 text-xs text-muted-foreground"
            >
              Tip: enter the payment-due day and Sampolio fills in a likely
              statement-closing day for you (≈{STATEMENT_GRACE_DAYS} days
              earlier) — adjust it to match your statement. The card&apos;s
              amount owed and available credit are read live from the bank; if
              your bank doesn&apos;t report a credit limit, set one above so
              Sampolio can show available credit.
            </p>
            <div className="min-w-0 sm:col-span-2">
              <CardStatementCloseSettings overrides={link.statementCloseOverrides} onSave={onSaveClosingDate} />
            </div>
          </>
        )}

        <ToggleField
          label="Exclude from sync"
          tip={TIPS.exclude}
          checked={!!link.isExcluded}
          onChange={(v) => patch({ isExcluded: v })}
          isDark={isDark}
          inputId={`${fieldId}-exclude`}
        />
      </div>

      {isCard && link.linkedFinancialAccountId && (
        <Message
          severity="warn"
          className="w-full mt-3"
          text="This card now bills automatically into the paying account. Archive any manual card-expense items you used to enter by hand, to avoid counting them twice (nothing is deleted automatically)."
        />
      )}
    </div>
  );
}
