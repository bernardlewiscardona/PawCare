import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { SYNC_WINDOW, syncNotifications, type NotificationScheduler } from './notification-sync';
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
  const reminders = {
    upcoming: vi.fn(async (_limit: number) => upcoming),
    recordHandoffs: vi.fn(async (ids: string[]) => ids.forEach((i) => handoffs.add(i))),
    clearHandoffs: vi.fn(async (ids: string[]) => {
      calls.push(`clear:${ids.join(',')}`);
      ids.forEach((i) => handoffs.delete(i));
    }),
  };
  const run = (pushState: PushState) => syncNotifications({ reminders, scheduler, pushState });
  return {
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
