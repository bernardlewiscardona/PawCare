import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { exactAlarmState, type ExactAlarmOs } from './exact-alarms';
import type { PushState } from './notifications';

const GRANTED: ExactAlarmOs = { granted: true, canAskAgain: true };
const ASKABLE: ExactAlarmOs = { granted: false, canAskAgain: true };
const CLOSED: ExactAlarmOs = { granted: false, canAskAgain: false };

describe('exactAlarmState', () => {
  it('is not needed unless push is on', () => {
    for (const push of ['off', 'needs-permission', 'blocked'] as PushState[]) {
      for (const os of [GRANTED, ASKABLE, CLOSED]) {
        expect(exactAlarmState(push, os, true)).toBe('not-needed');
      }
    }
  });

  it('is not needed without a daily schedule', () => {
    expect(exactAlarmState('on', ASKABLE, false)).toBe('not-needed');
  });

  it('reports allowed, can-allow and unavailable', () => {
    expect(exactAlarmState('on', GRANTED, true)).toBe('allowed');
    expect(exactAlarmState('on', ASKABLE, true)).toBe('can-allow');
    expect(exactAlarmState('on', CLOSED, true)).toBe('unavailable');
  });
});

describe('module boundaries and config', () => {
  it('loads no native Expo module', () => {
    const source = readFileSync(new URL('./exact-alarms.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/from 'expo-/);
  });

  it('declares SCHEDULE_EXACT_ALARM and never USE_EXACT_ALARM', () => {
    const config = JSON.parse(readFileSync(new URL('../../app.json', import.meta.url), 'utf8')) as {
      expo: { android: { permissions?: string[] } };
    };
    expect(config.expo.android.permissions).toContain('android.permission.SCHEDULE_EXACT_ALARM');
    expect(config.expo.android.permissions).not.toContain('android.permission.USE_EXACT_ALARM');
  });
});
