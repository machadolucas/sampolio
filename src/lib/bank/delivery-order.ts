// The scheduler and request handlers can load separate bundles in this process.
// Only overlapping requests can arrive out of order. When all requests finish,
// no earlier observation can still arrive, so discard the per-ledger marks.
interface DeliveryOrder {
  next: number;
  active: number;
  accepted: Map<string, number>;
}
const order = (globalThis as { __sampolioDeliveryOrder?: DeliveryOrder }).__sampolioDeliveryOrder ??= {
  next: 0, active: 0, accepted: new Map<string, number>(),
};

/** Allocate before fetching the first booked page, even when the ledger will be empty. */
export function beginDelivery() {
  order.active++;
  const sequence = ++order.next;
  return {
    canApply(userId: string, linkId: string) {
      return (order.accepted.get(`${userId}:${linkId}`) ?? 0) <= sequence;
    },
    accepted(userId: string, linkId: string) {
      order.accepted.set(`${userId}:${linkId}`, sequence);
    },
    finish() {
      if (--order.active === 0) order.accepted.clear();
    },
  };
}

export type BankDelivery = ReturnType<typeof beginDelivery>;
