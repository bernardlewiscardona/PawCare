// Tests only: app code never imports this file.
import { createUuidV7 } from '@pawcare/core';
import { createDatabase, type Database } from '../database';
import type { DataDeps } from '../deps';
import { migrate } from '../migrations';
import {
  createOwnerRepository,
  ensureOwner,
  type OwnerRepository,
} from '../owner/owner-repository';
import { createPetRepository, type PetRepository } from '../pets/pet-repository';
import { createMedicalRepository, type MedicalRepository } from '../medical/medical-repository';
import { createVaccineRepository, type VaccineRepository } from '../vaccines/vaccine-repository';
import { createCareDueRepository, type CareDueRepository } from '../care-due/care-due-repository';
import { createTimelineRepository, type TimelineRepository } from '../timeline/timeline-repository';
import { createDoseRepository, type DoseRepository } from '../doses/dose-repository';
import {
  createPrescriptionRepository,
  type PrescriptionRepository,
} from '../prescriptions/prescription-repository';
import {
  createReminderPreferencesRepository,
  type ReminderPreferencesRepository,
} from '../reminder-preferences/preferences-repository';
import {
  createRemindersRepository,
  type RemindersRepository,
} from '../reminders/reminders-repository';
import {
  createCustomReminderRepository,
  type CustomReminderRepository,
} from '../custom-reminders/custom-reminder-repository';
import { createInboxRepository, type InboxRepository } from '../inbox/inbox-repository';
import {
  createAppointmentRepository,
  type AppointmentRepository,
} from '../appointments/appointment-repository';
import {
  createAttachmentRepository,
  type AttachmentRepository,
} from '../attachments/attachment-repository';
import {
  createInventoryRepository,
  type InventoryRepository,
} from '../inventory/inventory-repository';
import { createMemoryFiles, type MemoryFiles } from './memory-files';
import { openNodeConnection } from './node-sqlite';

export async function openTestData(options: { now?: Date } = {}): Promise<{
  db: Database;
  deps: DataDeps;
  owner: OwnerRepository;
  pets: PetRepository;
  medical: MedicalRepository;
  vaccines: VaccineRepository;
  prescriptions: PrescriptionRepository;
  doses: DoseRepository;
  careDue: CareDueRepository;
  timeline: TimelineRepository;
  reminderPreferences: ReminderPreferencesRepository;
  reminders: RemindersRepository;
  customReminders: CustomReminderRepository;
  inbox: InboxRepository;
  appointments: AppointmentRepository;
  attachments: AttachmentRepository;
  inventory: InventoryRepository;
  files: MemoryFiles;
  ownerId: string;
}> {
  const db = createDatabase(openNodeConnection());
  await migrate(db);
  const fixed = options.now ?? new Date('2026-11-24T08:00:00Z');
  const deps: DataDeps = {
    newId: createUuidV7((n) => crypto.getRandomValues(new Uint8Array(n))),
    now: () => fixed,
  };
  const ownerId = await db.write(['owners', 'reminder_preferences', 'change_log'], (c) =>
    ensureOwner(c, deps),
  );
  const files = createMemoryFiles();
  return {
    db,
    deps,
    owner: createOwnerRepository(db, deps),
    pets: createPetRepository(db, deps, ownerId),
    medical: createMedicalRepository(db, deps, ownerId),
    vaccines: createVaccineRepository(db, deps, ownerId),
    prescriptions: createPrescriptionRepository(db, deps, ownerId),
    doses: createDoseRepository(db, deps, ownerId),
    careDue: createCareDueRepository(db, deps, ownerId),
    timeline: createTimelineRepository(db, deps, ownerId),
    reminderPreferences: createReminderPreferencesRepository(db, deps, ownerId),
    reminders: createRemindersRepository(db, deps, ownerId),
    customReminders: createCustomReminderRepository(db, deps, ownerId),
    inbox: createInboxRepository(db, deps, ownerId),
    appointments: createAppointmentRepository(db, deps, ownerId),
    attachments: createAttachmentRepository(db, deps, ownerId, files),
    inventory: createInventoryRepository(db, deps, ownerId),
    files,
    ownerId,
  };
}

/** Like `openTestData`, with the owner's profile set up (Bea, Asia/Manila) so pets can be added. */
export async function openReadyTestData(options: { now?: Date } = {}) {
  const data = await openTestData(options);
  await data.owner.update({ version: 1, displayName: 'Bea', timeZone: 'Asia/Manila' });
  return data;
}

/**
 * Tests only: adds a second owner and one active pet for them. Drops the single-owner index, so
 * call it only on a throwaway test database.
 */
export async function addOtherOwnerPet(db: Database): Promise<{ ownerId: string; petId: string }> {
  const ownerId = '01900000-0000-7000-8000-00000000000a';
  const petId = '01900000-0000-7000-8000-00000000000b';
  const at = '2026-11-24T00:00:00.000Z';
  await db.write(['owners', 'pets'], async (c) => {
    await c.exec('DROP INDEX owners_single');
    await c.run(
      `INSERT INTO owners (id, display_name, time_zone, profile_completed_at, created_at, updated_at)
       VALUES (?, 'Other', 'UTC', ?, ?, ?)`,
      [ownerId, at, at, at],
    );
    await c.run(
      `INSERT INTO pets (id, owner_id, name, species, created_at, updated_at)
       VALUES (?, ?, 'Other', 'DOG', ?, ?)`,
      [petId, ownerId, at, at],
    );
  });
  return { ownerId, petId };
}
