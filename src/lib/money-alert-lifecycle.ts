import { v4 as uuidv4 } from 'uuid';

// Shared by instrumentation and the request bundles that reset or detach data.
const globalState = globalThis as typeof globalThis & { __sampolioMoneyAlertRuns?: Map<string, string> };

/** Reset and disconnect call this synchronously after committing local changes. */
export function cancelMoneyAlerts(userId: string): void {
  globalState.__sampolioMoneyAlertRuns?.delete(userId);
}

export function beginMoneyAlertRun(userId: string) {
  const runs = globalState.__sampolioMoneyAlertRuns ??= new Map();
  if (runs.has(userId)) return null;

  const token = uuidv4();
  runs.set(userId, token);
  const isCurrent = () => runs.get(userId) === token;
  return {
    token,
    isCurrent,
    finish() {
      if (isCurrent()) runs.delete(userId);
    },
  };
}
