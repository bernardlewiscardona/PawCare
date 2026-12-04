import type { SqlConnection } from '../sql';
import type { ReminderPreferences } from '../types';

export type ReminderKind = 'VACCINE' | 'PRESCRIPTION';

export interface SourceContext {
  ownerId: string;
  /** The owner's IANA time zone. */
  zone: string;
  prefs: ReminderPreferences;
  now: Date;
}

/** One reminder a source wants to exist, before it is compared with what is stored. */
export interface DesiredOccurrence {
  careRecordId: string;
  kind: ReminderKind;
  occurrenceKey: string;
  /** ISO UTC. */
  plannedTrigger: string;
  /** Used when `plannedTrigger` is not after now; null means skip (overdue). */
  lateTrigger: string | null;
  /** The dose this reminder is about (prescriptions only); stored as `dose_occurrence_id`. */
  doseOccurrenceId?: string;
  /**
   * ISO UTC after which a passed trigger is never shown, handed to the OS or not (a dose's next
   * dose; RM-02: "never send a dose reminder after the next dose is due"). None: no limit.
   */
  expiresAt?: string | null;
}

export interface SourceAdapter {
  kind: ReminderKind;
  desired(c: SqlConnection, ctx: SourceContext): Promise<DesiredOccurrence[]>;
}
