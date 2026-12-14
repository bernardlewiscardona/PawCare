/**
 * Lets one write through per opening of a sheet or form. Writes on the phone have no request IDs,
 * so a second tap must never reach the data layer: the gate is shut while a write runs and stays
 * shut after it succeeds (the sheet is still on screen while it closes). A refused write opens it
 * again so the owner can correct and retry; a new `generation` (the next opening) starts open.
 */
export class SubmitGate {
  private lockedFor: number | null = null;

  /** Runs `write` unless this generation's gate is shut; `null` when the tap was ignored. */
  async run<T>(generation: number, write: () => Promise<T>): Promise<{ value: T } | null> {
    if (this.lockedFor === generation) return null;
    this.lockedFor = generation;
    try {
      return { value: await write() };
    } catch (error) {
      this.lockedFor = null;
      throw error;
    }
  }

  /** Opens the gate again after a save that stayed on screen (field errors on a form). */
  release(): void {
    this.lockedFor = null;
  }
}
