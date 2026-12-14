import { useState } from 'react';
import { DateSheet } from '@/components/sheets';
import { AppText } from '@/components/ui/app-text';
import { Button } from '@/components/ui/button';
import { Banner, useToast } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { BottomSheet } from '@/components/ui/overlay';
import { ListItem } from '@/components/ui/rows';
import { FieldRow, half } from '@/components/ui/screen';
import {
  EXPIRED_RESTOCK_MESSAGE,
  useData,
  type InventoryItem,
  type InventoryItemDetail,
} from '@/data';
import { formatDate } from '@/lib/format';
import { isWholeUnit, quantityText, unitText } from '@/lib/supplies/labels';
import { toScreenError } from '@/lib/supplies/screen-error';
import { color as palette } from '@/theme/tokens';

/** What a sheet shows after a refused write: field errors, or one message. */
export type SheetError = { fields: Record<string, string>; message?: string };

const NO_ERROR: SheetError = { fields: {} };

/** A refused write as a sheet error; not-found means the supply went away (archived or gone). */
export function sheetError(error: unknown): SheetError {
  const shown = toScreenError(error);
  if (shown.kind === 'fields') return { fields: shown.fields };
  if (shown.kind === 'not-found') {
    return { fields: {}, message: 'This supply is no longer available.' };
  }
  return { fields: {}, message: shown.message };
}

/** "3 tablets" from what was typed, for toasts; the data layer has already accepted it. */
export function typedQuantityText(typed: string, item: InventoryItem): string {
  const n = Number(typed);
  return Number.isFinite(n) ? quantityText(n, item.unit) : `${typed} ${unitText(item.unit, 2)}`;
}

/** Number pad for whole units, decimal pad for grams and millilitres. */
export const quantityKeyboard = (item: InventoryItem) =>
  isWholeUnit(item.unit) ? ('number-pad' as const) : ('decimal-pad' as const);

/** Header More actions: Edit item and Archive item (the prescription page's pattern). */
export function SupplyMenuSheet({
  visible,
  title,
  onEdit,
  onArchive,
  onClose,
}: {
  visible: boolean;
  title: string;
  onEdit: () => void;
  onArchive: () => void;
  onClose: () => void;
}) {
  return (
    <BottomSheet visible={visible} title={title} onClose={onClose}>
      <ListItem title="Edit item" icon="pencil" onPress={onEdit} />
      <ListItem
        title="Archive item"
        subtitle="Hides it from Supplies; its history stays"
        icon="archive"
        onPress={onArchive}
      />
    </BottomSheet>
  );
}

/** Figma: Restock. IN-02-APP: adds a new batch; a passed date is recorded as expired stock. */
export function RestockSheet({
  visible,
  item,
  today,
  onClose,
}: {
  visible: boolean;
  item: InventoryItemDetail;
  /** The owner's local date. */
  today: string;
  onClose: () => void;
}) {
  const data = useData();
  const toast = useToast();
  const [qty, setQty] = useState('');
  const [label, setLabel] = useState('');
  const [expiresOn, setExpiresOn] = useState<string | undefined>();
  const [picker, setPicker] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<SheetError>(NO_ERROR);
  // The data layer refused the date as passed (the day may have turned since the sheet opened).
  const [mustConfirm, setMustConfirm] = useState(false);
  const expired = mustConfirm || Boolean(expiresOn && expiresOn < today);

  const close = () => {
    setQty('');
    setLabel('');
    setExpiresOn(undefined);
    setError(NO_ERROR);
    setMustConfirm(false);
    onClose();
  };

  const submit = async () => {
    if (saving || qty.trim() === '') return;
    setSaving(true);
    try {
      await data.inventory.restock({
        itemId: item.id,
        quantity: qty.trim(),
        batchLabel: label.trim() === '' ? null : label.trim(),
        expiresOn: expiresOn ?? null,
        confirmExpired: expired,
      });
      toast.show(`${typedQuantityText(qty.trim(), item)} added`);
      close();
    } catch (e) {
      const shown = sheetError(e);
      if (shown.fields.expiresOn === EXPIRED_RESTOCK_MESSAGE && !expired) {
        setMustConfirm(true);
        delete shown.fields.expiresOn;
      }
      setError(shown);
    } finally {
      setSaving(false);
    }
  };

  return (
    <BottomSheet visible={visible} title="Restock" onClose={close}>
      {error.message ? <Banner tone="danger" body={error.message} /> : null}
      <Field
        label="Quantity"
        value={qty}
        onChangeText={setQty}
        placeholder="0"
        suffix={unitText(item.unit, Number(qty) || 2)}
        keyboardType={quantityKeyboard(item)}
        error={error.fields.quantity}
      />
      <FieldRow>
        <Field
          label="Batch (optional)"
          value={label}
          onChangeText={setLabel}
          placeholder="Lot number"
          autoCapitalize="characters"
          maxLength={100}
          error={error.fields.batchLabel}
          style={half}
        />
        <Field
          label="Expires on (optional)"
          value={expiresOn ? formatDate(expiresOn) : ''}
          placeholder="Date"
          trailingIcon="calendar"
          error={error.fields.expiresOn}
          onPress={() => setPicker(true)}
          style={half}
        />
      </FieldRow>
      {expired ? (
        <Banner
          tone="warning"
          title="This batch is already expired"
          body="It will be recorded as expired stock, not usable."
        />
      ) : (
        <AppText variant="caption" color={palette.text.secondary}>
          No expiry on the pack? Leave it blank and it shows as Unknown expiry.
        </AppText>
      )}
      <Button
        label={expired ? 'Add as expired stock' : 'Add to stock'}
        block
        loading={saving}
        disabled={qty.trim() === '' || saving}
        onPress={() => void submit()}
      />
      <DateSheet
        visible={picker}
        title="Expires on"
        value={expiresOn}
        today={today}
        onClose={() => setPicker(false)}
        onDone={(d) => {
          setExpiresOn(d);
          setMustConfirm(false);
          setPicker(false);
        }}
      />
    </BottomSheet>
  );
}

/** Figma: Archive item. IN-04-APP: only with no physical stock; there is no undo. */
export function ArchiveSheet({
  visible,
  item,
  onDispose,
  onClose,
}: {
  visible: boolean;
  item: InventoryItem;
  onDispose: () => void;
  onClose: () => void;
}) {
  const data = useData();
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | undefined>();

  const close = () => {
    setMessage(undefined);
    onClose();
  };

  if (item.physicalQuantity > 0) {
    return (
      <BottomSheet visible={visible} title="Can’t archive yet" onClose={close}>
        <Banner
          tone="warning"
          body={`${item.name} still has ${quantityText(item.physicalQuantity, item.unit)}. Use, dispose or adjust to 0 first.`}
        />
        <Button
          label="Dispose remaining"
          icon="trash"
          variant="secondary"
          block
          onPress={onDispose}
        />
        <Button label="Close" variant="ghost" block onPress={close} />
      </BottomSheet>
    );
  }

  const archive = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await data.inventory.archive({ id: item.id, version: item.version });
      toast.show('Item archived');
      close();
    } catch (e) {
      const shown = sheetError(e);
      setMessage(shown.message ?? shown.fields.id ?? Object.values(shown.fields)[0]);
    } finally {
      setSaving(false);
    }
  };

  return (
    <BottomSheet visible={visible} title={`Archive ${item.name}?`} onClose={close}>
      {message ? <Banner tone="danger" body={message} /> : null}
      <AppText variant="bodyM" color={palette.text.secondary}>
        Physical stock is 0. Archiving hides it from Supplies and cancels its alerts; its history
        stays. You can’t undo this.
      </AppText>
      <Button
        label="Archive item"
        icon="archive"
        variant="destructive"
        block
        loading={saving}
        disabled={saving}
        onPress={() => void archive()}
      />
      <Button label="Cancel" variant="ghost" block onPress={close} />
    </BottomSheet>
  );
}
