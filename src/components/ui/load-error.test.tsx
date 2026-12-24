// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { LoadError } from './load-error';

it('explains the failure and retries once per tap', async () => {
  let finish!: () => void;
  const onRetry = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
  renderWithProviders(<LoadError what="your groups" onRetry={onRetry} />);
  expect(screen.getByText(/Couldn't load your groups/)).toHaveTextContent('Your data is safe');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Retrying…' }));
  expect(onRetry).toHaveBeenCalledTimes(1);
  finish();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument());
});

it('says when older data is still on screen', () => {
  renderWithProviders(<LoadError what="your groups" stale onRetry={vi.fn()} />);
  expect(screen.getByText(/Showing what loaded last/)).toBeInTheDocument();
});
