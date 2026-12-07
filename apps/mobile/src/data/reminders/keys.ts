// RM-04: snooze follow-ups are new occurrences whose key is `{rootKey}~snooze:{n}`.
export const SNOOZE_MARK = '~snooze:';

/** The key of the original occurrence: everything from the first snooze mark is dropped. */
export function rootKey(key: string): string {
  const at = key.indexOf(SNOOZE_MARK);
  return at === -1 ? key : key.slice(0, at);
}

/** The key of the follow-up to `parentKey`: `~snooze:1` after a root, then parent's n + 1. */
export function followUpKey(parentKey: string): string {
  const at = parentKey.indexOf(SNOOZE_MARK);
  if (at === -1) return `${parentKey}${SNOOZE_MARK}1`;
  const n = Number.parseInt(parentKey.slice(at + SNOOZE_MARK.length), 10);
  return `${parentKey.slice(0, at)}${SNOOZE_MARK}${(Number.isFinite(n) ? n : 0) + 1}`;
}
