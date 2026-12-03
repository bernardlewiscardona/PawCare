import { readFileSync } from 'node:fs';
import { checkTimeZone } from '@pawcare/core';
import { describe, expect, it } from 'vitest';
import {
  type NotificationPermissions,
  type OsPermission,
  phoneTimeZone,
  pushState,
  requestPushPermission,
} from './notifications';

function fakePermissions(current: OsPermission, answer: OsPermission = current) {
  const calls = { read: 0, request: 0, openSettings: 0 };
  const permissions: NotificationPermissions = {
    read: async () => {
      calls.read++;
      return current;
    },
    request: async () => {
      calls.request++;
      return answer;
    },
    openSettings: async () => {
      calls.openSettings++;
    },
  };
  return { permissions, calls };
}

const UNDECIDED: OsPermission = { status: 'undetermined', canAskAgain: true };
const GRANTED: OsPermission = { status: 'granted', canAskAgain: true };
const DENIED: OsPermission = { status: 'denied', canAskAgain: true };
const DENIED_FOR_GOOD: OsPermission = { status: 'denied', canAskAgain: false };

describe('requestPushPermission', () => {
  it('shows the OS prompt once when undecided and reports a grant', async () => {
    const { permissions, calls } = fakePermissions(UNDECIDED, GRANTED);
    expect(await requestPushPermission(permissions)).toEqual({ granted: true });
    expect(calls.request).toBe(1);
  });

  it('reports a denial with the settings link', async () => {
    const { permissions, calls } = fakePermissions(UNDECIDED, DENIED);
    expect(await requestPushPermission(permissions)).toEqual({
      granted: false,
      canOpenSettings: true,
    });
    expect(calls.request).toBe(1);
  });

  it('asks again when the phone still allows it', async () => {
    const { permissions, calls } = fakePermissions(DENIED, GRANTED);
    expect(await requestPushPermission(permissions)).toEqual({ granted: true });
    expect(calls.request).toBe(1);
  });

  it('never prompts when the phone no longer allows asking', async () => {
    const { permissions, calls } = fakePermissions(DENIED_FOR_GOOD, GRANTED);
    expect(await requestPushPermission(permissions)).toEqual({
      granted: false,
      canOpenSettings: true,
    });
    expect(calls.request).toBe(0);
    expect(calls.openSettings).toBe(0);
  });

  it('does not prompt when already granted', async () => {
    const { permissions, calls } = fakePermissions(GRANTED);
    expect(await requestPushPermission(permissions)).toEqual({ granted: true });
    expect(calls.request).toBe(0);
  });
});

describe('pushState', () => {
  it('is off whenever the owner turned push off', () => {
    for (const os of [UNDECIDED, GRANTED, DENIED, DENIED_FOR_GOOD]) {
      expect(pushState({ pushEnabled: false }, os)).toBe('off');
    }
  });

  it('is on when the owner chose it and the phone allows it', () => {
    expect(pushState({ pushEnabled: true }, GRANTED)).toBe('on');
  });

  it('needs permission when the owner chose it and the phone can still ask', () => {
    for (const os of [UNDECIDED, DENIED]) {
      expect(pushState({ pushEnabled: true }, os)).toBe('needs-permission');
    }
  });

  it('is blocked when only the phone settings can allow it', () => {
    expect(pushState({ pushEnabled: true }, DENIED_FOR_GOOD)).toBe('blocked');
  });
});

describe('phoneTimeZone', () => {
  it('returns a zone the data layer accepts', () => {
    expect(checkTimeZone(phoneTimeZone())).toBe(phoneTimeZone());
  });
});

describe('module boundaries', () => {
  it('loads no native Expo module, so plain tests can import it', () => {
    const source = readFileSync(new URL('./notifications.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/from 'expo-/);
  });
});
