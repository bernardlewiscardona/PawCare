import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { DateSheet } from '@/components/sheets';
import { AppText } from '@/components/ui/app-text';
import { Button } from '@/components/ui/button';
import { Banner, useToast } from '@/components/ui/feedback';
import { Field, FieldGroup, Textarea } from '@/components/ui/field';
import { BottomSheet } from '@/components/ui/overlay';
import { PetPill } from '@/components/ui/pill';
import { Card, LedgerRow, ListItem, SelectRow } from '@/components/ui/rows';
import { FieldRow, WrapRow, half } from '@/components/ui/screen';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Stepper } from '@/components/ui/stepper';
import {
  EXPIRED_RESTOCK_MESSAGE,
  REVERSAL_BLOCKED_MESSAGE,
  useData,
  useLiveQuery,
  type InventoryItem,
  type InventoryItemDetail,
  type StockActivityEntry,
  type StockBatch,
} from '@/data';
import { formatDate } from '@/lib/format';
import { activityRow } from '@/lib/supplies/activity';
import { batchExpiryText, batchStatus } from '@/lib/supplies/status';
import { batchName, isWholeUnit, quantityText, unitText } from '@/lib/supplies/labels';
import { toScreenError } from '@/lib/supplies/screen-error';
import { useSubmit } from '@/lib/supplies/use-submit';
import { INVENTORY_TABLES } from '@/lib/supplies/tables';
import { color as palette, radius, space } from '@/theme/tokens';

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
  const { busy: saving, submit: gated } = useSubmit(visible);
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
    if (qty.trim() === '') return;
    try {
      await gated(async () => {
        await data.inventory.restock({
          itemId: item.id,
          quantity: qty.trim(),
          batchLabel: label.trim() === '' ? null : label.trim(),
          expiresOn: expiresOn ?? null,
          confirmExpired: expired,
        });
        toast.show(`${typedQuantityText(qty.trim(), item)} added`);
        close();
      });
    } catch (e) {
      const shown = sheetError(e);
      if (shown.fields.expiresOn === EXPIRED_RESTOCK_MESSAGE && !expired) {
        setMustConfirm(true);
        delete shown.fields.expiresOn;
      }
      setError(shown);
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
  const { busy: saving, submit: gated } = useSubmit(visible);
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
    try {
      await gated(async () => {
        await data.inventory.archive({ id: item.id, version: item.version });
        toast.show('Item archived');
        close();
      });
    } catch (e) {
      const shown = sheetError(e);
      setMessage(shown.message ?? shown.fields.id ?? Object.values(shown.fields)[0]);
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

/**
 * Figma: Use. IN-03-APP: from one usable batch, or earliest expiry first by default; never from
 * expired stock. A prescription carries its own pet, so it is sent without one.
 */
export function UseSheet({
  visible,
  item,
  onClose,
}: {
  visible: boolean;
  item: InventoryItemDetail;
  onClose: () => void;
}) {
  const data = useData();
  const toast = useToast();
  const whole = isWholeUnit(item.unit);
  const [count, setCount] = useState(1);
  const [typed, setTyped] = useState('');
  const [batchId, setBatchId] = useState<string | undefined>();
  const [petId, setPetId] = useState<string | undefined>();
  const [prescriptionId, setPrescriptionId] = useState<string | undefined>();
  const { busy: saving, submit: gated } = useSubmit(visible);
  const [error, setError] = useState<SheetError>(NO_ERROR);
  const usable = item.batches.filter((b) => b.status !== 'EXPIRED' && b.remainingQuantity > 0);
  const pets = item.pets.filter((p) => !p.archived);
  const quantity = whole ? String(count) : typed.trim();

  const close = () => {
    setCount(1);
    setTyped('');
    setBatchId(undefined);
    setPetId(undefined);
    setPrescriptionId(undefined);
    setError(NO_ERROR);
    onClose();
  };

  const submit = async () => {
    if (quantity === '') return;
    try {
      await gated(async () => {
        await data.inventory.use({
          itemId: item.id,
          quantity,
          ...(batchId ? { batchId } : {}),
          ...(prescriptionId ? { prescriptionId } : petId ? { petId } : {}),
        });
        toast.show(`${typedQuantityText(quantity, item)} recorded as used`);
        close();
      });
    } catch (e) {
      setError(sheetError(e));
    }
  };

  return (
    <BottomSheet visible={visible} title="Record use" onClose={close}>
      {error.message ? <Banner tone="danger" title="Not recorded" body={error.message} /> : null}
      {whole ? (
        <View style={styles.qtyRow}>
          <AppText variant="label" style={styles.grow}>
            Quantity
          </AppText>
          <Stepper
            value={count}
            onChange={setCount}
            unit={unitText(item.unit, count)}
            min={1}
            max={9999}
            label="Quantity"
          />
        </View>
      ) : (
        <Field
          label="Quantity"
          value={typed}
          onChangeText={setTyped}
          placeholder="0"
          suffix={unitText(item.unit, Number(typed) || 2)}
          keyboardType="decimal-pad"
        />
      )}
      {error.fields.quantity ? (
        <AppText variant="caption" color={palette.text.danger}>
          {error.fields.quantity}
        </AppText>
      ) : null}
      <FieldGroup
        label="From batch"
        helper={`${quantityText(item.usableQuantity, item.unit)} usable in total.`}
        error={error.fields.batchId}
      >
        <SelectRow
          title="Earliest expiry first"
          subtitle="Takes from the batch that expires soonest"
          selected={batchId === undefined}
          onPress={() => setBatchId(undefined)}
        />
        {usable.map((b) => (
          <SelectRow
            key={b.id}
            title={batchName(b.batchLabel)}
            subtitle={`${quantityText(b.remainingQuantity, item.unit)} usable · ${batchExpiryText(b)}`}
            selected={b.id === batchId}
            onPress={() => setBatchId(b.id)}
          />
        ))}
      </FieldGroup>
      {pets.length && !prescriptionId ? (
        <FieldGroup label="For (optional)" error={error.fields.petId}>
          <WrapRow>
            {pets.map((p) => (
              <PetPill
                key={p.id}
                name={p.name}
                selected={p.id === petId}
                onPress={() => setPetId(p.id === petId ? undefined : p.id)}
              />
            ))}
          </WrapRow>
        </FieldGroup>
      ) : null}
      {item.prescriptions.length ? (
        <FieldGroup label="Prescription (optional)" error={error.fields.prescriptionId}>
          {item.prescriptions.map((rx) => (
            <SelectRow
              key={rx.id}
              title={rx.medicationName}
              subtitle={rx.petName}
              selected={rx.id === prescriptionId}
              onPress={() => setPrescriptionId(rx.id === prescriptionId ? undefined : rx.id)}
            />
          ))}
        </FieldGroup>
      ) : null}
      <Button
        label="Record use"
        block
        loading={saving}
        disabled={quantity === '' || saving}
        onPress={() => void submit()}
      />
    </BottomSheet>
  );
}

/**
 * Figma: Dispose or adjust. IN-03-APP: one batch, with a reason. Dispose takes from a batch with
 * stock (expired included); Adjust also reaches emptied batches (`includeEmptyBatches`).
 */
export function DisposeAdjustSheet({
  visible,
  item,
  mode,
  onModeChange,
  onClose,
}: {
  visible: boolean;
  item: InventoryItemDetail;
  mode: 'dispose' | 'adjust';
  onModeChange: (mode: 'dispose' | 'adjust') => void;
  onClose: () => void;
}) {
  const data = useData();
  const toast = useToast();
  const whole = isWholeUnit(item.unit);
  const all = useLiveQuery(
    INVENTORY_TABLES,
    async (d) =>
      visible && mode === 'adjust'
        ? (await d.inventory.get(item.id, { includeEmptyBatches: true })).batches
        : null,
    [item.id, visible, mode],
  );
  const candidates: StockBatch[] =
    mode === 'adjust'
      ? (all.data ?? item.batches)
      : item.batches.filter((b) => b.remainingQuantity > 0);
  const [batchId, setBatchId] = useState<string | undefined>();
  const [count, setCount] = useState(1);
  const [typed, setTyped] = useState('');
  const [reason, setReason] = useState('');
  const { busy: saving, submit: gated } = useSubmit(visible);
  const [error, setError] = useState<SheetError>(NO_ERROR);
  const fallback =
    mode === 'dispose'
      ? (candidates.find((b) => b.status === 'EXPIRED') ?? candidates[0])
      : candidates[0];
  const batch = candidates.find((b) => b.id === batchId) ?? fallback;
  const amount = whole ? String(count) : typed.trim();
  const ready = batch !== undefined && amount !== '' && amount !== '0' && reason.trim() !== '';

  const reset = () => {
    setBatchId(undefined);
    setCount(1);
    setTyped('');
    setReason('');
    setError(NO_ERROR);
  };
  const close = () => {
    reset();
    onClose();
  };

  const submit = async () => {
    if (!ready || batch === undefined) return;
    try {
      await gated(async () => {
        if (mode === 'dispose') {
          await data.inventory.dispose({
            itemId: item.id,
            batchId: batch.id,
            quantity: amount,
            reason: reason.trim(),
          });
          toast.show(`${typedQuantityText(amount, item)} disposed`);
        } else {
          await data.inventory.adjust({
            itemId: item.id,
            batchId: batch.id,
            change: amount,
            reason: reason.trim(),
          });
          toast.show('Adjustment saved');
        }
        close();
      });
    } catch (e) {
      setError(sheetError(e));
    }
  };

  const amountError = mode === 'dispose' ? error.fields.quantity : error.fields.change;

  return (
    <BottomSheet visible={visible} title="Dispose or adjust" onClose={close}>
      <SegmentedControl
        segments={[
          { value: 'dispose', label: 'Dispose' },
          { value: 'adjust', label: 'Adjust' },
        ]}
        value={mode}
        onChange={(m) => {
          reset();
          onModeChange(m);
        }}
        accessibilityLabel="Dispose or adjust"
      />
      {error.message ? <Banner tone="danger" title="Not saved" body={error.message} /> : null}
      {candidates.length > 1 ? (
        <FieldGroup label="Batch" error={error.fields.batchId}>
          {candidates.map((b) => (
            <SelectRow
              key={b.id}
              title={batchName(b.batchLabel)}
              subtitle={
                b.remainingQuantity > 0
                  ? `${quantityText(b.remainingQuantity, item.unit)} · ${batchExpiryText(b)}`
                  : `0 left · ${batchExpiryText(b)}`
              }
              selected={b.id === batch?.id}
              onPress={() => setBatchId(b.id)}
            />
          ))}
        </FieldGroup>
      ) : null}
      {batch ? (
        <FieldGroup label="Batch quantities">
          <View style={styles.batchCard}>
            <View style={styles.grow}>
              <AppText variant="titleS">{batchName(batch.batchLabel)}</AppText>
              <AppText variant="caption" color={palette.text.secondary}>
                {batch.remainingQuantity > 0
                  ? quantityText(batch.remainingQuantity, item.unit)
                  : '0 left'}{' '}
                · {batchStatus(batch) === 'expired' ? 'expired' : batchExpiryText(batch)}
              </AppText>
            </View>
            {whole ? (
              <Stepper
                value={count}
                onChange={setCount}
                unit={unitText(item.unit, count)}
                min={mode === 'adjust' ? -Math.floor(batch.remainingQuantity) : 1}
                signed={mode === 'adjust'}
                label={mode === 'adjust' ? 'Adjustment' : 'Quantity to dispose'}
              />
            ) : (
              <Field
                label={mode === 'adjust' ? 'Change (±)' : 'Quantity'}
                value={typed}
                onChangeText={setTyped}
                placeholder={mode === 'adjust' ? '-2 or +1.5' : '0'}
                suffix={unitText(item.unit, 2)}
                keyboardType="numbers-and-punctuation"
                style={styles.narrow}
              />
            )}
          </View>
          {amountError ? (
            <AppText variant="caption" color={palette.text.danger}>
              {amountError}
            </AppText>
          ) : null}
        </FieldGroup>
      ) : null}
      <Textarea
        label="Reason"
        value={reason}
        onChangeText={setReason}
        placeholder={
          mode === 'dispose' ? 'e.g. Expired on 31 Oct' : 'e.g. Found an extra pack in the drawer'
        }
        maxLength={500}
        error={error.fields.reason}
      />
      <Button
        label={mode === 'dispose' ? 'Dispose' : 'Save adjustment'}
        variant={mode === 'dispose' ? 'destructive' : 'primary'}
        block
        loading={saving}
        disabled={!ready || saving}
        onPress={() => void submit()}
      />
    </BottomSheet>
  );
}

/** Figma: Reverse. IN-03-APP: undoes one entry once, as a new linked entry. */
export function ReverseSheet({
  visible,
  item,
  entry,
  zone,
  onAdjustInstead,
  onClose,
}: {
  visible: boolean;
  item: InventoryItem;
  entry: StockActivityEntry | null;
  /** The owner's zone, for the entry's time. */
  zone: string;
  onAdjustInstead: () => void;
  onClose: () => void;
}) {
  const data = useData();
  const toast = useToast();
  const { busy: saving, submit: gated } = useSubmit(visible);
  const [message, setMessage] = useState<string | undefined>();
  if (entry === null) return null;
  const row = activityRow(entry, item.unit, zone);
  const blocked = message === REVERSAL_BLOCKED_MESSAGE;

  const close = () => {
    setMessage(undefined);
    onClose();
  };

  const reverse = async () => {
    try {
      await gated(async () => {
        await data.inventory.reverse({ itemId: item.id, transactionId: entry.id });
        toast.show('Entry reversed');
        close();
      });
    } catch (e) {
      const shown = sheetError(e);
      setMessage(shown.message ?? Object.values(shown.fields)[0]);
    }
  };

  const abs = quantityText(Math.abs(entry.quantity), item.unit);
  return (
    <BottomSheet
      visible={visible}
      title={blocked ? 'Can’t reverse this entry' : 'Reverse this entry?'}
      onClose={close}
    >
      <Card padded="ledger">
        <LedgerRow type={row.type} detail={row.detail} quantity={row.quantity} />
      </Card>
      {message ? <Banner tone={blocked ? 'warning' : 'danger'} body={message} /> : null}
      {blocked ? (
        <>
          <Button
            label="Adjust instead"
            icon="sliders"
            variant="secondary"
            block
            onPress={() => {
              setMessage(undefined);
              onAdjustInstead();
            }}
          />
          <Button label="Close" variant="ghost" block onPress={close} />
        </>
      ) : (
        <>
          <AppText variant="bodyM" color={palette.text.secondary}>
            {entry.quantity < 0 ? `Adds ${abs} back` : `Removes ${abs}`} as a new “Reversed” entry.
            The original stays in the ledger.
          </AppText>
          <Button
            label="Reverse entry"
            icon="rotate-ccw"
            block
            loading={saving}
            disabled={saving}
            onPress={() => void reverse()}
          />
          <Button label="Cancel" variant="ghost" block onPress={close} />
        </>
      )}
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  grow: { flex: 1, gap: 2 },
  qtyRow: { flexDirection: 'row', alignItems: 'center', gap: space[3] },
  narrow: { width: 150 },
  batchCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space[3],
    paddingVertical: space[3],
    paddingHorizontal: space[3] + 2,
    borderRadius: radius.lg,
    backgroundColor: palette.bg.surface,
  },
});
