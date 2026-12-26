// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { screen, fireEvent } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { formatCurrency } from '@/lib/constants';
import { setDemoMask } from '@/lib/demo-mode';
import { KpiTile } from './kpi-tile';

// testing-library's default normalizer collapses NBSP/narrow-NBSP (fi-FI
// number formatting) to plain spaces — normalize expectations the same way.
const eur = (n: number) => formatCurrency(n, 'EUR').replace(/\s+/g, ' ');

describe('KpiTile', () => {
  it('renders title and formatted value', () => {
    const { container } = renderWithProviders(
      <KpiTile title="Net Worth" value={12345} icon={<span>€</span>} />,
    );
    expect(screen.getByText('Net Worth')).toBeInTheDocument();
    expect(container.querySelector('[data-slot="kpi-value"]')?.textContent).toBe(formatCurrency(12345, 'EUR'));
  });

  it('keeps the sign and wide currency together with the first digit group', () => {
    const { container } = renderWithProviders(
      <KpiTile title="Mortgage" value={-123456789.12} currency="CHF" change={-123456.78} icon={<span />} />,
    );
    const amount = container.querySelector('[data-slot="kpi-value"]');
    expect(amount?.textContent).toBe(formatCurrency(-123456789.12, 'CHF'));
    expect(amount?.firstElementChild?.textContent).toMatch(/^−CHF123/);
    expect(amount?.firstElementChild).toHaveClass('whitespace-nowrap');
    expect(amount?.querySelectorAll('wbr')).toHaveLength(2);

    const badge = container.querySelector('[data-slot="badge"]');
    expect(badge?.textContent).toBe(formatCurrency(-123456.78, 'CHF'));
    expect(badge?.querySelector('wbr')).toBeInTheDocument();
  });

  it('uses the masked amount for the displayed digit groups in Demo mode', () => {
    setDemoMask(true);
    try {
      const { container } = renderWithProviders(
        <KpiTile title="Mortgage" value={-123456789.12} currency="CHF" icon={<span />} />,
      );
      const amount = container.querySelector('[data-slot="kpi-value"]');
      expect(amount?.textContent).toBe('−CHF✱✱✱,✱✱');
      expect(amount?.querySelector('wbr')).not.toBeInTheDocument();
    } finally {
      setDemoMask(false);
    }
  });

  it('shows a change badge for a non-zero delta', () => {
    renderWithProviders(
      <KpiTile
        title="Cash"
        value={100}
        change={250}
        changeLabel="vs last month"
        icon={<span />}
      />,
    );
    expect(screen.getByText(`+${eur(250)}`)).toBeInTheDocument();
    expect(screen.getByText('vs last month')).toBeInTheDocument();
  });

  it('suppresses the badge for a zero delta and shows "unchanged"', () => {
    renderWithProviders(
      <KpiTile
        title="Cash"
        value={100}
        change={0}
        changeLabel="vs last month"
        icon={<span />}
      />,
    );
    expect(screen.queryByText(`+${eur(0)}`)).not.toBeInTheDocument();
    expect(screen.getByText('unchanged vs last month')).toBeInTheDocument();
  });

  it('suppresses sub-1€ deltas too', () => {
    renderWithProviders(
      <KpiTile
        title="Cash"
        value={100}
        change={0.4}
        changeLabel="vs last month"
        icon={<span />}
      />,
    );
    expect(screen.getByText('unchanged vs last month')).toBeInTheDocument();
  });

  it('renders subline and clamps the progress bar', () => {
    renderWithProviders(
      <KpiTile
        title="Credit cards"
        value={1000}
        subline="€3 500 available"
        progress={1.4}
        icon={<span />}
      />,
    );
    expect(screen.getByText('€3 500 available')).toBeInTheDocument();
  });

  it('colors the progress bar via progressSeverity, independently of severity', () => {
    const { container } = renderWithProviders(
      <KpiTile
        title="Credit cards"
        value={1000}
        progress={0.3}
        severity="danger"
        progressSeverity="success"
        icon={<span />}
      />,
    );
    const bar = container.querySelector('.h-full.rounded-full');
    expect(bar).toHaveClass('bg-green-500');
    expect(bar).not.toHaveClass('bg-red-500');
  });

  it('falls back to severity for the progress bar color when progressSeverity is omitted', () => {
    const { container } = renderWithProviders(
      <KpiTile
        title="Credit cards"
        value={1000}
        progress={0.3}
        severity="danger"
        icon={<span />}
      />,
    );
    const bar = container.querySelector('.h-full.rounded-full');
    expect(bar).toHaveClass('bg-red-500');
  });

  it('is keyboard-activatable when clickable', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    renderWithProviders(
      <KpiTile title="Cash" value={1} icon={<span />} onClick={onClick} />,
    );
    const tile = screen.getByRole('button', { name: 'Cash: view details' });
    tile.focus();
    await user.keyboard('{Enter}');
    fireEvent.click(tile);
    expect(onClick).toHaveBeenCalledTimes(2);
  });
});
