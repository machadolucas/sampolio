"use client";

import { ControlGroup } from '@/components/ui/page-header';

import { LoaderCircle, TriangleAlert } from "lucide-react";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Dropdown } from "@/components/ui/dropdown";
import { SavedNumber } from "@/components/ui/saved-number";
import { InputText } from "@/components/ui/input-text";
import { Tag } from "@/components/ui/tag";
import { Message } from "@/components/ui/message";
import { LoadError } from "@/components/ui/load-error";
import { AlertBanner } from "@/components/ui/alert-banner";
import { canBillCard } from "@/lib/bank/card-assignment";
import { Dialog } from "@/components/ui/dialog";
import { ConnectBankForm } from "@/components/bank/connect-bank-form";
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
  refreshBankConnection,
  reconnectBankConnection,
  disconnectBankConnection,
  updateBankAccountLink,
  setCardStatementCloseOverride,
} from "@/lib/actions/bank";
import { getAccounts } from "@/lib/actions/accounts";
import { notifyDataChanged, useDataRefresh } from "@/lib/hooks/use-data-refresh";
import {
  bankAccountLabel,
  maskIban,
  getConsentExpiryInfo,
  effectiveCardNumbers,
} from "@/lib/bank-utils";
import { bankConnectionFeedback } from "@/lib/bank/connection-feedback";
import { describeBankAccountSync, isReferenceReviewRequired, missedBalance, MISSING_BALANCE_MESSAGE, REFERENCE_REVIEW_MESSAGE } from "@/lib/bank-sync-display";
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
  const [loadProblems, setLoadProblems] = useState<string[]>([]);
  const [configured, setConfigured] = useState(false);
  const [connections, setConnections] = useState<BankConnection[]>([]);
  const [accounts, setAccounts] = useState<FinancialAccount[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Connect dialog
  const [dialogOpen, setDialogOpen] = useState(false);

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
      const failures = [];
      if (status.status === "fulfilled" && status.value.success && status.value.data)
        setConfigured(status.value.data.configured);
      else failures.push("bank sync status");
      if (connRes.status === "fulfilled" && connRes.value.success && connRes.value.data)
        setConnections(connRes.value.data);
      else failures.push("bank connections");
      if (acctRes.status === "fulfilled" && acctRes.value.success && acctRes.value.data)
        setAccounts(acctRes.value.data);
      else failures.push("cash accounts");
      setLoadProblems(failures);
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
    if (connected) {
      const issue = params.get("bankSync");
      if (issue === "incomplete") {
        toast(`Connected ${connected}. The first sync did not finish. Check its status in Bank connections.`, "info");
      } else if (issue === "balances") {
        toast(`Connected ${connected}. ${MISSING_BALANCE_MESSAGE}`, "info");
      } else {
        toast(`Connected ${connected}`);
      }
    } else if (error) {
      const feedback = bankConnectionFeedback(error);
      toast(feedback.message, feedback.severity);
    }
    if (connected || error) {
      const url = new URL(window.location.href);
      url.searchParams.delete("bankConnected");
      url.searchParams.delete("bankSync");
      url.searchParams.delete("bankError");
      window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
    }
  }, [toast]);

  const handleRefresh = async (connectionId: string) => {
    setBusyId(connectionId);
    try {
      const res = await refreshBankConnection(connectionId);
      if (res.success && res.data) {
        if (isReferenceReviewRequired(res.data.error) || res.data.perAccount.some((account) => isReferenceReviewRequired(account.error))) {
          toast(REFERENCE_REVIEW_MESSAGE, "error");
        } else if (res.data.status !== "ok") {
          toast("Bank refresh did not complete for every account. Please try again.", "error");
        } else if (missedBalance(res.data)) {
          toast(MISSING_BALANCE_MESSAGE, "info");
        } else {
          toast("Refreshed");
        }
        notifyDataChanged();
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
        window.location.assign(res.data.authUrl);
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
      message: `Disconnect ${conn.aspspName}? Sampolio will delete this connection’s transactions, category assignments and sync history, then ask the bank to revoke access. Cash accounts, recorded balances, shop rules and Split entries stay.`,
      header: "Disconnect bank",
      icon: <TriangleAlert size={16} />,
      acceptLabel: "Disconnect",
      severity: "danger",
      accept: async () => {
        setBusyId(conn.id);
        try {
          const res = await disconnectBankConnection(conn.id);
          if (!res.success) {
            toast(res.error ?? "Disconnect failed", "error");
            return;
          }
          loadGeneration.current++;
          setConnections((prev) => prev.filter((item) => item.id !== conn.id));
          if (res.data?.revokeFailed) {
            toast("Disconnected in Sampolio. Revocation could not be confirmed. Check access in your bank.", "info");
          } else {
            toast("Disconnected");
          }
          notifyDataChanged();
        } catch {
          toast("Could not confirm disconnection. Check your bank settings before retrying.", "error");
          void load();
        } finally {
          setBusyId(null);
        }
      },
    });

  const acceptConnectionUpdate = (updated: BankConnection) => {
    loadGeneration.current++;
    setConnections((prev) => prev.map((conn) =>
      conn.id === updated.id && (!conn.updatedAt || updated.updatedAt >= conn.updatedAt)
        ? updated
        : conn,
    ));
    notifyDataChanged();
  };

  const patchLink = async (
    connectionId: string,
    linkId: string,
    data: Parameters<typeof updateBankAccountLink>[2],
  ): Promise<boolean> => {
    try {
      const res = await updateBankAccountLink(connectionId, linkId, data);
      if (res.success && res.data) {
        acceptConnectionUpdate(res.data);
        return true;
      }
      toast(res.error ?? "Could not save bank account settings. Try again.", "error");
    } catch {
      toast("Could not save bank account settings. Try again.", "error");
    }
    void load();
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
        acceptConnectionUpdate(res.data);
        toast(data.closeDate === null ? "Using the usual closing day" : "Statement closing date saved");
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
            Sampolio reads your balances and transactions a few times a day and
            keeps them encrypted on this server. It can never make payments.
            Changes here are saved as you make them. Tap{" "}
            <MdHelpOutline className="inline align-text-bottom" /> for help.
          </p>
        </div>
        {configured && (
          <Button
            label="Connect a bank"
            icon={<MdAdd />}
            size="small"
            className="shrink-0 whitespace-nowrap"
            onClick={() => setDialogOpen(true)}
          />
        )}
      </div>

      {loadProblems.length > 0 && (
        <LoadError what={loadProblems.join(", ")} onRetry={load} stale={connections.length > 0} className="mb-3" />
      )}

      {!configured && !loadProblems.length && (
        <Message
          severity="info"
          className="mb-3 w-full"
          text={connections.length > 0
            ? "Bank sync is unavailable. You can still edit settings for previously linked accounts."
            : "Bank sync is not configured on this server. Add the Enable Banking secrets (app id, redirect URL, private key) to enable it."}
        />
      )}

      {configured && !loadProblems.length && connections.length === 0 && (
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
                    disabled={busyId === conn.id}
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
                    onSaved={() => toast("Bank account settings saved")}
                    onSaveClosingDate={(data) => saveClosingDate(conn.id, link.id, data)}
                  />
                ))}
              </div>

              {!!conn.formerAccounts?.length && (
                <p className={`${subtle} mt-3`}>
                  Left out of the latest consent: {conn.formerAccounts.map(formerAccountName).join(", ")}.
                  {" "}Their settings and history are kept. To bring them back, renew the consent
                  and select them at the bank.
                </p>
              )}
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
        <ConnectBankForm onCancel={() => setDialogOpen(false)} />
      </Dialog>
    </Card>
  );
}

/** Banks often name every account after its holder, so the number is needed too. */
function formerAccountName(link: BankAccountLink): string {
  const label = bankAccountLabel(link);
  const iban = maskIban(link.iban);
  return iban && iban !== label ? `${label} (${iban})` : label;
}

// Field help uses explicit tap/focus/hover triggers that remain attached as
// these independently saved fields update.
const TIPS = {
  customName:
    "A friendly name for this account, shown everywhere in Sampolio (cashflow lines, overview, the ledger). Cards often arrive unnamed from the bank — e.g. name it “Nordea Platinum”. Leave blank to use the bank’s name.",
  type: "How Sampolio uses this account. Cash and savings: every update sets the balance your forecast starts from. Credit card: its bill shows up in the account that pays it, and what you owe counts as debt. Other: only for looking at.",
  anchors:
    "Choose a cash account in the same currency. Its forecast uses the next usable bank balance. Leave this empty to collect transactions without updating a cash account.",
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
    "Stop refreshing this bank account and using its transactions in forecasts. Previously recorded balances stay in your history.",
};

type LinkPatch = Parameters<typeof updateBankAccountLink>[2];
type LinkSetting = keyof LinkPatch;
type LinkSave = { data: LinkPatch; status: "saving" | "error" };
const settingNames: Record<LinkSetting, string> = {
  customName: "display name", accountRole: "account type", linkedFinancialAccountId: "linked cash account",
  isExcluded: "sync preference", statementDay: "closing day", paymentDueDay: "payment due day",
  creditLimit: "credit limit", manualCreditLimit: "credit limit", expectedMonthlySpend: "expected monthly spend",
};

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
  disabled,
  onChange,
  isDark,
  inputId,
}: {
  label: string;
  tip: string;
  checked: boolean;
  disabled: boolean;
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
        disabled={disabled}
        onChange={(e) => onChange(!!e.value)}
      />
    </div>
  );
}

function AccountLinkRow({
  link,
  accounts,
  isDark,
  onPatch,
  onSaved,
  onSaveClosingDate,
}: {
  link: BankAccountLink;
  accounts: FinancialAccount[] | null;
  isDark: boolean;
  onPatch: (data: LinkPatch) => Promise<boolean>;
  onSaved: () => void;
  onSaveClosingDate: (data: CardStatementCloseOverrideInput) => Promise<boolean>;
}) {
  const subtle = `text-xs text-muted-foreground`;
  const fieldId = useId();
  const [saved, setSaved] = useState(false);
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const nameDraftRef = useRef<string | null>(null);
  const [edits, setEdits] = useState<Partial<Record<LinkSetting, LinkSave>>>({});
  const editsRef = useRef(edits);
  const saveQueue = useRef(Promise.resolve());

  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 1800);
    return () => clearTimeout(timer);
  }, [saved]);

  const changeNameDraft = (value: string | null) => {
    nameDraftRef.current = value;
    setNameDraft(value);
    if (value !== null) setSaved(false);
  };

  const queueSave = (field: LinkSetting, data: LinkPatch) => {
    const edit = { data, status: "saving" } as const;
    editsRef.current = { ...editsRef.current, [field]: edit };
    setEdits(editsRef.current);
    setSaved(false);
    saveQueue.current = saveQueue.current.then(async () => {
      const ok = await onPatch(data);
      if (editsRef.current[field] !== edit) return;
      const next = { ...editsRef.current };
      if (ok) {
        delete next[field];
        if (field === "customName" && nameDraftRef.current?.trim() === (data.customName ?? "")) {
          changeNameDraft(null);
        }
      } else {
        next[field] = { data, status: "error" };
      }
      editsRef.current = next;
      setEdits(next);
      if (ok && Object.keys(next).length === 0 && nameDraftRef.current === null) {
        setSaved(true);
        onSaved();
      }
    });
  };

  const patch = <Field extends LinkSetting>(field: Field, value: LinkPatch[Field]) =>
    queueSave(field, { [field]: value });
  const isSaving = (field: LinkSetting) => edits[field]?.status === "saving";
  const saving = Object.values(edits).some((edit) => edit.status === "saving");
  const failed = Object.entries(edits).filter((entry) => entry[1].status === "error") as [LinkSetting, LinkSave][];
  const retryFailed = () => {
    for (const [field, edit] of failed) {
      if (editsRef.current[field] !== edit) continue;
      const draft = nameDraftRef.current;
      if (field === "customName" && draft !== null) patch(field, draft.trim() || null);
      else queueSave(field, edit.data);
    }
  };

  const target = accounts?.find((account) => account.id === link.linkedFinancialAccountId);
  const targetProblem = !accounts || !link.linkedFinancialAccountId ? null
    : !target ? "The linked cash account is unavailable."
    : target.isArchived ? `${target.name} (${target.currency}) is archived.`
    : target.currency !== link.currency ? `${target.name} uses ${target.currency}. This bank account uses ${link.currency}.`
    : null;
  const accountOptions = [
    { label: "— not linked —", value: null },
    ...(accounts ?? [])
      .filter((account) => !account.isArchived && account.currency === link.currency)
      .map((account) => ({ label: `${account.name} (${account.currency})`, value: account.id })),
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
            <div className={subtle}>{describeBankAccountSync(link)}</div>
          </div>
        </div>
        <div className="shrink-0 text-right">
          <div role="status" className="min-h-4 text-xs">
            {saving ? (
              <span className="flex items-center gap-1 text-muted-foreground">
                <LoaderCircle size={12} className="animate-spin" aria-hidden /> Saving…
              </span>
            ) : failed.length > 0 ? (
              <span className="text-destructive">Save failed</span>
            ) : saved ? (
              <span className="flex items-center gap-1 text-foreground">
                <MdCheck aria-hidden /> Saved
              </span>
            ) : null}
          </div>
          {!saving && failed.length > 0 && (
            <Button
              text
              size="small"
              label="Retry"
              className="min-h-11"
              aria-label={`Retry saving changes for ${displayName}`}
              onClick={retryFailed}
            />
          )}
        </div>
      </div>

      {failed.length > 0 && (
        <p className="mb-3 text-xs text-destructive" role="alert">
          Couldn’t save {failed.map(([field]) => settingNames[field]).join(", ")}.
        </p>
      )}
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
            value={nameDraft ?? link.customName ?? ""}
            onChange={(e) => changeNameDraft(e.target.value)}
            onBlur={() => {
              const draft = nameDraftRef.current;
              if (draft === null) return;
              const pending = editsRef.current.customName;
              const expected = pending?.status === "saving" ? pending.data.customName : link.customName;
              const next = draft.trim();
              if (next !== (expected ?? "") || pending?.status === "error") patch("customName", next || null);
              else if (!pending) changeNameDraft(null);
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
            disabled={isSaving("accountRole")}
            onChange={(e) => {
              if (e.value !== null) patch("accountRole", e.value);
            }}
            className="w-full"
          />
        </div>

        <div>
          <FieldLabel
            label={isCard ? "Paid from account" : "Keeps up to date"}
            tip={isCard ? TIPS.paidFrom : TIPS.anchors}
            isDark={isDark}
            htmlFor={`${fieldId}-linked`}
          />
          <Dropdown
            inputId={`${fieldId}-linked`}
            value={link.linkedFinancialAccountId ?? null}
            options={accountOptions}
            disabled={!accounts || isSaving("linkedFinancialAccountId")}
            aria-describedby={targetProblem ? `${fieldId}-mapping-problem` : undefined}
            // Keep the unlinked sentinel normalized at the action boundary.
            onChange={(e) =>
              patch("linkedFinancialAccountId", typeof e.value === "string" ? e.value : null)
            }
            className="w-full"
            placeholder={accounts ? "Choose account" : "Accounts unavailable"}
          />
        </div>
        {targetProblem && (
          <AlertBanner severity="warn" className="sm:col-span-2">
            <span id={`${fieldId}-mapping-problem`} className="wrap-anywhere">
              {targetProblem} Choose an active {link.currency} account or unlink it.
            </span>
            <Button
              text
              size="small"
              className="ml-1 min-h-11"
              label="Unlink account"
              disabled={isSaving("linkedFinancialAccountId")}
              onClick={() => patch("linkedFinancialAccountId", null)}
            />
          </AlertBanner>
        )}

        {isCard && (
          <>
            <div>
              <FieldLabel
                label="Statement closes (day)"
                tip={TIPS.statementDay}
                isDark={isDark}
                htmlFor={`${fieldId}-statement`}
              />
              <SavedNumber
                inputId={`${fieldId}-statement`}
                value={link.statementDay ?? null}
                onSave={(value) => patch("statementDay", value)}
                disabled={isSaving("statementDay")}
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
              <SavedNumber
                inputId={`${fieldId}-due`}
                value={link.paymentDueDay ?? null}
                onSave={(value) => patch("paymentDueDay", value)}
                disabled={isSaving("paymentDueDay")}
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
              <SavedNumber
                inputId={`${fieldId}-limit`}
                value={link.manualCreditLimit ?? null}
                onSave={(value) => patch("manualCreditLimit", value)}
                disabled={isSaving("manualCreditLimit")}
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
              <SavedNumber
                inputId={`${fieldId}-spend`}
                value={link.expectedMonthlySpend ?? null}
                onSave={(value) => patch("expectedMonthlySpend", value)}
                disabled={isSaving("expectedMonthlySpend")}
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
              If the closing day is blank, entering a due day suggests a closing
              day about {STATEMENT_GRACE_DAYS} days earlier. Check it against your
              statement. Enter a credit limit only if your bank leaves it out.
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
          disabled={isSaving("isExcluded")}
          onChange={(value) => patch("isExcluded", value)}
          isDark={isDark}
          inputId={`${fieldId}-exclude`}
        />
      </div>

      {isCard && !link.isExcluded && !targetProblem && (
        <Message
          severity="warn"
          className="w-full mt-3"
          text={canBillCard(link, target)
            ? "Card bills appear automatically in the paying account. Check for manual payments that would count the bill twice."
            : !target
              ? "Choose an active payment account to include this card in Cashflow."
              : "Set both the statement day and payment due day to include this card in Cashflow."}
        />
      )}
    </div>
  );
}
