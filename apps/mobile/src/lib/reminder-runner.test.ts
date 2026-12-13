import { describe, expect, it, vi } from 'vitest';
import type { TableName } from '../data';
import type { ExactAlarmOs } from './exact-alarms';
import { createReminderRunner, WATCHED_TABLES, type RunnerDeps } from './reminder-runner';

const NOW = new Date('2026-12-04T10:00:00.000Z');

function setup(
  over: {
    zone?: string;
    upcoming?: string | null;
    /** OS notification permission granted, so push is 'on'. */
    pushOn?: boolean;
    /** Ids the phone already holds. */
    scheduled?: string[];
    exact?: () => Promise<ExactAlarmOs>;
  } = {},
) {
  const calls: string[] = [];
  let listener: ((t: ReadonlySet<TableName>) => void) | null = null;
  let appListener: ((s: 'active' | 'background') => void) | null = null;
  let appCurrent: 'active' | 'background' = 'active';
  const unsubData = vi.fn();
  const unsubApp = vi.fn();
  let gate: Promise<void> | null = null;
  const timers: { cb: () => void; ms: number; cleared: boolean }[] = [];
  const reconcile = vi.fn(async () => {
    calls.push('reconcile');
    if (gate) await gate;
    return {} as never;
  });
  const deps: RunnerDeps = {
    data: {
      reminders: {
        reconcile,
        upcoming: vi.fn(async () =>
          over.upcoming === null
            ? []
            : [{ occurrenceId: 'o1', triggerAt: over.upcoming ?? '2026-12-04T10:30:00.000Z' }],
        ),
        recordHandoffs: vi.fn(async () => {}),
        clearHandoffs: vi.fn(async () => {}),
        dueOrDelivered: vi.fn(async () => []),
      },
      reminderPreferences: { get: vi.fn(async () => ({ pushEnabled: true })) },
      owner: { get: vi.fn(async () => ({ timeZone: over.zone ?? 'UTC' })) },
      subscribe: (l: (t: ReadonlySet<TableName>) => void) => {
        listener = l;
        return unsubData;
      },
    } as never,
    permissions: {
      read: vi.fn(async () =>
        over.pushOn
          ? { status: 'granted', canAskAgain: true }
          : { granted: true, canAskAgain: true },
      ),
    } as never,
    exactAlarms: {
      read: vi.fn(over.exact ?? (async () => ({ granted: false, canAskAgain: true }))),
    },
    scheduler: {
      scheduledIds: vi.fn(async () => {
        calls.push('sync');
        return over.scheduled ?? [];
      }),
      schedule: vi.fn(async (id: string) => {
        calls.push(`schedule:${id}`);
      }),
      cancel: vi.fn(async (id: string) => {
        calls.push(`cancel:${id}`);
      }),
    },
    appState: {
      current: () => appCurrent,
      subscribe: (cb) => {
        appListener = cb;
        return unsubApp;
      },
    },
    timers: {
      set: (cb, ms) => {
        timers.push({ cb, ms, cleared: false });
        return timers.length - 1;
      },
      clear: (h) => {
        timers[h as number]!.cleared = true;
      },
    },
    now: () => NOW,
    log: vi.fn(),
  };
  return {
    deps,
    calls,
    timers,
    reconcile,
    unsubData,
    unsubApp,
    emit: (...t: TableName[]) => listener!(new Set(t)),
    app: (s: 'active' | 'background') => {
      appCurrent = s;
      appListener!(s);
    },
    hold: () => {
      let release!: () => void;
      gate = new Promise<void>((r) => (release = r));
      return () => {
        gate = null;
        release();
      };
    },
  };
}

const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};
const runs = (c: string[]) => c.filter((x) => x === 'reconcile').length;

describe('reminder runner', () => {
  it('watches the tables that change reminder sources', () => {
    expect(WATCHED_TABLES).toContain('vaccine_due_items');
    expect(WATCHED_TABLES).not.toContain('reminder_occurrences');
  });

  it('watches appointments, the source of visit reminders', () => {
    expect(WATCHED_TABLES).toContain('appointments');
  });

  it('watches prescriptions and their times, but not the doses reconcile writes', async () => {
    expect(WATCHED_TABLES).toEqual(expect.arrayContaining(['prescriptions', 'prescription_times']));
    expect(WATCHED_TABLES).not.toContain('dose_occurrences');
    const s = setup();
    createReminderRunner(s.deps).start();
    await flush();
    s.emit('dose_occurrences');
    await flush();
    expect(runs(s.calls)).toBe(1);
    s.emit('prescription_times');
    await flush();
    expect(runs(s.calls)).toBe(2);
  });

  it('watches inventory items, but not the alerts the pass writes', async () => {
    expect(WATCHED_TABLES).toContain('inventory_items');
    expect(WATCHED_TABLES).not.toContain('inventory_alerts');
    const s = setup();
    createReminderRunner(s.deps).start();
    await flush();
    s.emit('inventory_alerts');
    await flush();
    expect(runs(s.calls)).toBe(1);
    s.emit('inventory_items');
    await flush();
    expect(runs(s.calls)).toBe(2);
  });

  it('watches custom reminders', () => {
    expect(WATCHED_TABLES).toContain('custom_reminders');
  });

  it('watches dose logs: logging a dose changes its reminder', async () => {
    expect(WATCHED_TABLES).toContain('dose_logs');
    const s = setup();
    createReminderRunner(s.deps).start();
    await flush();
    s.emit('dose_logs');
    await flush();
    expect(runs(s.calls)).toBe(2);
  });

  it('start() runs once, reconcile before sync', async () => {
    const s = setup();
    createReminderRunner(s.deps).start();
    await flush();
    expect(s.calls).toEqual(['reconcile', 'sync']);
  });

  it('runs once when the app becomes active', async () => {
    const s = setup();
    createReminderRunner(s.deps).start();
    await flush();
    s.app('active');
    await flush();
    expect(runs(s.calls)).toBe(2);
  });

  it('runs for a watched table and ignores others', async () => {
    const s = setup();
    createReminderRunner(s.deps).start();
    await flush();
    s.emit('medical_events');
    await flush();
    expect(runs(s.calls)).toBe(1);
    s.emit('vaccine_due_items');
    await flush();
    expect(runs(s.calls)).toBe(2);
  });

  it('runs after an inbox write', async () => {
    const s = setup();
    createReminderRunner(s.deps).start();
    await flush();
    s.emit('reminder_occurrences', 'change_log');
    await flush();
    expect(runs(s.calls)).toBe(2);
  });

  it('runs for a write declaring pets with reminder schedules (PF-04 resume)', async () => {
    const s = setup();
    createReminderRunner(s.deps).start();
    await flush();
    s.emit('pets', 'reminder_schedules', 'reminder_occurrences', 'change_log');
    await flush();
    expect(runs(s.calls)).toBe(2);
  });

  it('does not run again for its own reconcile write', async () => {
    const s = setup();
    createReminderRunner(s.deps).start();
    await flush();
    s.emit(
      'reminder_schedules',
      'reminder_occurrences',
      'notification_handoffs',
      'dose_occurrences',
    );
    await flush();
    expect(runs(s.calls)).toBe(1);
  });

  it('three triggers during a run make exactly two runs', async () => {
    const s = setup();
    const release = s.hold();
    createReminderRunner(s.deps).start();
    await flush();
    s.emit('pets');
    s.emit('owners');
    s.app('active');
    release();
    await flush();
    expect(runs(s.calls)).toBe(2);
  });

  it('arms the timer for the earliest of next trigger and local midnight', async () => {
    const s = setup({ upcoming: '2026-12-04T10:30:00.000Z' });
    createReminderRunner(s.deps).start();
    await flush();
    expect(s.timers.at(-1)!.ms).toBe(30 * 60 * 1000);

    const m = setup({ upcoming: '2026-12-06T10:00:00.000Z' });
    createReminderRunner(m.deps).start();
    await flush();
    expect(m.timers.at(-1)!.ms).toBe(14 * 3600 * 1000);
  });

  it('waits at least one second', async () => {
    const s = setup({ upcoming: '2026-12-04T10:00:00.100Z' });
    createReminderRunner(s.deps).start();
    await flush();
    expect(s.timers.at(-1)!.ms).toBe(1000);
  });

  it('still arms for the next trigger when the owner zone cannot be read', async () => {
    const s = setup();
    (s.deps.data.owner.get as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('x'));
    createReminderRunner(s.deps).start();
    await flush();
    expect(s.timers.at(-1)!.ms).toBe(30 * 60 * 1000);
  });

  it('firing the timer runs again', async () => {
    const s = setup();
    createReminderRunner(s.deps).start();
    await flush();
    s.timers.at(-1)!.cb();
    await flush();
    expect(runs(s.calls)).toBe(2);
  });

  it('background clears the timer', async () => {
    const s = setup();
    createReminderRunner(s.deps).start();
    await flush();
    s.app('background');
    expect(s.timers.at(-1)!.cleared).toBe(true);
  });

  it('logs reconcile failure by step and name only, and the next trigger runs', async () => {
    const s = setup();
    s.reconcile.mockRejectedValueOnce(new TypeError('secret vaccine text'));
    createReminderRunner(s.deps).start();
    await flush();
    expect(s.deps.log).toHaveBeenCalledTimes(1);
    const [step, err] = (s.deps.log as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(step).toBe('reconcile');
    expect(err).toBeInstanceOf(TypeError);
    s.emit('pets');
    await flush();
    expect(s.calls).toContain('sync');
    expect(s.reconcile).toHaveBeenCalledTimes(2);
  });

  it('logs a sync failure as step sync', async () => {
    const s = setup();
    (s.deps.scheduler.scheduledIds as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('x'));
    createReminderRunner(s.deps).start();
    await flush();
    expect((s.deps.log as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBe('sync');
  });

  it('cleanup unsubscribes everything and stops runs', async () => {
    const s = setup();
    const stop = createReminderRunner(s.deps).start();
    await flush();
    stop();
    expect(s.unsubData).toHaveBeenCalled();
    expect(s.unsubApp).toHaveBeenCalled();
    expect(s.timers.at(-1)!.cleared).toBe(true);
  });
});

describe('reminder runner: exact alarms', () => {
  const resched = (c: string[]) => c.filter((x) => x === 'cancel:o1' || x === 'schedule:o1');

  it('re-schedules everything on the first run when exact alarms are allowed, then not again', async () => {
    const s = setup({
      pushOn: true,
      scheduled: ['o1'],
      exact: async () => ({ granted: true, canAskAgain: true }),
    });
    const runner = createReminderRunner(s.deps);
    runner.start();
    await flush();
    expect(resched(s.calls)).toEqual(['cancel:o1', 'schedule:o1']);
    await runner.run();
    expect(resched(s.calls)).toEqual(['cancel:o1', 'schedule:o1']);
  });

  it('re-schedules on the first run even without exact alarms (a revoke restarts the app)', async () => {
    const s = setup({ pushOn: true, scheduled: ['o1'] });
    const runner = createReminderRunner(s.deps);
    runner.start();
    await flush();
    expect(resched(s.calls)).toEqual(['cancel:o1', 'schedule:o1']);
    await runner.run();
    expect(resched(s.calls)).toEqual(['cancel:o1', 'schedule:o1']);
  });

  it('re-schedules when the permission changes to allowed', async () => {
    let granted = false;
    const s = setup({
      pushOn: true,
      scheduled: ['o1'],
      exact: async () => ({ granted, canAskAgain: true }),
    });
    const runner = createReminderRunner(s.deps);
    runner.start();
    await flush();
    expect(resched(s.calls)).toHaveLength(2);
    await runner.run();
    expect(resched(s.calls)).toHaveLength(2);
    granted = true;
    await runner.run();
    expect(resched(s.calls)).toHaveLength(4);
  });

  it('treats an unreadable permission as not allowed and still syncs', async () => {
    const s = setup({
      pushOn: true,
      scheduled: ['o1'],
      exact: async () => {
        throw new Error('native');
      },
    });
    const runner = createReminderRunner(s.deps);
    runner.start();
    await flush();
    await runner.run();
    expect(resched(s.calls)).toEqual(['cancel:o1', 'schedule:o1']);
    expect(s.calls.filter((c) => c === 'sync')).toHaveLength(2);
    expect(s.deps.log).not.toHaveBeenCalled();
  });
});
