// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDemoMask } from "@/lib/demo-mode";
import { getAccounts } from "@/lib/actions/accounts";
import { confirmDialog } from "@/components/ui/confirm-dialog";
import { disconnectBankConnection, getBankConnections, updateBankAccountLink } from "@/lib/actions/bank";
import { notifyRemoteDataChanged } from "@/lib/hooks/use-data-refresh";
import type { ApiResponse, BankConnection, FinancialAccount } from "@/types";
import { BankConnectionsPanel } from "./bank-connections-panel";

const device = vi.hoisted(() => ({
  on: false,
  listeners: new Set<() => void>(),
}));
const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));
vi.mock("@/components/layout/app-layout", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useAppContext: () => ({
      demoMasked: useSyncExternalStore(
        (listener) => {
          device.listeners.add(listener);
          return () => {
            device.listeners.delete(listener);
          };
        },
        () => device.on,
      ),
    }),
  };
});
vi.mock("@/components/providers/theme-provider", () => ({
  useTheme: () => ({ theme: "dark" }),
}));
vi.mock("@/components/providers/toast-provider", () => ({
  useToast: () => toast,
}));
vi.mock("@/components/ui/confirm-dialog", () => ({ confirmDialog: vi.fn() }));
vi.mock("@/lib/actions/accounts", () => ({
  getAccounts: vi.fn(async () => ({ success: true, data: [] })),
}));
vi.mock("@/lib/actions/bank", () => ({
  getBankFeatureStatus: vi.fn(async () => ({
    success: true,
    data: { configured: true },
  })),
  getBankConnections: vi.fn(async () => ({
    success: true,
    data: [
      {
        id: "synthetic-bank",
        aspspName: "Synthetic bank",
        status: "active",
        validUntil: "2030-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
        linkedAccounts: [
          {
            id: "synthetic-link",
            connectionId: "synthetic-bank",
            accountUid: "synthetic",
            name: "Synthetic current account",
            currency: "EUR",
            accountRole: "cash",
            lastBalance: 2400,
            lastBalanceAt: "2026-01-02T10:00:00.000Z",
            lastSyncedAt: "2026-01-03T10:00:00.000Z",
          },
        ],
      },
    ],
  })),
  listBankAspsps: vi.fn(),
  startBankConnection: vi.fn(),
  refreshBankConnection: vi.fn(),
  reconnectBankConnection: vi.fn(),
  disconnectBankConnection: vi.fn(),
  updateBankAccountLink: vi.fn(),
  setCardStatementCloseOverride: vi.fn(),
}));
afterEach(() => {
  device.on = false;
  setDemoMask(false);
  window.history.replaceState({}, "", "/");
  vi.clearAllMocks();
});
function toggle(on: boolean) {
  act(() => {
    setDemoMask(on);
    device.on = on;
    device.listeners.forEach((listener) => listener());
  });
}
describe("populated bank configuration material and privacy", () => {
  it("keeps cached bank cards on themed surfaces and immediately updates every displayed balance", async () => {
    const { container } = render(<BankConnectionsPanel />);
    await screen.findByText("Synthetic current account");
    const card = container.querySelector('[data-slot="bank-account-config"]')!;
    expect(card).toHaveClass("bg-muted", "border-border");
    expect(card.className).not.toMatch(/(?:bg|border)-(?:gray|slate|blue)-/);
    expect(card.textContent).toMatch(/2\s?400,00/);
    expect(card.textContent).toMatch(/Account last synced 3\.1\.2026 .+ · Balance last fetched 2\.1\.2026/);
    toggle(true);
    expect(card.textContent).toContain("✱✱✱");
    expect(card.textContent).toContain("Balance last fetched 2.1.2026");
    expect(card.textContent).not.toMatch(/2\s?400,00/);
    toggle(false);
    expect(card.textContent).not.toContain("✱✱✱");
    expect(card.textContent).toMatch(/2\s?400,00/);
  });
});

describe("bank account settings", () => {
  const readConnections = vi.mocked(getBankConnections);
  const originalReadConnections = readConnections.getMockImplementation()!;
  const readAccounts = vi.mocked(getAccounts);
  const originalReadAccounts = readAccounts.getMockImplementation()!;
  const save = vi.mocked(updateBankAccountLink);
  let connection: BankConnection;

  beforeEach(async () => {
    const original = await originalReadConnections();
    [connection] = original.data!;
    connection.updatedAt = connection.createdAt;
    readConnections.mockImplementation(async () => ({ success: true, data: [structuredClone(connection)] }));
  });

  afterEach(() => {
    readConnections.mockImplementation(originalReadConnections);
    readAccounts.mockImplementation(originalReadAccounts);
    save.mockReset();
  });

  function applyUpdate(data: Parameters<typeof updateBankAccountLink>[2]): ApiResponse<BankConnection> {
    const { customName, linkedFinancialAccountId, isExcluded, paymentDueDay } = data;
    Object.assign(connection.linkedAccounts[0], {
      ...(customName !== undefined && { customName: customName ?? undefined }),
      ...(linkedFinancialAccountId !== undefined && { linkedFinancialAccountId: linkedFinancialAccountId ?? undefined }),
      ...(isExcluded !== undefined && { isExcluded }),
      ...(paymentDueDay !== undefined && { paymentDueDay: paymentDueDay ?? undefined }),
    });
    return { success: true, data: structuredClone(connection) };
  }

  it("explains retention and distinguishes local deletion from a failed bank revoke", async () => {
    render(<BankConnectionsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect Synthetic bank" }));
    const prompt = vi.mocked(confirmDialog).mock.calls[0][0];
    expect(prompt.severity).toBe("danger");
    expect(prompt.message).toMatch(/recorded balances, shop rules and Split entries stay/);
    expect(disconnectBankConnection).not.toHaveBeenCalled();
    vi.mocked(disconnectBankConnection).mockResolvedValueOnce({ success: true, data: { revokeFailed: true } });
    readConnections.mockRejectedValueOnce(new Error("network detail"));
    await act(async () => { await prompt.accept!(); });
    expect(toast.info).toHaveBeenCalledWith("Info", expect.stringContaining("Check access in your bank"));
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.queryByText("Synthetic current account")).not.toBeInTheDocument();
  });

  it("releases the busy control when a disconnect request is interrupted", async () => {
    vi.mocked(disconnectBankConnection).mockRejectedValueOnce(new Error("network detail"));
    render(<BankConnectionsPanel />);
    const button = await screen.findByRole("button", { name: "Disconnect Synthetic bank" });
    fireEvent.click(button);
    await act(async () => { await vi.mocked(confirmDialog).mock.calls[0][0].accept!(); });
    expect(toast.error).toHaveBeenCalledWith("Error", expect.stringContaining("Could not confirm disconnection"));
    expect(button).toBeEnabled();
  });

  it("distinguishes a failed read from an empty bank list and retries", async () => {
    readConnections.mockRejectedValueOnce(new Error("network detail"));
    render(<BankConnectionsPanel />);
    expect(await screen.findByText(/Couldn't load bank connections/)).toBeInTheDocument();
    expect(screen.queryByText(/No banks connected/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Synthetic current account");
    expect(screen.queryByText(/Couldn't load/)).not.toBeInTheDocument();
  });

  it("keeps a name draft during a failed account reload", async () => {
    render(<BankConnectionsPanel />);
    const name = await screen.findByRole("textbox", { name: "Display name" });
    fireEvent.change(name, { target: { value: "In progress" } });
    readAccounts.mockResolvedValueOnce({ success: false, error: "network detail" });
    act(() => notifyRemoteDataChanged());
    await screen.findByText(/Couldn't load cash accounts/);
    expect(name).toHaveValue("In progress");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText(/Couldn't load/)).not.toBeInTheDocument());
    expect(name).toHaveValue("In progress");
  });

  it("keeps a failed change retryable after another setting saves", async () => {
    save.mockRejectedValueOnce(new Error("network detail"));
    save.mockImplementation(async (_connectionId, _linkId, data) => applyUpdate(data));
    render(<BankConnectionsPanel />);
    const exclude = await screen.findByRole("switch", { name: "Exclude from sync" });
    fireEvent.click(exclude);
    expect(await screen.findByText("Save failed")).toBeInTheDocument();
    expect(screen.getByText("Couldn’t save sync preference.")).toBeInTheDocument();
    expect(exclude).not.toBeChecked();
    expect(toast.error).toHaveBeenCalledWith("Error", "Could not save bank account settings. Try again.");

    const name = screen.getByRole("textbox", { name: "Display name" });
    fireEvent.change(name, { target: { value: "Daily cash" } });
    fireEvent.blur(name);
    await screen.findByText("Daily cash");
    const retry = await screen.findByRole("button", { name: "Retry saving changes for Daily cash" });
    expect(toast.success).not.toHaveBeenCalled();

    fireEvent.click(retry);
    await waitFor(() => expect(exclude).toBeChecked());
    expect(save).toHaveBeenLastCalledWith("synthetic-bank", "synthetic-link", { isExcluded: true });
    expect(screen.queryByText("Save failed")).not.toBeInTheDocument();
  });

  it("protects the newer name draft from an earlier save and a remote refresh", async () => {
    const first = Promise.withResolvers<ApiResponse<BankConnection>>();
    save.mockReturnValueOnce(first.promise);
    save.mockImplementation(async (_connectionId, _linkId, data) => applyUpdate(data));
    render(<BankConnectionsPanel />);
    const name = await screen.findByRole("textbox", { name: "Display name" });
    fireEvent.change(name, { target: { value: "First name" } });
    fireEvent.blur(name);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    fireEvent.change(name, { target: { value: "Second name" } });
    await act(async () => first.resolve(applyUpdate({ customName: "First name" })));
    await screen.findByText("First name");
    await act(async () => {
      connection.linkedAccounts[0].customName = "Name from another tab";
      notifyRemoteDataChanged();
    });
    await screen.findByText("Name from another tab");
    expect(name).toHaveValue("Second name");
    expect(screen.queryByText("Saved")).not.toBeInTheDocument();
    fireEvent.blur(name);
    await screen.findByText("Second name");
    expect(save).toHaveBeenLastCalledWith("synthetic-bank", "synthetic-link", { customName: "Second name" });
  });

  it("reports saving until two queued edits have both completed", async () => {
    const first = Promise.withResolvers<ApiResponse<BankConnection>>();
    const second = Promise.withResolvers<ApiResponse<BankConnection>>();
    save.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    render(<BankConnectionsPanel />);
    const name = await screen.findByRole("textbox", { name: "Display name" });
    const exclude = screen.getByRole("switch", { name: "Exclude from sync" });
    fireEvent.change(name, { target: { value: "Daily cash" } });
    fireEvent.blur(name);
    fireEvent.click(exclude);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    await act(async () => first.resolve(applyUpdate({ customName: "Daily cash" })));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Saving…")).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
    await act(async () => second.resolve(applyUpdate({ isExcluded: true })));
    expect(await screen.findByText("Saved")).toBeInTheDocument();
    expect(exclude).toBeChecked();
    expect(screen.getByText("Daily cash")).toBeInTheDocument();
  });

  it("saves the due day without a client-generated closing day", async () => {
    connection.linkedAccounts[0].accountRole = "credit-card";
    save.mockImplementation(async (_connectionId, _linkId, data) => applyUpdate(data));
    render(<BankConnectionsPanel />);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Payment due (day)"), "15{Enter}");
    await waitFor(() => expect(save).toHaveBeenCalledWith("synthetic-bank", "synthetic-link", { paymentDueDay: 15 }));
  });

  it.each([
    ["foreign", "Travel cash uses USD. This bank account uses EUR."],
    ["archived", "Old cash (EUR) is archived."],
    ["missing", "The linked cash account is unavailable."],
  ])("shows a clear warning and lets the user unlink a %s target", async (target, warning) => {
    connection.linkedAccounts[0].linkedFinancialAccountId = target;
    const makeAccount = (id: string, name: string, currency: FinancialAccount["currency"], isArchived = false): FinancialAccount => ({
      id, name, currency, isArchived, userId: "user-alex", startingBalance: 0,
      startingDate: "2026-01", planningHorizonMonths: 12, createdAt: connection.createdAt, updatedAt: connection.createdAt,
    });
    readAccounts.mockResolvedValue({ success: true, data: [
      makeAccount("daily", "Daily cash", "EUR"),
      makeAccount("foreign", "Travel cash", "USD"),
      makeAccount("archived", "Old cash", "EUR", true),
    ] });
    save.mockImplementation(async (_connectionId, _linkId, data) => applyUpdate(data));
    render(<BankConnectionsPanel />);
    expect(await screen.findByText(`${warning} Choose an active EUR account or unlink it.`)).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByLabelText("Keeps up to date"));
    expect(await screen.findByRole("option", { name: "Daily cash (EUR)" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Travel cash (USD)" })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Old cash (EUR)" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Unlink account" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Unlink account" })).not.toBeInTheDocument());
    expect(save).toHaveBeenCalledWith("synthetic-bank", "synthetic-link", { linkedFinancialAccountId: null });
  });
});

it("says which accounts the latest consent left out, by number when the bank reuses a name", async () => {
  const actions = await import("@/lib/actions/bank");
  const connections = vi.mocked(actions.getBankConnections);
  const previous = connections.getMockImplementation()!;
  const { data } = await previous();
  const [stored] = data!;
  const former = (id: string, over: Partial<BankConnection["linkedAccounts"][number]>) => ({ ...stored.linkedAccounts[0], id, ...over });
  connections.mockResolvedValue({ success: true, data: [{ ...stored, formerAccounts: [
    former("old-1", { name: "ALEX EXAMPLE", iban: "FI0000000000001234" }),
    former("old-2", { name: undefined, accountRole: "credit-card" }),
  ] }] });
  try {
    render(<BankConnectionsPanel />);
    expect(await screen.findByText(/Left out of the latest consent: ALEX EXAMPLE \(FI••••1234\), Credit card\./)).toBeInTheDocument();
  } finally {
    connections.mockImplementation(previous);
  }
});

it("saves and clears a statement date on a stored card while bank sync is unavailable", async () => {
  const actions = await import("@/lib/actions/bank");
  const status = vi.mocked(actions.getBankFeatureStatus);
  const connections = vi.mocked(actions.getBankConnections);
  const save = vi.mocked(actions.setCardStatementCloseOverride);
  const previousStatus = status.getMockImplementation()!;
  const previousConnections = connections.getMockImplementation()!;
  const connection: BankConnection = {
    id: "synthetic-bank",
    userId: "user-alex",
    aspspName: "Synthetic bank",
    aspspCountry: "FI",
    status: "active",
    psuType: "personal",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    linkedAccounts: [{
      id: "synthetic-card",
      connectionId: "synthetic-bank",
      accountUid: "synthetic",
      name: "Synthetic card",
      currency: "EUR",
      accountRole: "credit-card",
    }],
  };
  status.mockResolvedValue({ success: true, data: { configured: false } });
  connections.mockImplementation(async () => ({ success: true, data: [connection] }));
  save.mockImplementation(async (_connectionId, _linkId, { month, closeDate }) => {
    connection.linkedAccounts[0].statementCloseOverrides = closeDate ? { [month]: closeDate } : undefined;
    return { success: true, data: connection };
  });

  try {
    render(<BankConnectionsPanel />);
    await screen.findByText("Synthetic card");
    expect(screen.queryByRole("button", { name: "Connect a bank" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Refresh now" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Renew consent" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Disconnect Synthetic bank" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Statement closing dates"));
    fireEvent.change(screen.getByLabelText("Statement month"), { target: { value: "2026-02" } });
    const date = screen.getByLabelText("Closing date");
    expect(date).toHaveAttribute("max", "2026-02-28");
    fireEvent.change(date, { target: { value: "2026-02-24" } });
    fireEvent.click(screen.getByRole("button", { name: "Save closing date" }));
    expect(await screen.findByRole("button", { name: /edit closing date for february 2026/i })).toHaveTextContent("24.2.2026");
    expect(save).toHaveBeenCalledWith("synthetic-bank", "synthetic-card", { month: "2026-02", closeDate: "2026-02-24" });
    expect(toast.success).toHaveBeenCalledWith("Done", "Statement closing date saved");

    fireEvent.click(screen.getByRole("button", { name: "Use usual closing day" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Use usual closing day" })).not.toBeInTheDocument());
    expect(save).toHaveBeenLastCalledWith("synthetic-bank", "synthetic-card", { month: "2026-02", closeDate: null });
    expect(date).toHaveValue("");
  } finally {
    status.mockImplementation(previousStatus);
    connections.mockImplementation(previousConnections);
    save.mockReset();
  }
});


describe("bank connection feedback", () => {
  it("shows cancellation as information and preserves unrelated URL state", async () => {
    window.history.replaceState({ key: 'value' }, '', '/settings?tab=banking&bankError=cancelled#section');
    render(<BankConnectionsPanel />);
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('Info', expect.stringContaining('cancelled')));
    expect(toast.error).not.toHaveBeenCalled();
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/settings?tab=banking#section');
    expect(window.history.state).toEqual({ key: 'value' });
  });

  it('uses safe failure feedback for untrusted callback text', async () => {
    window.history.replaceState({}, '', '/settings?bankError=sensitive-provider-detail');
    render(<BankConnectionsPanel />);
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(JSON.stringify(toast.error.mock.calls)).not.toContain('sensitive-provider-detail');
  });

  it('explains extended history authentication and safely handles a bank-list network failure', async () => {
    const { listBankAspsps } = await import('@/lib/actions/bank');
    vi.mocked(listBankAspsps).mockRejectedValueOnce(new Error('sensitive-provider-detail'));
    render(<BankConnectionsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Connect a bank' }));
    expect(await screen.findByText(/access older transaction history/i)).toBeInTheDocument();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Error', 'Could not load banks. Please try again.'));
    expect(JSON.stringify(toast.error.mock.calls)).not.toContain('sensitive-provider-detail');
  });
});

describe('bank transaction reference review', () => {
  it('shows a review warning on the affected connection', async () => {
    const { getBankConnections } = await import('@/lib/actions/bank');
    const original = await getBankConnections();
    vi.mocked(getBankConnections).mockResolvedValueOnce({
      success: true,
      data: original.data!.map(connection => ({ ...connection, lastSyncStatus: 'error', lastError: 'TRANSACTION_REFERENCE_CHANGED' })),
    });
    render(<BankConnectionsPanel />);
    expect(await screen.findByText(/transaction may have changed its reference/i)).toBeInTheDocument();
    expect(screen.queryByText(/TRANSACTION_REFERENCE_CHANGED/)).not.toBeInTheDocument();
  });

  it('does not announce a successful refresh when an account requires review', async () => {
    const { refreshBankConnection } = await import('@/lib/actions/bank');
    vi.mocked(refreshBankConnection).mockResolvedValueOnce({
      success: true,
      data: { id: 'run', connectionId: 'synthetic-bank', trigger: 'manual', startedAt: '2026-01-01', status: 'partial', psuPresent: false,
        perAccount: [{ linkedAccountId: 'synthetic-link', balanceFetched: false, txAdded: 0, txUpdated: 0, error: 'TRANSACTION_REFERENCE_CHANGED' }] },
    });
    render(<BankConnectionsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Refresh now' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Error', expect.stringContaining('transaction may have changed its reference')));
    expect(toast.success).not.toHaveBeenCalledWith('Done', 'Refreshed');
  });
});

describe('bank refresh and callback success feedback', () => {
  it('reports an unavailable balance on a successful ledger refresh', async () => {
    const { refreshBankConnection } = await import('@/lib/actions/bank');
    vi.mocked(refreshBankConnection).mockResolvedValueOnce({
      success: true,
      data: { id: 'run', connectionId: 'synthetic-bank', trigger: 'manual', startedAt: '2026-01-01', status: 'ok', psuPresent: true,
        perAccount: [{ linkedAccountId: 'synthetic-link', balanceFetched: false, txAdded: 1, txUpdated: 0 }] },
    });
    render(<BankConnectionsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Refresh now' }));
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('Info', expect.stringContaining('balances were unavailable')));
    expect(toast.success).not.toHaveBeenCalledWith('Done', 'Refreshed');
  });

  it('shows a percent sign in the connected bank name without decoding twice', async () => {
    window.history.replaceState({}, '', '/settings?tab=banking&bankConnected=100%25%20Bank');
    render(<BankConnectionsPanel />);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Done', 'Connected 100% Bank'));
    expect(window.location.search).toBe('?tab=banking');
  });

  it.each([
    ['incomplete', 'The first sync did not finish'],
    ['balances', 'Some balances were unavailable'],
  ])('reports %s after consent and clears only callback parameters', async (issue, message) => {
    window.history.replaceState({ key: 'preserve' }, '', `/settings?tab=banking&bankConnected=Example&bankSync=${issue}#section`);
    render(<BankConnectionsPanel />);
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('Info', expect.stringContaining(`Connected Example. ${message}`)));
    expect(toast.success).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?tab=banking');
    expect(window.location.hash).toBe('#section');
    expect(window.history.state).toMatchObject({ key: 'preserve' });
  });

  it('reports a partial refresh as a failure instead of success', async () => {
    const { refreshBankConnection } = await import('@/lib/actions/bank');
    vi.mocked(refreshBankConnection).mockResolvedValueOnce({
      success: true,
      data: { id: 'run', connectionId: 'synthetic-bank', trigger: 'manual', startedAt: '2026-01-01', status: 'partial', psuPresent: false, perAccount: [] },
    });
    render(<BankConnectionsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Refresh now' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Error', expect.stringContaining('did not complete')));
    expect(toast.success).not.toHaveBeenCalledWith('Done', 'Refreshed');
    expect(screen.getByRole('button', { name: 'Refresh now' })).not.toBeDisabled();
  });

  it('recovers the refresh control after a network exception', async () => {
    const { refreshBankConnection } = await import('@/lib/actions/bank');
    vi.mocked(refreshBankConnection).mockRejectedValueOnce(new Error('network detail'));
    render(<BankConnectionsPanel />);
    fireEvent.click(await screen.findByRole('button', { name: 'Refresh now' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Error', 'Bank refresh failed. Please try again.'));
    expect(screen.getByRole('button', { name: 'Refresh now' })).not.toBeDisabled();
  });
});
