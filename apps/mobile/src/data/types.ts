import type {
  AttachmentMimeType,
  CareDueGroup,
  DoseLogStatus,
  FileRejectReason,
  PrescriptionLifecycle,
  ScheduleMode,
  StopTimeInput,
} from '@pawcare/core';

export interface OwnerProfile {
  id: string;
  displayName: string | null;
  phone: string | null;
  timeZone: string;
  weightUnit: 'KG' | 'LB';
  profileSetupRequired: boolean;
  version: number;
}

export interface UpdateOwnerInput {
  version: number;
  displayName?: string;
  timeZone?: string;
  phone?: string | null;
  weightUnit?: 'KG' | 'LB';
}

export interface Pet {
  id: string;
  name: string;
  species: 'DOG' | 'CAT' | 'BIRD' | 'RABBIT' | 'OTHER';
  speciesOther: string | null;
  breed: string | null;
  sex: 'MALE' | 'FEMALE' | 'UNKNOWN';
  birthDate: string | null;
  birthDateEstimated: boolean;
  currentWeightKg: number | null;
  weightMeasuredOn: string | null;
  microchip: string | null;
  version: number;
  createdAt: string;
  /** Set once the pet is archived (PF-04); archived pets are read-only and leave the selector. */
  archivedAt: string | null;
  /**
   * PF-04: a reminder of the pet is off because of an archive and its source can still remind.
   * Offer "Turn reminders back on" (`pets.resumeReminders`) when the pet is active.
   */
  remindersOff: boolean;
}

/** PF-04: archive or restore; `version` is the one you last read. */
export interface ArchivePetInput {
  id: string;
  version: number;
}
export type RestorePetInput = ArchivePetInput;

/** PF-04: a Planned visit that blocks an archive, in the visit's own zone. */
export interface ArchiveBlockingVisit {
  id: string;
  title: string;
  localStartDate: string;
  localStartTime: string;
  timeZone: string;
  /** It starts now or earlier: the owner records the outcome (AP-05) or cancels it. */
  needsUpdate: boolean;
}

/** `archived: true` lists only archived pets (PF-04); otherwise only active ones. */
export interface PetListQuery {
  archived?: boolean;
  limit?: number;
  cursor?: string;
}

export interface CreatePetInput {
  name: string;
  species: Pet['species'];
  speciesOther?: string;
  breed?: string;
  sex?: Pet['sex'];
  birthDate?: string;
  birthDateEstimated?: boolean;
  weight?: { value: number; unit: 'KG' | 'LB' };
  weightMeasuredOn?: string;
  microchip?: string;
}

/** `null` clears an optional field; `name`, `species`, `sex` and `birthDateEstimated` can't be null. */
export interface UpdatePetInput {
  id: string;
  version: number;
  name?: string;
  species?: Pet['species'];
  speciesOther?: string | null;
  breed?: string | null;
  sex?: Pet['sex'];
  birthDate?: string | null;
  birthDateEstimated?: boolean;
  weight?: { value: number; unit: 'KG' | 'LB' } | null;
  weightMeasuredOn?: string | null;
  microchip?: string | null;
}

export interface PetPage {
  data: Pet[];
  nextCursor: string | null;
}

export type MedicalEventType = 'VISIT' | 'DIAGNOSIS' | 'PROCEDURE' | 'ALLERGY' | 'GENERAL_NOTE';

/** An owner-entered medical event (MR-01): a care record of kind MEDICAL plus its details. */
export interface MedicalEvent {
  id: string;
  petId: string;
  eventType: MedicalEventType;
  title: string;
  /** Date only, `YYYY-MM-DD`; no time is invented. */
  occurrenceDate: string;
  notes: string | null;
  providerName: string | null;
  /**
   * AP-05: the Completed visit these are notes from, or `null`. Show it as notes from that visit,
   * never as a second appointment. Fixed once set.
   */
  appointmentId: string | null;
  status: 'ACTIVE' | 'VOIDED';
  /** Always shown as "Owner-entered", never as verified. */
  provenance: 'OWNER_ENTERED';
  voidReason: string | null;
  voidedAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateMedicalEventInput {
  petId: string;
  eventType: MedicalEventType;
  title: string;
  occurrenceDate: string;
  notes?: string;
  providerName?: string;
  /** Set after the owner confirms a date before the pet's birth date. */
  confirmBeforeBirth?: boolean;
  /** AP-05: links the event to a Completed visit of the same pet (any event type). */
  appointmentId?: string;
}

/** MR-04: a field not sent keeps its value; `null` clears `notes` or `providerName`. */
export interface UpdateMedicalEventInput {
  id: string;
  /** The version you last read; a stale one is `CONFLICT`. */
  version: number;
  eventType?: MedicalEventType;
  title?: string;
  occurrenceDate?: string;
  notes?: string | null;
  providerName?: string | null;
  /** Set after the owner confirms a new date before the pet's birth date. */
  confirmBeforeBirth?: boolean;
}

/** MR-04: voids an ACTIVE event; the reason (1–500 characters) is kept with it. */
export interface VoidMedicalEventInput {
  id: string;
  version: number;
  reason: string;
}

export interface MedicalEventPage {
  data: MedicalEvent[];
  nextCursor: string | null;
}

/** An owner-entered vaccination (VC-01): a care record of kind VACCINE plus its details. */
export interface Vaccination {
  id: string;
  petId: string;
  vaccineName: string;
  /** Date only, `YYYY-MM-DD`. */
  administeredOn: string;
  providerName: string | null;
  batchLabel: string | null;
  /**
   * The documented next due date, or `null` when none was entered ("No next date recorded"; never
   * inferred). `overdue` is worked out when read: the due date is before the owner's today.
   */
  nextDue: {
    id: string;
    dueOn: string;
    /** Always `false` once fulfilled. */
    overdue: boolean;
    /** The vaccination that closed this due date (VC-04), or `null` while it is open. */
    fulfilledByVaccinationId: string | null;
  } | null;
  /** The earlier due date this vaccination closed (VC-04), or `null`. */
  fulfills: { dueItemId: string; vaccinationId: string; dueOn: string } | null;
  status: 'ACTIVE' | 'VOIDED';
  provenance: 'OWNER_ENTERED';
  voidReason: string | null;
  voidedAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** An open (not yet closed) due date of an active vaccination, for the due-item picker (VC-04). */
export interface OpenDueItem {
  id: string;
  vaccinationId: string;
  vaccineName: string;
  /** Date only, `YYYY-MM-DD`: when the source vaccine was given. */
  administeredOn: string;
  /** Date only, `YYYY-MM-DD`. */
  dueOn: string;
  /** The due date is before the owner's today. */
  overdue: boolean;
}

export interface CreateVaccinationInput {
  petId: string;
  vaccineName: string;
  administeredOn: string;
  providerName?: string;
  batchLabel?: string;
  nextDueOn?: string;
  /** Closes this open due item (VC-04), in the same write as the new record. */
  fulfillsDueItemId?: string;
  /** Set after the owner confirms a vaccine with the same name on the same date. */
  confirmSimilar?: boolean;
  /** Set after the owner confirms a date before the pet's birth date. */
  confirmBeforeBirth?: boolean;
}

/**
 * VC-01-EDIT: corrects an ACTIVE vaccination. A field not sent keeps its value; `null` clears
 * `providerName`, `batchLabel` or `nextDueOn`, and reopens the due date `fulfillsDueItemId` closed.
 */
export interface UpdateVaccinationInput {
  id: string;
  /** The version you last read; a stale one is `CONFLICT`. */
  version: number;
  vaccineName?: string;
  administeredOn?: string;
  providerName?: string | null;
  batchLabel?: string | null;
  nextDueOn?: string | null;
  /** Closes this open due date instead of the current one (VC-04's rules); `null` closes none. */
  fulfillsDueItemId?: string | null;
  /** Set after the owner confirms a vaccine with the same name on the same date. */
  confirmSimilar?: boolean;
  /** Set after the owner confirms a new date before the pet's birth date. */
  confirmBeforeBirth?: boolean;
}

/** VC-01-EDIT: voids an ACTIVE vaccination; the reason (1–500 characters) is kept with it. */
export interface VoidVaccinationInput {
  id: string;
  version: number;
  reason: string;
}

export interface VaccinationPage {
  data: Vaccination[];
  nextCursor: string | null;
}

/**
 * How the vet's schedule is recorded (VC-02; defined in `@pawcare/core`). Only `FIXED_DAILY` has
 * daily times; As needed and Manual (tapers, alternate days) are shown as recorded and never
 * turned into daily doses.
 */
export type { ScheduleMode };

/** An owner-entered prescription (VC-02): a care record of kind PRESCRIPTION plus its schedule. */
export interface Prescription {
  id: string;
  petId: string;
  medicationName: string;
  /** The vet's instructions as entered; never parsed or calculated. */
  doseInstructions: string;
  prescriberName: string | null;
  /** Date only, `YYYY-MM-DD`. */
  startsOn: string;
  /** Date only and inclusive, or `null` when no end date is known. */
  endsOn: string | null;
  scheduleMode: ScheduleMode;
  /** `HH:MM` in `timeZone`, ascending; empty unless `FIXED_DAILY`. */
  dailyTimes: string[];
  /** The zone the daily times are in: the owner's zone while `followsOwnerZone`. */
  timeZone: string;
  followsOwnerZone: boolean;
  /** UTC instant the owner stopped the treatment, or `null`. */
  stoppedAt: string | null;
  /**
   * The household supply this is given from (IN-03-RX), or `null`. Implies no dose or unit. The
   * link stays when the supply is archived or the prescription is stopped or voided.
   */
  inventoryItemId: string | null;
  /** Worked out when read: `STOPPED` once stopped, else from the dates and today in `timeZone`. */
  lifecycle: PrescriptionLifecycle;
  status: 'ACTIVE' | 'VOIDED';
  provenance: 'OWNER_ENTERED';
  voidReason: string | null;
  voidedAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreatePrescriptionInput {
  petId: string;
  medicationName: string;
  doseInstructions: string;
  prescriberName?: string;
  startsOn: string;
  endsOn?: string;
  scheduleMode: ScheduleMode;
  /** `HH:MM` times for a `FIXED_DAILY` schedule (1–24, each once); none for the other modes. */
  dailyTimes?: string[];
  /** Set after the owner confirms a start date before the pet's birth date. */
  confirmBeforeBirth?: boolean;
  /** IN-03-RX: the owner's supply (not archived) this is given from; any category, any pet. */
  inventoryItemId?: string;
}

/** VC-03: stop a current treatment. `at` (in the prescription's zone) defaults to now. */
export interface StopPrescriptionInput {
  id: string;
  /** The care record's `version` as last read. */
  version: number;
  at?: StopTimeInput;
}

/**
 * VC-02-EDIT: corrects a prescription that isn't voided (any lifecycle). A field not sent keeps its
 * value; `null` clears `prescriberName` or `endsOn`, and `stoppedAt: null` undoes a Stop.
 * `dailyTimes` replaces the whole set; switching to As needed or Manual clears the times.
 */
export interface UpdatePrescriptionInput {
  id: string;
  /** The version you last read; a stale one is `CONFLICT`. */
  version: number;
  medicationName?: string;
  doseInstructions?: string;
  prescriberName?: string | null;
  startsOn?: string;
  endsOn?: string | null;
  scheduleMode?: ScheduleMode;
  /** `HH:MM` local times. */
  dailyTimes?: string[];
  /** Only `null`: undoes a Stop and brings back the doses it cancelled. */
  stoppedAt?: null;
  /**
   * IN-03-RX: the supply this is given from; `null` clears the link. A new item must be the
   * owner's and not archived; the item already linked stays linkable after it is archived.
   */
  inventoryItemId?: string | null;
  /** Set after the owner confirms a new start date before the pet's birth date. */
  confirmBeforeBirth?: boolean;
}

/** VC-02-EDIT: voids a prescription; the reason (1–500 characters) is kept with it. */
export interface VoidPrescriptionInput {
  id: string;
  version: number;
  reason: string;
}

export interface PrescriptionPage {
  data: Prescription[];
  nextCursor: string | null;
}

/** VC-03: the owner's log of a dose. A log is corrected, never removed. */
export interface DoseLog {
  status: DoseLogStatus;
  note: string | null;
  /** When it was logged or last corrected (ISO UTC). */
  actedAt: string;
  version: number;
  updatedAt: string;
}

export interface Dose {
  id: string;
  prescriptionId: string;
  petId: string;
  /** ISO UTC. */
  scheduledAt: string;
  /** The prescription's zone, for display. */
  timeZone: string;
  log: DoseLog | null;
  /** The owner may log it now (when unlogged) or correct its log (when logged). */
  actionable: boolean;
}

export interface DosePage {
  data: Dose[];
  nextCursor: string | null;
}

export interface LogDoseInput {
  doseId: string;
  status: DoseLogStatus;
  note?: string;
}

export interface CorrectDoseInput {
  doseId: string;
  /** The log's `version` as last read. */
  version: number;
  status?: DoseLogStatus;
  /** `null` clears the note. */
  note?: string | null;
}

/** RM-01: the owner's reminder settings. Notifications are scheduled on this phone. */
export interface ReminderPreferences {
  /** The owner's choice for this phone, not the OS permission (see `src/lib/notifications.ts`). */
  pushEnabled: boolean;
  appointmentLeadMinutes: 60 | 1440;
  vaccineLeadDays: 1 | 7;
  /** `HH:MM`, in the owner's time zone. */
  dateOnlyDeliveryTime: string;
  version: number;
  updatedAt: string;
}

export interface UpdateReminderPreferencesInput {
  version: number;
  pushEnabled?: boolean;
  appointmentLeadMinutes?: number;
  vaccineLeadDays?: number;
  dateOnlyDeliveryTime?: string;
}

/** What moves and what stays if the owner's time zone changes to `to`; nothing is saved. */
export interface TimeZoneChangePreview {
  from: string;
  to: string;
  /** `HH:MM`: the same local time in the new zone. */
  dateOnlyDeliveryTime: string;
  nextDateOnlyDelivery: { instant: string; adjustment: 'none' | 'shifted' | 'repeated' };
  /** The new zone has clock changes this year, so the daylight-saving rules apply. */
  observesDst: boolean;
  moves: ('date-only' | 'medication-following-zone' | 'custom')[];
  stays: ('appointments' | 'medication-fixed-zone')[];
}

/** RM-02: what one reconcile pass changed. */
export interface ReconcileResult {
  added: number;
  canceled: number;
  suppressed: number;
  available: number;
}

/** RM-02: the result of re-checking a reminder's source when the owner opens it. */
export type SourceCheck =
  | { available: true; kind: 'VACCINE'; petId: string; recordId: string }
  /** RM-02-RX: a dose reminder; VC-03 logs Taken or Skipped against `doseOccurrenceId`. */
  | {
      available: true;
      kind: 'PRESCRIPTION';
      petId: string;
      recordId: string;
      doseOccurrenceId: string;
    }
  /** RM-03: a custom reminder that is still on, for an active pet. */
  | { available: true; kind: 'CUSTOM'; petId: string; customReminderId: string }
  /**
   * RM-02-AP: a reminder for a visit that is still Planned, its pet active; open the visit (after its
   * start it is in Needs Update, where the outcome is recorded).
   */
  | { available: true; kind: 'APPOINTMENT'; petId: string; appointmentId: string }
  /** RM-02-IN: open the supply (a household item, no pet); its alert may have resolved. */
  | { available: true; kind: 'INVENTORY'; itemId: string }
  | { available: false };

/** A row of the Care Due list (VC-04). Never stored: built from vaccine due dates and doses. */
export type CareDueItem =
  | {
      kind: 'VACCINE_DUE';
      /** The due item's ID. */
      id: string;
      group: CareDueGroup;
      petId: string;
      petName: string;
      /** The vaccination that set the due date. */
      vaccinationId: string;
      vaccineName: string;
      /** Date only, `YYYY-MM-DD`. */
      dueOn: string;
    }
  | {
      /** A dose later today that hasn't reached its time. */
      kind: 'DOSE';
      /** The dose's ID, for `doses.log`. */
      id: string;
      group: 'TODAY';
      petId: string;
      petName: string;
      prescriptionId: string;
      medicationName: string;
      scheduledAt: string;
      /** The prescription's zone, for display. */
      timeZone: string;
    }
  | {
      /** Every overdue, unlogged dose of one prescription. */
      kind: 'OVERDUE_DOSES';
      /** The prescription's ID. */
      id: string;
      group: 'OVERDUE';
      petId: string;
      petName: string;
      prescriptionId: string;
      medicationName: string;
      /** At least 1. */
      count: number;
      oldestScheduledAt: string;
      timeZone: string;
    };

export interface CareDuePage {
  data: CareDueItem[];
  nextCursor: string | null;
}

/** MR-03: the record kinds on the health timeline; `APPOINTMENT` (Completed visits) from `MR-03-AP`. */
export type TimelineKind = 'MEDICAL' | 'VACCINE' | 'PRESCRIPTION' | 'APPOINTMENT';

/**
 * One care record on a pet's health timeline. `kind` + `id` are its identity and its link: open it
 * with `medical.get`, `vaccines.get`, `prescriptions.get` or `appointments.get`. `date` is the
 * record's date (date only; no time is invented). `record` is exactly what that `get` returns,
 * status included. Visits are listed once Completed only (MR-03-AP); `date` is the visit's local
 * start date and its start time is in `record`.
 */
export type TimelineEntry =
  | {
      kind: 'MEDICAL';
      id: string;
      petId: string;
      date: string;
      title: string;
      record: MedicalEvent;
    }
  | { kind: 'VACCINE'; id: string; petId: string; date: string; title: string; record: Vaccination }
  | {
      kind: 'PRESCRIPTION';
      id: string;
      petId: string;
      date: string;
      title: string;
      record: Prescription;
    }
  | {
      kind: 'APPOINTMENT';
      id: string;
      petId: string;
      date: string;
      title: string;
      record: Appointment;
    };

export interface TimelineQuery {
  petId: string;
  /** One kind; omitted lists every kind. */
  kind?: TimelineKind;
  /** `YYYY-MM-DD`, inclusive. */
  from?: string;
  /** `YYYY-MM-DD`, inclusive; not before `from`. */
  to?: string;
  /** Adds voided records in their place. Default `false`. */
  includeVoided?: boolean;
  /** 1–100, default 20. */
  limit?: number;
  /** The previous page's `nextCursor`. */
  cursor?: string;
}

export interface TimelinePage {
  data: TimelineEntry[];
  nextCursor: string | null;
}

/** RM-03: a reminder the owner writes for themselves. */
export type CustomReminderStatus = 'ACTIVE' | 'DISABLED' | 'PAST' | 'ENDED';

export interface CustomReminder {
  id: string;
  petId: string;
  title: string;
  startDate: string;
  startTime: string; // HH:MM
  /** Which of two instants a start time that happens twice uses; otherwise `null`. */
  repeatedTime: 'EARLIER' | 'LATER' | null;
  recurrence: 'NONE' | 'DAILY';
  endsOn: string | null;
  timeZone: string;
  enabled: boolean;
  status: CustomReminderStatus;
  /** Set only when `status` is `DISABLED`. */
  offReason: 'OWNER' | 'PET_ARCHIVED' | null;
  /** The next alert (ISO UTC); set only when `status` is `ACTIVE`. */
  nextTriggerAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateCustomReminderInput {
  petId: string;
  title: string;
  startDate: string;
  startTime: string;
  /** Needed when the start time happens twice on its date (clocks go back). */
  repeated?: 'EARLIER' | 'LATER';
  recurrence: 'NONE' | 'DAILY';
  endsOn?: string | null;
}

export interface UpdateCustomReminderInput {
  id: string;
  /** The version you last read. */
  version: number;
  title?: string;
  startDate?: string;
  startTime?: string;
  /** Which of two instants a start time that happens twice uses. */
  repeated?: 'EARLIER' | 'LATER';
  /** `null` clears the end date. */
  endsOn?: string | null;
}

export interface SetCustomReminderEnabledInput {
  id: string;
  /** The version you last read. */
  version: number;
  enabled: boolean;
}

export interface CustomReminderPage {
  data: CustomReminder[];
  nextCursor: string | null;
}

/** RM-04: a reminder that reached the inbox. Never says whether its source is still available. */
export interface InboxItem {
  /** The occurrence's ID. */
  id: string;
  kind: 'VACCINE' | 'PRESCRIPTION' | 'CUSTOM' | 'APPOINTMENT' | 'INVENTORY';
  /** Null for `INVENTORY`: a supply reminder is a household item (RM-02-IN). */
  petId: string | null;
  petName: string | null;
  /** Vaccine name, medication name, custom reminder title, visit title or supply name. */
  title: string;
  /** ISO UTC: when it was due to alert. */
  triggerAt: string;
  /** ISO UTC: when it reached the inbox. */
  availableAt: string;
  /** RM-02's `isDelayed(triggerAt, availableAt)`. */
  delayed: boolean;
  readAt: string | null;
  /** CUSTOM only; null otherwise. */
  doneAt: string | null;
  /**
   * The pending follow-up's trigger; null when there is none or it already fired (or was
   * canceled).
   */
  snoozedUntil: string | null;
  /** Set on a follow-up: the item it follows. */
  snoozedFromId: string | null;
  /**
   * `INVENTORY` only (null otherwise): which stock alert it is, for the row's wording ("running
   * low", "a batch expires …", "a batch has expired") and for opening the supply. `expiresOn` is
   * the batch's date for batch alerts.
   */
  stockAlert: {
    type: 'LOW_STOCK' | 'EXPIRING' | 'EXPIRED';
    itemId: string;
    expiresOn: string | null;
  } | null;
}

export interface InboxPage {
  data: InboxItem[];
  nextCursor: string | null;
}

/** `item` is null when the ID names nothing the inbox shows; `source` is `checkSource`'s answer. */
export interface InboxOpenResult {
  item: InboxItem | null;
  source: SourceCheck;
}

/** The follow-up a snooze created (or the one already pending). */
export interface SnoozeResult {
  id: string;
  triggerAt: string;
}

/** AP-01: a visit the owner arranged outside PawCare. A diary entry, never a booking. */
export type AppointmentStatus = 'PLANNED' | 'COMPLETED' | 'CANCELED' | 'MISSED';

export interface Appointment {
  id: string;
  petId: string;
  title: string;
  providerName: string;
  /** Plain text the owner entered; not a provider account. */
  providerContact: string | null;
  location: string | null;
  notes: string | null;
  /** UTC instants. */
  startsAt: string;
  endsAt: string;
  /** The IANA zone the owner entered for the visit (not the owner's zone). */
  timeZone: string;
  /** The start in `timeZone`. */
  localStartDate: string;
  localStartTime: string;
  durationMinutes: number;
  status: AppointmentStatus;
  /** The owner's reason, Canceled only (AP-04); otherwise null. */
  cancelReason: string | null;
  /** ISO UTC: when Completed or Missed was recorded (AP-05); otherwise null. */
  outcomeRecordedAt: string | null;
  /** ISO UTC: when it was canceled (AP-04), for "Canceled on"; otherwise null. */
  canceledAt: string | null;
  provenance: 'OWNER_ENTERED';
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** A Planned visit for the same pet that a new one overlaps, in that visit's own zone. */
export interface AppointmentOverlap {
  id: string;
  title: string;
  localStartDate: string;
  localStartTime: string;
  localEndDate: string;
  localEndTime: string;
  timeZone: string;
}

export interface CreateAppointmentInput {
  petId: string;
  title: string;
  providerName: string;
  providerContact?: string | null;
  location?: string | null;
  notes?: string | null;
  /** `YYYY-MM-DD` and `HH:MM` in `timeZone`. */
  startDate: string;
  startTime: string;
  timeZone: string;
  /** Whole minutes, 1–480. */
  durationMinutes: number;
  /** Needed when the start time happens twice on its date (clocks go back). */
  repeated?: 'EARLIER' | 'LATER';
  /** Resend with `true` after the overlap warning to save anyway. */
  confirmOverlap?: boolean;
}

/**
 * AP-03: an edit of a Planned visit. Send only what changed (resending unchanged values is fine).
 * Only a new start date, time or zone must be in the future; the pet can't change.
 */
export interface UpdateAppointmentInput {
  id: string;
  /** The version you last read; a stale one is `CONFLICT`. */
  version: number;
  title?: string;
  providerName?: string;
  /** `null` or blank clears it. */
  providerContact?: string | null;
  location?: string | null;
  notes?: string | null;
  /**
   * `YYYY-MM-DD` / `HH:MM` in `timeZone` (the stored zone when omitted). Prefill them from the
   * visit (`localStartDate`, `localStartTime`, `timeZone`), never the phone's zone: a different
   * zone moves the visit.
   */
  startDate?: string;
  startTime?: string;
  timeZone?: string;
  /** Whole minutes, 1–480. */
  durationMinutes?: number;
  /**
   * Needed when the new start time happens twice on its date (clocks go back). Send it only when
   * the owner picks it on this form: on its own it moves a future visit to the other instant.
   */
  repeated?: 'EARLIER' | 'LATER';
  /** Resend with `true` after the overlap warning to save anyway. */
  confirmOverlap?: boolean;
}

/** AP-04: cancels a Planned visit in the diary only; the clinic isn't told. */
export interface CancelAppointmentInput {
  id: string;
  /** The version you last read; a stale one is `CONFLICT`. */
  version: number;
  /** Optional, up to 500 characters; blank or `null` = no reason. */
  reason?: string | null;
}

/** AP-05: what happened at a visit whose start has passed; the owner's choice, never inferred. */
export type AppointmentOutcome = 'COMPLETED' | 'MISSED';

/** AP-05: records a started Planned visit's outcome once. */
export interface RecordAppointmentOutcomeInput {
  id: string;
  /** The version you last read; a stale one is `CONFLICT`. */
  version: number;
  outcome: AppointmentOutcome;
}

/** AP-02: Upcoming (Planned, not started), Needs Update (Planned, started) or History (finished). */
export type AppointmentView = 'UPCOMING' | 'NEEDS_UPDATE' | 'HISTORY';
export type AppointmentHistoryStatus = 'COMPLETED' | 'CANCELED' | 'MISSED';

export interface AppointmentListQuery {
  view: AppointmentView;
  /** Omitted = All Pets. Archived pets are accepted. */
  petId?: string;
  /** HISTORY only. */
  status?: AppointmentHistoryStatus;
  /** `YYYY-MM-DD`, HISTORY only, inclusive; compared with the visit's local start date. */
  from?: string;
  to?: string;
  /** 1–100, default 20. */
  limit?: number;
  /** `nextCursor` from the previous page. */
  cursor?: string;
}

export interface AppointmentListItem extends Appointment {
  petName: string;
}

export interface AppointmentPage {
  data: AppointmentListItem[];
  nextCursor: string | null;
}

/**
 * MR-02: where an attached file is. `ADDING` while its bytes are taken in, `CHECKING` while its
 * structure is checked, `READY` once it can be opened. `REJECTED` files (wrong type or size, or
 * damaged) and `FAILED` ones (couldn't be read or stored) stay listed until removed.
 */
export type AttachmentState = 'ADDING' | 'CHECKING' | 'READY' | 'REJECTED' | 'FAILED';
export type AttachmentRecordKind = 'MEDICAL' | 'VACCINE' | 'PRESCRIPTION';

export interface Attachment {
  id: string;
  recordId: string;
  recordKind: AttachmentRecordKind;
  /** As the owner's file was named; show it, never log it. */
  name: string;
  /** Detected from the bytes once checked; `null` before, and for a file of the wrong type. */
  mimeType: AttachmentMimeType | null;
  sizeBytes: number;
  state: AttachmentState;
  rejectReason: FileRejectReason | null;
  createdAt: string;
  /** Changes only on the owner's actions (attach, retry, remove), never while a file is checked. */
  version: number;
}

export interface AttachInput {
  recordId: string;
  /** A `file://` URI the pickers gave; a copy inside the app's cache is deleted once taken in. */
  sourceUri: string;
  name: string;
}

export interface RetryAttachmentInput {
  id: string;
  version: number;
  sourceUri: string;
  name?: string;
}

export interface RemoveAttachmentInput {
  id: string;
  version: number;
}

export interface AttachOptions {
  /** Called after each chunk with the share of the file taken in, ending at 1. */
  onProgress?(fraction: number): void;
}

export interface OpenedAttachment {
  /** A decrypted copy in the app's cache, for the in-app viewer only. */
  uri: string;
  mimeType: AttachmentMimeType;
  name: string;
  /** Deletes the copy; call it when the viewer closes. */
  close(): Promise<void>;
}

export type BatchExpiryStatus = 'USABLE' | 'EXPIRED' | 'UNKNOWN_EXPIRY';
export type InventoryCategory = 'FOOD' | 'MEDICATION' | 'SUPPLEMENT' | 'SUPPLY';
export type InventoryUnit = 'PIECE' | 'TABLET' | 'CAPSULE' | 'SACHET' | 'GRAM' | 'MILLILITER';

/** A pet an item is linked to (IN-01); `archived` pets stay linked and readable. */
export interface InventoryPetLink {
  id: string;
  name: string;
  archived: boolean;
}

/** A household supply (IN-01). Quantities are in `unit`, exact to 3 decimals. */
export interface InventoryItem {
  id: string;
  name: string;
  category: InventoryCategory;
  unit: InventoryUnit;
  /** Sorted by name, then ID. */
  pets: InventoryPetLink[];
  /** The sum of every batch, expired included. */
  physicalQuantity: number;
  /** The sum of the batches that haven't expired; Unknown expiry counts as usable (IN-02). */
  usableQuantity: number;
  /** IN-04: in `unit`, or `null` for none. */
  lowStockThreshold: number | null;
  /** IN-04: how many days before a batch's date it counts as expiring soon. */
  expiryLeadDays: 7 | 30;
  /**
   * IN-04: the threshold is set and `usableQuantity` is at or below it (a 0 threshold means out of
   * usable stock). Always false on an archived supply. Derived when read.
   */
  lowStock: boolean;
  /** IN-04: when the supply was archived; an archived supply is read-only history. */
  archivedAt: string | null;
  /**
   * IN-04-APP: some batch with stock left is expiring soon (`StockBatch.expiresSoon`), for the
   * list's Expiring badge. Always false on an archived supply. Derived when read.
   */
  expiresSoon: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * A batch with stock left (IN-02). `status` is derived when read, from the owner's local date: a
 * batch expires at the start of the day after `expiresOn`. `UNKNOWN_EXPIRY` counts as usable,
 * without implying the supply is safe.
 */
export interface StockBatch {
  id: string;
  batchLabel: string | null;
  /** YYYY-MM-DD, or `null` when unknown. */
  expiresOn: string | null;
  remainingQuantity: number;
  status: BatchExpiryStatus;
  /**
   * IN-04: not expired, dated, and today (owner-local) is on or after `expiresOn` minus the
   * supply's `expiryLeadDays`.
   */
  expiresSoon: boolean;
}

/** A prescription linked to this supply that `use` accepts (IN-03-RX). */
export interface LinkedPrescription {
  id: string;
  petId: string;
  petName: string;
  medicationName: string;
}

/** IN-03-APP: options for `inventory.get`. */
export interface InventoryGetOptions {
  /** Also return the batches at 0 (for Adjust); otherwise only batches with stock left. */
  includeEmptyBatches?: boolean;
}
/** An item with its batches: earliest expiry first, unknown last, then created, then ID. */
export interface InventoryItemDetail extends InventoryItem {
  batches: StockBatch[];
  /**
   * IN-03-RX: the prescriptions linked to this supply that aren't voided and whose pet isn't
   * archived (stopped and ended ones included), by medication name (case-insensitive), then ID.
   */
  prescriptions: LinkedPrescription[];
}

export interface CreateInventoryItemInput {
  name: string;
  category: InventoryCategory;
  unit: InventoryUnit;
  /** A number or decimal text as typed; 0 or more, at most 3 decimals. Defaults to 0. */
  initialQuantity?: number | string;
  petIds?: string[];
  /** IN-04: a quantity by the `initialQuantity` rule; not sent or `null` means none. */
  lowStockThreshold?: number | string | null;
  /** IN-04: 7 (the default) or 30. */
  expiryLeadDays?: 7 | 30;
}

/** `unit` may be sent back unchanged (a whole form); a different unit is refused. */
export interface UpdateInventoryItemInput {
  id: string;
  version: number;
  name?: string;
  category?: InventoryCategory;
  unit?: InventoryUnit;
  /** Replaces the whole set of links. */
  petIds?: string[];
  /** IN-04: a quantity, or `null` to clear it. */
  lowStockThreshold?: number | string | null;
  /** IN-04: 7 or 30. */
  expiryLeadDays?: 7 | 30;
}

/** IN-04: archives a supply that holds no stock. */
export interface ArchiveInventoryItemInput {
  id: string;
  version: number;
}

/** Adds stock as a new batch (IN-02). */
export interface RestockInput {
  itemId: string;
  /** A number or decimal text as typed; more than 0, at most 3 decimals. */
  quantity: number | string;
  /** Optional, up to 100 characters; blank or `null` = no label. */
  batchLabel?: string | null;
  /** YYYY-MM-DD; absent or `null` = Unknown expiry. */
  expiresOn?: string | null;
  /** Needed when `expiresOn` has already passed; then the stock is recorded as expired. */
  confirmExpired?: boolean;
}

/**
 * Records stock used (IN-03). Without `batchId` it is taken from usable batches, earliest expiry
 * first and unknown expiry last; never from an expired batch.
 */
export interface UseStockInput {
  itemId: string;
  /** In the item's unit; more than 0. Nothing is converted. */
  quantity: number | string;
  /** Take it from this batch only. */
  batchId?: string;
  /** One of the item's linked pets, not archived. */
  petId?: string;
  /** A prescription linked to this item (and to `petId`, when given). */
  prescriptionId?: string;
}

/** Records stock thrown away from one batch, expired or not (IN-03). */
export interface DisposeStockInput {
  itemId: string;
  batchId: string;
  /** More than 0 and at most the batch's balance. */
  quantity: number | string;
  /** 1–500 characters. */
  reason: string;
}

/** Undoes one entry (IN-03): a linked `REVERSE` with the same batches and the opposite sign. */
export interface ReverseStockInput {
  itemId: string;
  /** A `RESTOCK`, `USE`, `DISPOSE` or `ADJUST` of this item, from `activity`. */
  transactionId: string;
}

export type StockTransactionType = 'OPENING' | 'RESTOCK' | 'USE' | 'DISPOSE' | 'ADJUST' | 'REVERSE';

/** One entry of an item's stock activity (IN-03). Quantities are signed, in the item's unit. */
export interface StockActivityEntry {
  id: string;
  type: StockTransactionType;
  /** The total across its batches: + adds stock, − takes it away. */
  quantity: number;
  recordedAt: string;
  reason: string | null;
  petId: string | null;
  prescriptionId: string | null;
  /** On a `REVERSE`: the entry it undoes. */
  reversesTransactionId: string | null;
  /** The `REVERSE` that undid this entry, if any. */
  reversedByTransactionId: string | null;
  /** In batch order (earliest expiry first, unknown last). */
  batches: { batchId: string; batchLabel: string | null; quantity: number }[];
}

export interface StockActivityQuery {
  itemId: string;
  limit?: number;
  cursor?: string;
}

export interface StockActivityPage {
  data: StockActivityEntry[];
  nextCursor: string | null;
}

/** Corrects one batch's count (IN-03). */
export interface AdjustStockInput {
  itemId: string;
  batchId: string;
  /** Signed, not 0 (`"-2"`, `"+1.5"`, `3`); the batch can't end below 0. */
  change: number | string;
  /** 1–500 characters. */
  reason: string;
}

export interface InventoryListQuery {
  petId?: string;
  limit?: number;
  cursor?: string;
}

export interface InventoryPage {
  data: InventoryItem[];
  nextCursor: string | null;
}
