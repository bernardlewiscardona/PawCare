import { describe, expect, it } from 'vitest';
import { DataError } from '../errors';
import { openReadyTestData } from '../testing/test-data';

const at = (iso: string) => openReadyTestData({ now: new Date(iso) });

describe('reminderPreferences.previewTimeZoneChange', () => {
  it('rejects an unknown zone as a field error', async () => {
    const { reminderPreferences } = await at('2026-12-03T08:00:00Z');
    const e = await reminderPreferences.previewTimeZoneChange('Mars/Base').catch((x) => x);
    expect(e).toBeInstanceOf(DataError);
    expect(e.code).toBe('VALIDATION_FAILED');
    expect(Object.keys(e.details.fields)).toEqual(['timeZone']);
  });

  it('describes the change and the next date-only reminder in the new zone', async () => {
    const { reminderPreferences } = await at('2026-12-03T07:59:00Z');
    expect(await reminderPreferences.previewTimeZoneChange('Europe/Malta')).toEqual({
      from: 'Asia/Manila',
      to: 'Europe/Malta',
      dateOnlyDeliveryTime: '09:00',
      nextDateOnlyDelivery: { instant: '2026-12-03T08:00:00.000Z', adjustment: 'none' },
      observesDst: true,
      moves: ['date-only', 'medication-following-zone', 'custom'],
      stays: ['appointments', 'medication-fixed-zone'],
    });
  });

  it('moves to tomorrow when the delivery time is exactly now', async () => {
    const { reminderPreferences } = await at('2026-12-03T08:00:00Z');
    const preview = await reminderPreferences.previewTimeZoneChange('Europe/Malta');
    expect(preview.nextDateOnlyDelivery).toEqual({
      instant: '2026-12-04T08:00:00.000Z',
      adjustment: 'none',
    });
  });

  it('uses the new zone’s date, not the old one', async () => {
    // 07:30 on 4 Dec in Manila, 12:30 on 4 Dec in Auckland: 09:00 has passed there.
    const { reminderPreferences } = await at('2026-12-03T23:30:00Z');
    const preview = await reminderPreferences.previewTimeZoneChange('Pacific/Auckland');
    expect(preview.nextDateOnlyDelivery.instant).toBe('2026-12-04T20:00:00.000Z');
  });

  it('says when the new zone has no clock changes', async () => {
    const { reminderPreferences } = await at('2026-12-03T08:00:00Z');
    expect((await reminderPreferences.previewTimeZoneChange('Asia/Tokyo')).observesDst).toBe(false);
  });

  it('shows a delivery time skipped by spring forward as shifted', async () => {
    const { reminderPreferences } = await at('2026-03-28T12:00:00Z');
    await reminderPreferences.update({ version: 1, dateOnlyDeliveryTime: '02:30' });
    const preview = await reminderPreferences.previewTimeZoneChange('Europe/Malta');
    expect(preview.nextDateOnlyDelivery).toEqual({
      instant: '2026-03-29T01:00:00.000Z',
      adjustment: 'shifted',
    });
  });

  it('saves nothing', async () => {
    const data = await at('2026-12-03T08:00:00Z');
    const logsBefore = await data.db.read((c) => c.all('SELECT id FROM change_log'));
    await data.reminderPreferences.previewTimeZoneChange('Europe/Malta');
    expect(await data.db.read((c) => c.all('SELECT id FROM change_log'))).toEqual(logsBefore);
    expect((await data.owner.get()).timeZone).toBe('Asia/Manila');
  });
});
