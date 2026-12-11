// Tests only: a pet with one medical, one vaccine and one prescription record, and helpers to
// attach files to them through the in-memory files.
import { DataError } from '../errors';
import { openReadyTestData } from './test-data';
import { CACHE_PREFIX } from './memory-files';

export async function rejection(p: Promise<unknown>): Promise<DataError> {
  try {
    await p;
  } catch (e) {
    if (!(e instanceof DataError)) throw e;
    return e;
  }
  throw new Error('expected rejection');
}

export const fieldsOf = (e: DataError) =>
  (e.details as { fields: Record<string, string[]> }).fields;

export async function attachmentSetup() {
  const data = await openReadyTestData();
  const pet = await data.pets.create({ name: 'Mochi', species: 'CAT' });
  const medical = await data.medical.create({
    petId: pet.id,
    eventType: 'VISIT',
    title: 'Check-up',
    occurrenceDate: '2026-11-20',
  });
  const vaccine = await data.vaccines.create({
    petId: pet.id,
    vaccineName: 'Rabies',
    administeredOn: '2026-11-20',
  });
  const prescription = await data.prescriptions.create({
    petId: pet.id,
    medicationName: 'Amoxicillin',
    doseInstructions: '1 tablet with food',
    startsOn: '2026-11-20',
    scheduleMode: 'AS_NEEDED',
  });
  let n = 0;
  /** Puts `bytes` in the cache, as a picker would, and returns its URI. */
  const source = (name: string, bytes: Uint8Array, prefix = `${CACHE_PREFIX}DocumentPicker/`) => {
    const uri = `${prefix}${++n}-${encodeURIComponent(name)}`;
    data.files.putSource(uri, bytes);
    return uri;
  };
  const attach = (recordId: string, name: string, bytes: Uint8Array) =>
    data.attachments.attach({ recordId, name, sourceUri: source(name, bytes) });
  const logs = () =>
    data.db.read((c) =>
      c.all<{ entity_type: string; action: string; fields: string; entity_version: number }>(
        'SELECT entity_type, action, fields, entity_version FROM change_log ORDER BY rowid',
      ),
    );
  // `medical` is the event; the repository stays reachable as `medicalRepo`.
  return {
    ...data,
    medicalRepo: data.medical,
    pet,
    medical,
    vaccine,
    prescription,
    source,
    attach,
    logs,
  };
}
