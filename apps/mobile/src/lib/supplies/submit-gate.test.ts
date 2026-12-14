import { describe, expect, it } from 'vitest';
import { SubmitGate } from './submit-gate';

const deferred = () => {
  let resolve!: (v: string) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe('SubmitGate', () => {
  it('runs one write while a tap is pending', async () => {
    const gate = new SubmitGate();
    const write = deferred();
    let calls = 0;
    const first = gate.run(0, () => {
      calls++;
      return write.promise;
    });
    expect(await gate.run(0, async () => 'again')).toBeNull();
    write.resolve('saved');
    expect(await first).toEqual({ value: 'saved' });
    expect(calls).toBe(1);
  });

  it('stays shut after a success while the sheet is still closing', async () => {
    const gate = new SubmitGate();
    await gate.run(0, async () => 'saved');
    let again = false;
    expect(
      await gate.run(0, async () => {
        again = true;
        return 'twice';
      }),
    ).toBeNull();
    expect(again).toBe(false);
  });

  it('opens again after a refused write, so the owner can correct and retry', async () => {
    const gate = new SubmitGate();
    await expect(
      gate.run(0, async () => {
        throw new Error('Not enough stock.');
      }),
    ).rejects.toThrow('Not enough stock.');
    expect(await gate.run(0, async () => 'retried')).toEqual({ value: 'retried' });
  });

  it('opens for the next time the sheet opens', async () => {
    const gate = new SubmitGate();
    await gate.run(0, async () => 'first visit');
    expect(await gate.run(1, async () => 'second visit')).toEqual({ value: 'second visit' });
  });

  it('can be released when a save stays on the form', async () => {
    const gate = new SubmitGate();
    await gate.run(0, async () => 'stay');
    gate.release();
    expect(await gate.run(0, async () => 'retry')).toEqual({ value: 'retry' });
  });
});
