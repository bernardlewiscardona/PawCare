// The public contract of the phone data layer. Screens import from here, never from deeper files.
export { DataError } from './errors';
export type {
  OwnerProfile,
  UpdateOwnerInput,
  Pet,
  CreatePetInput,
  UpdatePetInput,
  PetPage,
  MedicalEvent,
  MedicalEventType,
  CreateMedicalEventInput,
  UpdateMedicalEventInput,
  VoidMedicalEventInput,
  MedicalEventPage,
  Vaccination,
  CreateVaccinationInput,
  VaccinationPage,
  OpenDueItem,
  CareDueItem,
  CareDuePage,
  TimelineKind,
  TimelineEntry,
  TimelineQuery,
  TimelinePage,
  ScheduleMode,
  Prescription,
  CreatePrescriptionInput,
  PrescriptionPage,
  StopPrescriptionInput,
  Dose,
  DoseLog,
  DosePage,
  LogDoseInput,
  CorrectDoseInput,
  ReminderPreferences,
  UpdateReminderPreferencesInput,
  TimeZoneChangePreview,
  ReconcileResult,
  SourceCheck,
  CustomReminder,
  CustomReminderStatus,
  CreateCustomReminderInput,
  UpdateCustomReminderInput,
  SetCustomReminderEnabledInput,
  CustomReminderPage,
  InboxItem,
  InboxPage,
  InboxOpenResult,
  SnoozeResult,
  Appointment,
  AppointmentStatus,
  AppointmentOverlap,
  AppointmentView,
  AppointmentHistoryStatus,
  AppointmentListQuery,
  AppointmentListItem,
  AppointmentPage,
  CreateAppointmentInput,
  UpdateAppointmentInput,
  CancelAppointmentInput,
  AppointmentOutcome,
  RecordAppointmentOutcomeInput,
} from './types';
export type { AppointmentRepository } from './appointments/appointment-repository';
export type { InboxRepository } from './inbox/inbox-repository';
export { APPOINTMENT_SNOOZE_MESSAGE } from './inbox/inbox-repository';
export type { CareDueGroup } from '@pawcare/core';
export { isDelayed } from './reminders/reconcile';
export type { OpenResult, PawCareData } from './open';
export type { TableName } from './database';
export { DataProvider, useData, useDataState } from './provider';
export type { DataState } from './provider';
export { useLiveQuery } from './live-query';
