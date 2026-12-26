'use client';

import { Toast } from '@base-ui/react/toast';
import { CheckCircle2, CircleAlert, Info, X } from 'lucide-react';
import {
  createContext,
  useContext,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';
import { Button } from '../ui/button';

export interface ToastMessage {
  severity?: 'success' | 'info' | 'warn' | 'error' | 'secondary' | 'contrast';
  summary?: ReactNode;
  detail?: ReactNode;
  life?: number;
  sticky?: boolean;
  /** One follow-up, e.g. Undo. Running it closes the toast. */
  action?: { label: string; onClick: () => void };
}
interface ToastContextValue {
  show: (message: ToastMessage | ToastMessage[]) => void;
  success: (summary: ReactNode, detail?: ReactNode) => void;
  error: (summary: string, detail?: string) => void;
  info: (summary: string, detail?: string) => void;
  dismissRoutineSuccess: () => void;
}
const ROUTINE_SUCCESS_ID = 'sampolio-routine-success';
const ToastContext = createContext<ToastContextValue | null>(null);

// A tap can synthesize mouse enter/move without a corresponding leave,
// pausing the next notice indefinitely. Keyboard focus still pauses timers.
function ignoreTouchHover(event: { preventBaseUIHandler(): void }) {
  if (window.matchMedia('(hover: none)').matches) event.preventBaseUIHandler();
}

function ToastFollowUp({ action, close }: {
  action: NonNullable<ToastMessage['action']>;
  close: () => void;
}) {
  const invoked = useRef(false);
  return (
    <Button
      label={action.label}
      outlined
      size="small"
      className="max-w-[40%] shrink-0 wrap-anywhere [&>[data-slot=button-label]]:block"
      onClick={() => {
        if (invoked.current) return;
        invoked.current = true;
        close();
        action.onClick();
      }}
    />
  );
}

function ToastSurface({ children }: { children: ReactNode }) {
  const manager = Toast.useToastManager<{ action?: ToastMessage['action'] }>();
  const { add, close } = manager;
  const value = useMemo<ToastContextValue>(() => {
    const addMessage = (message: ToastMessage, id?: string) => {
      add({
        id,
        title: message.summary,
        description: message.detail,
        type: message.severity,
        priority: message.severity === 'error' ? 'high' : 'low',
        timeout: message.sticky ? 0 : (message.life ?? 3000),
        data: { action: message.action },
      });
    };
    return {
      show: (input) => {
        for (const message of Array.isArray(input) ? input : [input]) addMessage(message);
      },
      success: (summary: ReactNode, detail?: ReactNode) =>
        addMessage({ severity: 'success', summary, detail, life: 2000 }, ROUTINE_SUCCESS_ID),
      error: (summary: string, detail?: string) =>
        addMessage({ severity: 'error', summary, detail, life: 5000 }),
      info: (summary: string, detail?: string) =>
        addMessage({ severity: 'info', summary, detail, life: 3000 }),
      dismissRoutineSuccess: () => close(ROUTINE_SUCCESS_ID),
    };
  }, [add, close]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <Toast.Portal>
        <Toast.Viewport
          className="ui-toast-viewport"
          onMouseEnter={ignoreTouchHover}
          onMouseMove={ignoreTouchHover}
        >
          {manager.toasts.map((toast) => (
            <Toast.Root
              key={toast.id}
              toast={toast}
              className="ui-toast"
              data-tone={toast.type}
            >
              <Toast.Content className="flex items-start gap-3">
                <span className="mt-1 shrink-0" aria-hidden="true">
                  {toast.type === 'success' ? (
                    <CheckCircle2 size={20} />
                  ) : toast.type === 'error' || toast.type === 'warn' ? (
                    <CircleAlert size={20} />
                  ) : (
                    <Info size={20} />
                  )}
                </span>
                <div className="min-w-0 flex-1 wrap-anywhere">
                  <Toast.Title className="font-semibold" />
                  <Toast.Description className="mt-0.5 text-sm opacity-80" />
                </div>
                {toast.data?.action && (
                  <ToastFollowUp
                    action={toast.data.action}
                    close={() => close(toast.id)}
                  />
                )}
                <Toast.Close
                  render={
                    <Button
                      variant="ghost"
                      icon={<X />}
                      aria-label="Dismiss notification"
                      className="shrink-0"
                    />
                  }
                />
              </Toast.Content>
            </Toast.Root>
          ))}
        </Toast.Viewport>
      </Toast.Portal>
    </ToastContext.Provider>
  );
}
export function ToastProvider({ children }: { children: ReactNode }) {
  return (
    <Toast.Provider limit={4}>
      <ToastSurface>{children}</ToastSurface>
    </Toast.Provider>
  );
}
const noop: ToastContextValue = {
  show: () => {},
  success: () => {},
  error: () => {},
  info: () => {},
  dismissRoutineSuccess: () => {},
};
export function useToast(): ToastContextValue {
  return useContext(ToastContext) ?? noop;
}
