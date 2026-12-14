import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { useLiveQuery } from '@/data';
import { nextOwnerDayChange } from './owner-day';

/** Past midnight by this much, so the owner's local date has surely turned. */
const AFTER_MIDNIGHT_MS = 1000;

/**
 * A number that changes at the owner's local midnight and whenever the app comes back to the
 * front. Put it in `useLiveQuery`'s deps so date-derived status (expiry) is read again.
 */
export function useOwnerDay(): number {
  const owner = useLiveQuery(['owners'], (data) => data.owner.get(), []);
  const zone = owner.data?.timeZone;
  const [day, setDay] = useState(0);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') setDay((d) => d + 1);
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (zone === undefined) return;
    const wait = nextOwnerDayChange(zone, new Date());
    if (wait === null) return;
    const timer = setTimeout(() => setDay((d) => d + 1), wait + AFTER_MIDNIGHT_MS);
    return () => clearTimeout(timer);
  }, [zone, day]);

  return day;
}
