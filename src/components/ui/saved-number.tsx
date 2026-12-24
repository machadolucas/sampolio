'use client';

import { useState } from 'react';
import { InputNumber, type InputNumberProps } from './input-number';

interface SavedNumberProps extends Omit<InputNumberProps, 'value' | 'onValueChange' | 'onValueCommitted' | 'onChange'> {
  /** The stored value. */
  value: number | null;
  /** Called once per finished edit (leaving the field or Enter), only when the value changed. */
  onSave: (value: number | null) => void;
}

/**
 * A number field for settings that save by themselves. Typing stays local:
 * saving per keystroke would store "1" on the way to "15".
 */
export function SavedNumber({ value, onSave, onKeyDown, ...props }: SavedNumberProps) {
  const [draft, setDraft] = useState(value);
  const [stored, setStored] = useState(value);
  // Adopt a value stored elsewhere (React's "adjust state on prop change" pattern).
  if (value !== stored) {
    setStored(value);
    setDraft(value);
  }
  return (
    <InputNumber
      {...props}
      value={draft}
      onValueChange={(e) => setDraft(e.value)}
      onValueCommitted={(e) => {
        if (e.value !== value) onSave(e.value);
      }}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (e.key === 'Enter') e.currentTarget.blur();
      }}
    />
  );
}
