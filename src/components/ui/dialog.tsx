'use client';
import { Dialog as Primitive } from '@base-ui/react/dialog';
import { Maximize2, Minimize2, X } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useToast } from '../providers/toast-provider';
import { Button } from './button';
import { requestConfirmation } from './confirmation';
import { cn } from './cn';
export interface DialogProps {
  visible: boolean;
  onHide: () => void;
  header?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
  style?: CSSProperties;
  contentClassName?: string;
  contentStyle?: CSSProperties;
  maximizable?: boolean;
  maximized?: boolean;
  onMaximize?: (event: { maximized: boolean }) => void;
  dismissableMask?: boolean;
  closeOnEscape?: boolean;
  closable?: boolean;
  draggable?: boolean;
  resizable?: boolean;
  modal?: boolean;
  blockScroll?: boolean;
  breakpoints?: Record<string, string>;
  position?: string;
  id?: string;
  /**
   * The form's current values (or react-hook-form's `isDirty`). When they differ
   * from what they were at the first tap or key press, closing with X, Escape or
   * a tap outside asks before throwing them away. A Cancel button just calls
   * `onHide`: it already says what it does.
   */
  draft?: unknown;
  'aria-label'?: string;
}
const DraftContext = createContext<((draft: unknown) => void) | null>(null);

/** `draft` for a form component rendered inside a Dialog that doesn't own its state. */
export function useDialogDraft(draft: unknown): void {
  const report = useContext(DraftContext);
  useEffect(() => { report?.(draft); });
}

export function Dialog({
  visible,
  onHide,
  header,
  children,
  footer,
  className,
  style,
  contentClassName,
  contentStyle,
  maximizable,
  maximized,
  onMaximize,
  dismissableMask = false,
  closeOnEscape = true,
  closable = true,
  id,
  draft,
  'aria-label': label,
}: DialogProps) {
  const [max, setMax] = useState(false);
  const { dismissRoutineSuccess } = useToast();
  // Clear a previous save's confirmation when opening a dialog. Saves within
  // an already open form, such as Save & add another, keep their confirmation.
  useEffect(() => {
    if (visible) dismissRoutineSuccess?.();
  }, [visible, dismissRoutineSuccess]);
  // Compared from the first interaction, not from opening: forms fill in
  // defaults right after they open.
  const untouched = useRef<string | null>(null);
  const current = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (draft !== undefined) current.current = JSON.stringify(draft);
    if (!visible) {
      untouched.current = null;
      current.current = undefined;
    }
  });
  const report = useCallback((inner: unknown) => { current.current = JSON.stringify(inner); }, []);
  const noteInteraction = () => {
    untouched.current ??= current.current ?? null;
  };
  const full = maximized ?? max;
  return (
    <Primitive.Root
      open={visible}
      onOpenChange={(open, details) => {
        if (!open) {
          if (details.reason === 'outside-press' && !dismissableMask) {
            details.cancel();
            return;
          }
          if (details.reason === 'escape-key' && !closeOnEscape) {
            details.cancel();
            return;
          }
          if (untouched.current !== null && untouched.current !== current.current) {
            details.cancel();
            void requestConfirmation({
              header: 'Discard your changes?',
              message: 'What you filled in is not saved.',
              acceptLabel: 'Discard',
              rejectLabel: 'Keep editing',
              severity: 'danger',
            }).then((discard) => {
              if (discard) onHide();
            });
            return;
          }
          onHide();
        }
      }}
    >
      <Primitive.Portal>
        <Primitive.Backdrop className="ui-backdrop" />
        <Primitive.Popup
          id={id}
          aria-label={header ? undefined : (label ?? 'Dialog')}
          aria-describedby={undefined}
          onPointerDownCapture={noteInteraction}
          onKeyDownCapture={noteInteraction}
          // Autofill and dictation change a field without either.
          onChangeCapture={noteInteraction}
          className={cn('ui-dialog', full && 'ui-dialog-maximized', className)}
          style={full ? undefined : style}
        >
          <header className="ui-dialog-header">
            <Primitive.Title className="min-w-0 flex-1 text-lg font-semibold">
              {header ?? label ?? 'Dialog'}
            </Primitive.Title>
            <div className="flex shrink-0 gap-1">
              {maximizable && (
                <Button
                  variant="ghost"
                  aria-label={full ? 'Restore dialog size' : 'Maximize dialog'}
                  icon={full ? <Minimize2 /> : <Maximize2 />}
                  onClick={() => {
                    setMax(!full);
                    onMaximize?.({ maximized: !full });
                  }}
                />
              )}
              {closable && (
                <Primitive.Close
                  render={
                    <Button
                      variant="ghost"
                      aria-label="Close dialog"
                      icon={<X />}
                      className="min-h-12 min-w-12 [&>span>svg]:size-5"
                    >
                      <span className="lg:hidden">Close</span>
                    </Button>
                  }
                />
              )}
            </div>
          </header>
          <div
            className={cn('ui-dialog-content', contentClassName)}
            style={contentStyle}
          >
            <DraftContext.Provider value={report}>{children}</DraftContext.Provider>
          </div>
          {footer && <footer className="ui-dialog-footer">{footer}</footer>}
        </Primitive.Popup>
      </Primitive.Portal>
    </Primitive.Root>
  );
}
export { Primitive as DialogPrimitive };
