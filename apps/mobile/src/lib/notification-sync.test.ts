import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { SYNC_WINDOW, syncNotifications, type NotificationScheduler } from './notification-sync';
import { createRemindersRepository } from '../data/reminders/reminders-repository';
import { openReadyTestData } from '../data/testing/test-data';
import type { PushState } from './notifications';

function setup(initial: string[] = []) {
  let upcoming = initial.map((id, i) => ({
    occurrenceId: id,
    triggerAt: `2026-12-0${i + 1}T09:00:00.000Z`,
  }));
  const scheduled = new Set<string>();
  const handoffs = new Set<string>();
  const failing = new Set<string>();
  const cancelFailing = new Set<string>();
  const calls: string[] = [];
  const scheduler: NotificationScheduler = {
    scheduledIds: async () => [...scheduled],
    schedule: async (id) => {
      if (failing.has(id)) throw new Error('boom');
      scheduled.add(id);
    },
    cancel: async (id) => {
      calls.push(`cancel:${id}`);
      if (cancelFailing.has(id)) throw new Error('boom');
      scheduled.delete(id);
    },
  };
  const due = new Set<string>();
  const reminders = {
    dueOrDelivered: vi.fn(async (ids: string[]) => ids.filter((i) => due.has(i))),
    upcoming: vi.fn(async (_limit: number) => upcoming),
    recordHandoffs: vi.fn(async (ids: string[]) => ids.forEach((i) => handoffs.add(i))),
    clearHandoffs: vi.fn(async (ids: string[]) => {
      calls.push(`clear:${ids.join(',')}`);
      ids.forEach((i) => handoffs.delete(i));
    }),
  };
  const run = (pushState: PushState) => syncNotifications({ reminders, scheduler, pushState });
  return {
    due,
    scheduled,
    handoffs,
    failing,
    cancelFailing,
    calls,
    reminders,
    run,
    setUpcoming: (ids: string[]) =>
      (upcoming = ids.map((id) => ({ occurrenceId: id, triggerAt: '2026-12-01T09:00:00.000Z' }))),
  };
}

describe('syncNotifications', () => {
  it('schedules upcoming reminders and records handoffs', async () => {
    const t = setup(['a', 'b', 'c']);
    expect(await t.run('on')).toEqual({ scheduled: 3, canceled: 0, failed: 0 });
    expect([...t.scheduled].sort()).toEqual(['a', 'b', 'c']);
    expect([...t.handoffs].sort()).toEqual(['a', 'b', 'c']);
    expect(t.reminders.upcoming).toHaveBeenCalledWith(SYNC_WINDOW);
  });

  it('does nothing new on a second sync', async () => {
    const t = setup(['a', 'b', 'c']);
    await t.run('on');
    expect(await t.run('on')).toEqual({ scheduled: 0, canceled: 0, failed: 0 });
  });

  it.each(['off', 'blocked', 'needs-permission'] as const)(
    'cancels everything when %s',
    async (s) => {
      const t = setup(['a', 'b']);
      await t.run('on');
      const r = await t.run(s);
      expect(r).toEqual({ scheduled: 0, canceled: 2, failed: 0 });
      expect(t.scheduled.size).toBe(0);
      expect(t.handoffs.size).toBe(0);
    },
  );

  it('schedules the existing upcoming after off then on', async () => {
    const t = setup(['a', 'b']);
    await t.run('off');
    expect(t.scheduled.size).toBe(0);
    await t.run('on');
    expect([...t.scheduled].sort()).toEqual(['a', 'b']);
  });

  it('cancels an id no longer upcoming and clears its handoff', async () => {
    const t = setup(['a', 'b']);
    await t.run('on');
    t.setUpcoming(['a']);
    const r = await t.run('on');
    expect(r.canceled).toBe(1);
    expect([...t.scheduled]).toEqual(['a']);
    expect([...t.handoffs]).toEqual(['a']);
  });

  it('leaves a due or delivered notification for the OS to fire when push is on', async () => {
    const t = setup(['a', 'b']);
    await t.run('on');
    t.setUpcoming(['b']);
    t.due.add('a');
    const r = await t.run('on');
    expect(r.canceled).toBe(0);
    expect([...t.scheduled].sort()).toEqual(['a', 'b']);
    expect(t.calls.filter((c) => c.startsWith('clear'))).toEqual([]);
    expect(t.handoffs.has('a')).toBe(true);
    expect(t.reminders.recordHandoffs).toHaveBeenLastCalledWith(['b']);
  });

  it('still cancels an unwanted id that is not due or delivered', async () => {
    const t = setup(['a', 'b']);
    await t.run('on');
    t.setUpcoming(['b']);
    t.due.add('x');
    expect((await t.run('on')).canceled).toBe(1);
    expect([...t.scheduled]).toEqual(['b']);
  });

  it('cancels a due notification when push is off', async () => {
    const t = setup(['a']);
    await t.run('on');
    t.setUpcoming([]);
    t.due.add('a');
    expect((await t.run('off')).canceled).toBe(1);
    expect(t.scheduled.size).toBe(0);
    expect(t.handoffs.size).toBe(0);
  });

  it('survives one failed schedule and retries it next sync', async () => {
    const t = setup(['a', 'b', 'c']);
    t.failing.add('b');
    expect(await t.run('on')).toEqual({ scheduled: 2, canceled: 0, failed: 1 });
    expect([...t.handoffs].sort()).toEqual(['a', 'c']);
    t.failing.clear();
    expect((await t.run('on')).scheduled).toBe(1);
    expect([...t.scheduled].sort()).toEqual(['a', 'b', 'c']);
  });

  it('heals a missing handoff for an already scheduled id', async () => {
    const t = setup(['a']);
    t.scheduled.add('a');
    expect(await t.run('on')).toEqual({ scheduled: 0, canceled: 0, failed: 0 });
    expect([...t.handoffs]).toEqual(['a']);
  });

  it('clears the handoff even when cancel throws, and retries the cancel next sync', async () => {
    const t = setup(['a', 'b']);
    await t.run('on');
    t.setUpcoming(['a']);
    t.cancelFailing.add('b');
    const r = await t.run('on');
    expect(r).toEqual({ scheduled: 0, canceled: 0, failed: 1 });
    expect(t.handoffs.has('b')).toBe(false);
    t.cancelFailing.clear();
    expect((await t.run('on')).canceled).toBe(1);
    expect([...t.scheduled]).toEqual(['a']);
  });

  it('clears handoffs before cancelling', async () => {
    const t = setup(['a']);
    await t.run('on');
    t.setUpcoming([]);
    t.calls.length = 0;
    await t.run('on');
    expect(t.calls).toEqual(['clear:a', 'cancel:a']);
  });

  it('keeps native imports out of the plain logic file', () => {
    const src = readFileSync(new URL('./notification-sync.ts', import.meta.url), 'utf8');
    expect(src).not.toContain("from 'expo-");
    expect(src).not.toContain("from 'react-native'");
  });
});

describe('syncNotifications with the real repository', () => {
  it('keeps the OS notification once its reminder is due and available', async () => {
    const data = await openReadyTestData({ now: new Date('2026-12-03T00:00:00Z') });
    const pet = await data.pets.create({ name: 'Mochi', species: 'CAT', birthDate: '2019-03-14' });
    await data.vaccines.create({
      petId: pet.id,
      vaccineName: 'Rabies',
      administeredOn: '2026-11-20',
      nextDueOn: '2026-12-20',
    });
    const scheduled = new Map<string, Date>();
    const scheduler: NotificationScheduler = {
      scheduledIds: async () => [...scheduled.keys()],
      schedule: async (id, at) => void scheduled.set(id, at),
      cancel: async (id) => void scheduled.delete(id),
    };
    const sync = (r: typeof data.reminders) =>
      syncNotifications({ reminders: r, scheduler, pushState: 'on' });

    await data.reminders.reconcile();
    expect(await sync(data.reminders)).toMatchObject({ scheduled: 1, canceled: 0 });
    const [id, at] = [...scheduled.entries()][0]!;
    const handoffs = () => data.db.read((c) => c.all('SELECT * FROM notification_handoffs'));
    expect(await handoffs()).toHaveLength(1);

    const atTrigger = createRemindersRepository(
      data.db,
      { ...data.deps, now: () => new Date(at.getTime() + 1000) },
      data.ownerId,
    );
    await atTrigger.reconcile();
    const row = await data.db.read((c) =>
      c.get<{ state: string }>('SELECT state FROM reminder_occurrences WHERE id = ?', [id]),
    );
    expect(row!.state).toBe('AVAILABLE');
    expect(await sync(atTrigger)).toMatchObject({ scheduled: 0, canceled: 0 });
    expect([...scheduled.keys()]).toEqual([id]);
  });
});

describe('syncNotifications: supply reminders (RM-02-IN)', () => {
  it('hands a supply reminder to the OS once when push is on, and none when off', async () => {
    // 10:00 on 11 Dec in Manila; the supply is low from creation.
    const data = await openReadyTestData({ now: new Date('2026-12-11T02:00:00Z') });
    await data.inventory.create({
      name: 'Pills',
      category: 'MEDICATION',
      unit: 'TABLET',
      initialQuantity: 3,
      lowStockThreshold: 5,
    });
    await data.reminders.reconcile();
    const scheduled = new Map<string, Date>();
    const scheduler: NotificationScheduler = {
      scheduledIds: async () => [...scheduled.keys()],
      schedule: async (id, at) => void scheduled.set(id, at),
      cancel: async (id) => void scheduled.delete(id),
    };
    const sync = (pushState: PushState) =>
      syncNotifications({ reminders: data.reminders, scheduler, pushState });

    expect(await sync('on')).toMatchObject({ scheduled: 1, canceled: 0 });
    expect(await sync('on')).toMatchObject({ scheduled: 0, canceled: 0 });
    expect([...scheduled.values()]).toEqual([new Date('2026-12-12T01:00:00.000Z')]);
    expect(await sync('off')).toMatchObject({ scheduled: 0, canceled: 1 });
    expect(scheduled.size).toBe(0);
  });
});

describe('syncNotifications: rescheduleAll', () => {
  function fake(held: string[]) {
    const calls: string[] = [];
    const scheduler: NotificationScheduler = {
      scheduledIds: async () => held,
      schedule: async (id) => {
        calls.push(`schedule:${id}`);
      },
      cancel: async (id) => {
        calls.push(`cancel:${id}`);
      },
    };
    const reminders = {
      upcoming: vi.fn(async () =>
        ['a', 'b', 'c'].map((id) => ({ occurrenceId: id, triggerAt: '2026-12-05T09:00:00.000Z' })),
      ),
      recordHandoffs: vi.fn(async (_ids: readonly string[]) => {}),
      clearHandoffs: vi.fn(async (_ids: readonly string[]) => {}),
      dueOrDelivered: vi.fn(async () => []),
    };
    return { calls, scheduler, reminders };
  }

  it('cancels and schedules again every notification it keeps', async () => {
    const f = fake(['a', 'b', 'c']);
    await syncNotifications({ ...f, pushState: 'on', rescheduleAll: true });
    expect(f.calls).toEqual([
      'cancel:a',
      'schedule:a',
      'cancel:b',
      'schedule:b',
      'cancel:c',
      'schedule:c',
    ]);
    expect(f.reminders.recordHandoffs).toHaveBeenCalledWith(['a', 'b', 'c']);
  });

  it('leaves held notifications alone without it', async () => {
    const f = fake(['a', 'b', 'c']);
    await syncNotifications({ ...f, pushState: 'on' });
    expect(f.calls).toEqual([]);
  });

  it('only cancels when push is off', async () => {
    const f = fake(['a', 'b', 'c']);
    await syncNotifications({ ...f, pushState: 'off', rescheduleAll: true });
    expect(f.calls).toEqual(['cancel:a', 'cancel:b', 'cancel:c']);
  });

  it('clears the handoffs before re-scheduling, so a failed schedule leaves none', async () => {
    const f = fake(['a', 'b', 'c']);
    const order: string[] = [];
    f.reminders.clearHandoffs.mockImplementation(async (ids) => {
      order.push(`clear:${ids.join(',')}`);
    });
    f.scheduler.schedule = async (id) => {
      order.push(`schedule:${id}`);
      if (id === 'b') throw new Error('boom');
    };
    await syncNotifications({ ...f, pushState: 'on', rescheduleAll: true });
    expect(order[0]).toBe('clear:a,b,c');
    expect(f.reminders.recordHandoffs).toHaveBeenCalledWith(['a', 'c']);
  });
});
