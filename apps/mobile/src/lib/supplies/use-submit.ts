import { useRef, useState } from 'react';
import { SubmitGate } from './submit-gate';

/**
 * One write per opening (see `SubmitGate`). `busy` disables the submit button from the tap until
 * the sheet or form goes away; it re-enables only after a refused write or `release()`. Pass the
 * sheet's `visible` so each opening starts fresh.
 */
export function useSubmit(open = true) {
  const gate = useRef<SubmitGate | null>(null);
  const [generation, setGeneration] = useState(0);
  const [busy, setBusy] = useState(false);
  const [shownFor, setShownFor] = useState(open);
  if (open !== shownFor) {
    setShownFor(open);
    if (open) {
      setGeneration((g) => g + 1);
      setBusy(false);
    }
  }

  const submit = async <T>(write: () => Promise<T>): Promise<{ value: T } | null> => {
    gate.current ??= new SubmitGate();
    setBusy(true);
    try {
      return await gate.current.run(generation, write);
    } catch (error) {
      setBusy(false);
      throw error;
    }
  };

  const release = () => {
    gate.current?.release();
    setBusy(false);
  };

  return { busy, submit, release };
}
