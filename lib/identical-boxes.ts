/**
 * "All boxes identical → print labels" (2026-09-22).
 *
 * Some products print ONE barcode on every carton, and for those the name,
 * weight and expiry are the same on every carton too. The scanner dedupes on
 * the barcode, so only one such carton could ever be booked — and on the way
 * out N boxes sharing a code cannot be told apart.
 *
 * The worker (never the system — nothing is inferred from a barcode's shape)
 * captures ONE carton, taps the action on its row, confirms weight / dates
 * and types the count. The server mints N unique barcodes in `carton_labels`
 * (28 + YYMMDD + 8 digits, a GS1 internal prefix), the worker prints and
 * sticks them, and THIS helper turns the sample row into N ordinary scan
 * rows. They travel to the completion route like any scanned box, so the bot
 * books one box_inventory row per minted barcode and an outbound photo of a
 * printed sticker finds exactly that row.
 */

import type { CartonLabel, MultiPalletBoxScan } from '@/types';
import { isMintedLabelBarcode } from './label-batches';
import { isNoBarcodeId } from './no-barcode';
import { barcodeCarriesWeight } from './barcode-weight';
import { weightSourceOf, copyWeightTyped, weightChanged, type WeightSource } from './weight-source';
import { WEIGHT_RATIO_LIMIT } from './weight-sanity';
import type { CopyNoteChoice } from './copy-note-weight';

/**
 * May "All boxes identical" be offered on this row (its row actions, the
 * Scanning-now card, the single-item question's "print a label for each
 * carton")? Only on a captured row with a real supplier barcode that is not
 * itself minted and not still in OCR (`provisionalPrefix`: the page's
 * `MANUAL-` placeholder).
 *
 * A doubted weight does not hide it (2026-10-19: that pushed David onto 20
 * one-carton "Different carton?" saves) — the form shows the doubt.
 *
 * A barcode that carries the carton's own weight (Glatt 25-digit, 31-digit
 * catch-weight — lib/barcode-weight.ts) does: such a carton is never
 * identical to another, and copying it books its weight on cartons that weigh
 * something else (28/10: a Glatt fillet carton whose code did not read got
 * another carton's 13.59 kg). An unreadable one goes through the label photo /
 * manual capture instead.
 *
 * `noSerial` (scanner flag `identical_no_serial`, 04/11): nor on a short
 * carton serial (isShortCartonSerial) — a per-carton number is one carton,
 * never N. Off (the default), the answer is exactly as before.
 */
export function identicalAllowed(
  box: { barcode: string; ocr_status?: string; minted?: boolean },
  provisionalPrefix = 'MANUAL-',
  opts: { noSerial?: boolean } = {},
): boolean {
  const code = box.barcode || '';
  return box.ocr_status !== 'processing' && !box.minted
    && !code.startsWith(provisionalPrefix) && !isNoBarcodeId(code)
    && !barcodeCarriesWeight(code)
    && !(opts.noSerial && isShortCartonSerial(code));
}

/**
 * A short carton serial: 6–11 digits and nothing else. The camera refuses
 * any read under 12 digits (lib/carton-barcode.ts classifyRead), so a row
 * keyed this short got there only as a carton's own running number — a
 * Wall Dan serial the camera booked (CAMERA_SERIAL_RE), a label photo
 * confirmed (labelConfirmsShortCode, `photo_digits`) or the edit panel took
 * as typed. The same 6–11 rule lib/scan-notice.ts canOfferDifferentCarton
 * uses for "a re-read IS that carton".
 */
export function isShortCartonSerial(code: string): boolean {
  return /^\d{6,11}$/.test((code || '').trim());
}

/** What the confirmation form settles for the whole batch. */
export interface IdenticalForm {
  weight: number;
  /** ISO `YYYY-MM-DD` like every scan row ('' when unknown) — see lib/expiry.ts. */
  expiry: string;
  production_date: string;
  /**
   * The worker saw this weight on screen and saved it (the identical /
   * "Different carton?" form, New carton): every row of the batch is then
   * confirmed by that one decision and the weight check (lib/weight-sanity.ts)
   * never flags them one by one. Absent on a save that showed no weight —
   * the one-tap twin — where only an already-confirmed sample carries over.
   */
  weight_confirmed?: boolean;
  /**
   * The product the worker picked when the carton's code and its read name
   * pointed at two invoice lines (the form's "which product?"). Absent: the
   * sample's own names.
   */
  item?: { item_code: string; item_name_hebrew: string; item_name_english: string };
  /**
   * copy_note_weight_check (15/11, IN264207398): the worker's answer when the
   * save was held because its weight is off the note's per-carton weight
   * (lib/copy-note-weight.ts). Absent: not asked (switch off, or no gap).
   */
  note_choice?: CopyNoteChoice;
  /** He booked the note's per-carton weight (`note_choice` 'note'): weight_source 'note_avg'. */
  weight_from_note?: boolean;
}

export interface MintedLabelRef {
  barcode: string;
  batch_id: string;
}

/**
 * The product-level key sent as each row's `sku`: the first 13 digits of the
 * supplier barcode (the GS1 item prefix), so the N minted rows still group
 * under the product for per-SKU queries. A provisional `MANUAL-…` id has no
 * digits and yields ''.
 *
 * The bot stores it as `box_inventory.box_sku` only while the
 * `box_sku_item_code` switch (scanner_flags, read by the bot) is off. On, the
 * bot stores the item code of the pallet item the carton is booked under
 * (`pallet_items.item_code`, NULL when none: client QA 29/11) and this `sku`
 * only feeds its GTIN cross-check (`carton_gtin`). Do not change what is sent
 * here to fix box_sku: that check reads it.
 */
export function sourceSku(barcode: string): string {
  // A provisional id (`MANUAL-…`, `NOBC-…`) is not a barcode at all.
  if (!/^\d/.test((barcode || '').trim())) return '';
  const digits = barcode.replace(/\D/g, '');
  return digits.length >= 13 ? digits.slice(0, 13) : digits;
}

type SampleRow = MultiPalletBoxScan & {
  image_data?: string;
  needs_review?: boolean;
  barcode_filled?: unknown;
  minted?: boolean;
  label_batch_id?: string;
  source_barcode?: string;
  weight_suspect?: unknown;
  weight_checked?: boolean;
};

/**
 * One row per minted label. Every row carries the product identity of the
 * sample and the form's weight/dates; the sticker photo (`image_data`) stays
 * on the first row only (it is the same picture N times over, and it is
 * large), while the uploaded `image_url` is kept on all of them so each
 * box_inventory row still points at the sticker it was booked from.
 *
 * `source_barcode` keeps the full supplier code the batch stands in for (`sku`
 * holds only its first 13 digits). The page keeps that code in its dedup set
 * while any row standing in for it is still on the list (`releasedSources`).
 */
export type MintedRow<T> = T & {
  minted: true; label_batch_id: string; source_barcode: string;
  weight_copied_from: WeightSource; weight_typed?: boolean;
};

export function expandIdenticalBoxes<T extends SampleRow>(
  sample: T,
  labels: MintedLabelRef[],
  form: IdenticalForm,
): MintedRow<T>[] {
  const sku = sourceSku(sample.barcode);
  const now = new Date().toISOString();
  const copiedFrom = weightSourceOf(sample);
  return labels.map((label, i) => ({
    ...sample,
    barcode: label.barcode,
    sku,
    weight: form.weight,
    expiry: form.expiry,
    production_date: form.production_date,
    scanned_at: now,
    image_data: i === 0 ? sample.image_data : undefined,
    needs_review: undefined,
    // The form's weight and dates are the worker's, never a barcode reading.
    barcode_filled: undefined,
    // The weight check (lib/weight-sanity.ts) judges each new row afresh,
    // unless the worker settled the weight: in the form that showed it
    // (2026-10-19: 20 kebab labels saved at 8 kg each came out flagged, and
    // were saved one by one with nothing changed), or on the sample already.
    weight_suspect: undefined,
    weight_checked: form.weight_confirmed || (sample.weight_checked && form.weight === sample.weight) ? true : undefined,
    minted: true as const,
    label_batch_id: label.batch_id,
    source_barcode: sample.barcode,
    // Where the copied weight came from (lib/weight-source.ts, 04/11): the
    // sample's own source, and whether the form changed it (its barcode's
    // own weight, the one-tap twin's figure, is not a change).
    weight_copied_from: copiedFrom,
    // The note's weight, picked in the note question (15/11): not typed, and
    // never a sample's earlier note pick carried onto a weight of its own.
    weight_from_note: form.weight_from_note ? true : undefined,
    weight_typed: (!form.weight_from_note && copyWeightTyped(form.weight, sample)) || undefined,
  }));
}

/**
 * identical_source_weight (11/11, Asher Shahar IN26014927): on the
 * "Different carton?" save the worker typed 10 kg for 80 identical cartons;
 * the 79 copies got 10 kg, but the source carton kept its label reading,
 * 2.5 kg (the inner bag's label), and the line booked 792.5 kg, not 800.
 *
 * True when the form's weight should become the source carton's own: the
 * worker confirmed the weight on screen (`weight_confirmed`), the source's
 * weight is the label OCR's reading as read (not its barcode's, not typed,
 * not a copy — lib/weight-source.ts 'label_ocr') and the worker never
 * reviewed it (`weight_checked`: he saved it in the edit panel), and the form
 * weight differs from it — and either the form saves more than one carton
 * (`saved`, the labels it mints: he gave one weight for a batch the source
 * is one of, 79 on IN26014927), or the reading is implausible beside the
 * typed figure (lib/weight-sanity.ts WEIGHT_RATIO_LIMIT, 2.5 vs 10). One
 * more carton at a weight near the source's is a different carton weighing
 * its own (review, 11/11): the source keeps its reading.
 */
export function sourceTakesFormWeight(
  source: Parameters<typeof weightSourceOf>[0] & { weight_checked?: boolean },
  form: Pick<IdenticalForm, 'weight' | 'weight_confirmed'>,
  saved: number,
): boolean {
  if (!form.weight_confirmed || !(form.weight > 0)) return false;
  if (source.weight_checked || weightSourceOf(source) !== 'label_ocr') return false;
  const read = Number(source.weight);
  if (!weightChanged(form.weight, read)) return false;
  return saved > 1 || form.weight > read * WEIGHT_RATIO_LIMIT || form.weight * WEIGHT_RATIO_LIMIT < read;
}

/**
 * The list with the source carton (by barcode) at the form's weight, marked
 * as the edit panel marks a weight the worker typed: `weight_typed`,
 * `weight_checked`, no doubt left. Every other row, and the source when
 * sourceTakesFormWeight says no, is the same object.
 */
export function applyFormWeightToSource<R extends Parameters<typeof weightSourceOf>[0] & {
  weight_checked?: boolean; weight_suspect?: unknown;
}>(rows: ReadonlyArray<R>, sourceBarcode: string, form: Pick<IdenticalForm, 'weight' | 'weight_confirmed'>, saved: number): R[] {
  return rows.map((r) => (r.barcode === sourceBarcode && sourceTakesFormWeight(r, form, saved)
    ? { ...r, weight: form.weight, weight_typed: true, weight_checked: true, weight_suspect: undefined }
    : r));
}

/**
 * copy_note_weight_check (15/11, IN264207398): after the note question the
 * "Different carton?" source carton takes the weight the worker settled on
 * — the note's, or one he typed — so pallet 1 does not keep its 10.5 kg
 * reading among 59 cartons at 10. His answer is the latest word on the
 * item's weight, so a reading he saved earlier in the edit panel takes it
 * too. Never a carton whose own barcode gives its weight, never a units
 * carton, never on "keep" (the weight is the source's own).
 */
export function sourceTakesNoteChoice(
  source: Parameters<typeof weightSourceOf>[0],
  form: Pick<IdenticalForm, 'weight' | 'note_choice'>,
): boolean {
  if (form.note_choice !== 'note' && form.note_choice !== 'type') return false;
  if (!(form.weight > 0) || !weightChanged(form.weight, Number(source.weight))) return false;
  const src = weightSourceOf(source);
  return src !== 'label_barcode' && src !== 'units';
}

/**
 * The list with the source carton at the answered weight: the note's
 * (`weight_from_note`, weight_source 'note_avg') or typed (`weight_typed`),
 * checked, no doubt left. Every other row, and the source when
 * sourceTakesNoteChoice says no, is the same object.
 */
export function applyNoteChoiceToSource<R extends Parameters<typeof weightSourceOf>[0] & {
  weight_checked?: boolean; weight_suspect?: unknown; weight_from_note?: boolean;
}>(rows: ReadonlyArray<R>, sourceBarcode: string, form: Pick<IdenticalForm, 'weight' | 'note_choice' | 'weight_from_note'>): R[] {
  return rows.map((r) => {
    if (r.barcode !== sourceBarcode || !sourceTakesNoteChoice(r, form)) return r;
    return form.weight_from_note
      ? { ...r, weight: form.weight, weight_from_note: true, weight_typed: undefined, weight_checked: true, weight_suspect: undefined }
      : { ...r, weight: form.weight, weight_from_note: undefined, weight_typed: true, weight_checked: true, weight_suspect: undefined };
  });
}

/** The fields the dedup bookkeeping below reads off a list row. */
type ListedRow = { barcode: string; source_barcode?: string; twin?: boolean };

/**
 * Every code a list's rows hold in the page's dedup set: each row's own
 * barcode, plus the supplier code a minted row stands in for. Used to refill
 * the set from the browser cache after a reload, so a re-read of the sample
 * carton is still caught exactly as it was before the reload.
 *
 * A one-tap twin ("Another carton, same label") is a carton of its own, not a
 * stand-in: it never holds the supplier code. Only the original row does, so
 * a list restored after the original was deleted lets that carton be scanned
 * again, exactly as the live page did before the reload.
 */
export function dedupCodes(rows: ReadonlyArray<ListedRow>): string[] {
  const out = new Set<string>();
  for (const r of rows) {
    if (r.barcode) out.add(r.barcode);
    if (r.source_barcode && !r.twin) out.add(r.source_barcode);
  }
  return [...out];
}

/** True while some row on the list is, or stands in for, this supplier code
 *  (a twin row does not stand in for it — see dedupCodes). */
export function sourceStillListed(rows: ReadonlyArray<ListedRow>, source: string): boolean {
  return rows.some((r) => r.barcode === source || (!r.twin && r.source_barcode === source));
}

/**
 * The supplier codes to take out of the dedup set when the rows in `gone`
 * leave this list: those of a deleted minted row that no row left behind is,
 * or stands in for. Deleting every row of an identical batch one by one then
 * frees the sample carton for a fresh scan, exactly like deleting the batch
 * in Labels does; deleting only some of them keeps it blocked.
 */
export function releasedSources(rows: ReadonlyArray<ListedRow>, gone: ReadonlySet<string>): string[] {
  const remaining = rows.filter((r) => !gone.has(r.barcode));
  const out = new Set<string>();
  for (const r of rows) {
    if (!gone.has(r.barcode) || !r.source_barcode) continue;
    if (!sourceStillListed(remaining, r.source_barcode)) out.add(r.source_barcode);
  }
  return [...out];
}

// ─── Saving the labels: one path for the form and the one-tap twin ───

/** What one "identical" label save asks for. */
export interface IdenticalLabelRequest {
  /** The supplier code the labels stand in for. */
  sourceBarcode: string;
  /** Pallet the batch is minted on; 0 = the loose pile. */
  palletNumber: number;
  itemCode?: string | null;
  itemNameHebrew?: string | null;
  itemNameEnglish?: string | null;
  weightKg: number;
  quantity: number;
  /** ISO `YYYY-MM-DD`, '' when unknown. */
  productionDate?: string | null;
  expiryDate?: string | null;
  /**
   * Default `identical`. "Change count" growing a New carton group saves
   * more New carton labels (no supplier code) the same way.
   */
  origin?: 'identical' | 'new_carton';
}

/**
 * The body fields of POST /api/carton-labels for an `identical` batch — the
 * exact shape IdenticalBoxesForm has always sent. Also the key
 * `batchIdForPayload` hashes, so it must stay a plain, stable object.
 */
export function identicalLabelPayload(req: IdenticalLabelRequest) {
  return {
    origin: req.origin ?? ('identical' as const),
    source_barcode: req.sourceBarcode,
    pallet_number: req.palletNumber,
    item_code: req.itemCode || null,
    item_name_hebrew: req.itemNameHebrew || null,
    item_name_english: req.itemNameEnglish || null,
    weight_kg: req.weightKg,
    quantity: req.quantity,
    production_date: req.productionDate || null,
    expiry_date: req.expiryDate || null,
    print_barcode: true,
  };
}

export type IdenticalLabelPayload = ReturnType<typeof identicalLabelPayload>;

export type SaveLabelsResult =
  | { ok: true; labels: CartonLabel[] }
  | { ok: false; reason: 'session' | 'failed' };

/**
 * Save an identical batch: mints `quantity` unique `28…` labels in
 * carton_labels (unprinted). Never throws — a network error is `failed`.
 * `batchId` makes a retry of the same save idempotent server-side.
 */
export async function postIdenticalLabels(
  token: string,
  batchId: string,
  payload: IdenticalLabelPayload,
  fetchFn: typeof fetch = fetch,
): Promise<SaveLabelsResult> {
  try {
    const res = await fetchFn('/api/carton-labels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, batch_id: batchId, ...payload }),
    });
    if (res.status === 401) return { ok: false, reason: 'session' };
    const data = await res.json();
    const labels: CartonLabel[] = Array.isArray(data?.labels) ? data.labels : [];
    if (!data?.success || labels.length === 0) return { ok: false, reason: 'failed' };
    return { ok: true, labels };
  } catch {
    return { ok: false, reason: 'failed' };
  }
}

// ─── Q5: a New carton counted at its saved weight ───

/**
 * Q5 (client, 2026-10-13): a New carton saved on pallet-verify is counted at
 * once — through the same expansion as an identical batch — at the weight
 * the worker typed, before its label is printed. This is the sample row and
 * form `expandIdenticalBoxes` turns into one row per saved label. Null when
 * there is nothing to count: no label, or a label with no positive weight
 * (the bot books no box without a weight, so such a carton must not look
 * counted). One save = one form, so every label of the batch shares it.
 *
 * `noteChoice` (copy_note_weight_check, 19/11): the worker's answer when New
 * carton held the save against the note (lib/copy-note-weight.ts
 * creatorNoteSaveStep). 'note' marks the rows `weight_from_note`, weight
 * source 'note_avg', as the copy form's answer does. Absent: the form as before.
 */
export function newCartonBatch(
  labels: ReadonlyArray<Pick<CartonLabel, 'barcode' | 'batch_id' | 'weight_kg' | 'expiry_date' | 'production_date' | 'item_name_hebrew' | 'item_name_english'>>,
  noteChoice?: CopyNoteChoice,
): { sample: MultiPalletBoxScan; refs: MintedLabelRef[]; form: IdenticalForm } | null {
  if (labels.length === 0) return null;
  if (labels.some((l) => !(Number(l.weight_kg) > 0))) return null;
  const first = labels[0];
  return {
    sample: {
      // No supplier code: the carton has only the warehouse label.
      barcode: '',
      sku: '',
      item_name: first.item_name_english || '',
      item_name_hebrew: first.item_name_hebrew || '',
      weight: Number(first.weight_kg),
      expiry: first.expiry_date || '',
      production_date: first.production_date || '',
      scanned_at: new Date().toISOString(),
    },
    refs: labels.map((l) => ({ barcode: l.barcode, batch_id: l.batch_id })),
    form: {
      weight: Number(first.weight_kg),
      expiry: first.expiry_date || '',
      production_date: first.production_date || '',
      // The worker typed this weight in New carton.
      weight_confirmed: true,
      ...(noteChoice ? { note_choice: noteChoice } : {}),
      ...(noteChoice === 'note' ? { weight_from_note: true } : {}),
    },
  };
}

/**
 * The rows `expandIdenticalBoxes` made for a New carton batch, as such: the
 * SKU is the label's own 13-digit prefix (what scanning the printed label
 * has always booked), no supplier code is stood in for, and `new_carton`
 * marks the row for the "label not printed" badge.
 */
export function asNewCartonRows<T extends { barcode: string; source_barcode?: string }>(
  rows: T[],
): Array<T & { new_carton: true }> {
  return rows.map((r) => ({
    ...r,
    sku: r.barcode.slice(0, 13),
    source_barcode: undefined,
    new_carton: true as const,
  }));
}

/**
 * The identical / "Different carton?" form asks for the TOTAL (19/10).
 *
 * It used to ask "how many MORE cartons carry this label". On IN264191356
 * David typed the invoice's 20 kebab cartons into it: 20 labels were saved
 * on top of the counted carton, 21 in all. Now he types how many there are
 * in total and the form shows what will happen ("19 will be added · 1
 * already on the list"); `listed` = the cartons of this kind already on the
 * list that stay on it. What is saved is the difference — never below 0,
 * and Save waits for at least 1.
 */
export function labelsToSave(total: number, listed: number): number {
  const t = Math.floor(Number(total) || 0);
  const l = Math.max(0, Math.floor(Number(listed) || 0));
  return Math.max(0, t - l);
}

/** A row's product code: the supplier code's first 13 digits — a minted row
 *  carries the code it stands in for; our own `28…` labels carry none. */
function supplierSku(row: { barcode: string; source_barcode?: string; minted?: boolean }): string {
  const code = row.minted ? row.source_barcode || '' : row.barcode;
  const sku = sourceSku(code);
  return sku.length === 13 && !isMintedLabelBarcode(code) ? sku : '';
}

/**
 * Soft check before "All boxes identical" / "Different carton?" copies a
 * carton: do the other cartons with this NAME on the list carry one product
 * code, and is this carton's own code a different one? Then the name may
 * belong to a neighbouring sticker (IN264191356: a meatball carton read as
 * 'קבב' (kebab) beside 7290004456856 kebab cartons, its own code
 * 2000097200258) — the form says so and lets him go on. Returns the others'
 * code, or null.
 */
export function groupSkuMismatch<T extends { barcode: string; source_barcode?: string; minted?: boolean }>(
  sample: T,
  rows: ReadonlyArray<T>,
  keyOf: (r: T) => string,
): string | null {
  const own = supplierSku(sample);
  if (!own) return null;
  const key = keyOf(sample);
  const others = new Set<string>();
  for (const r of rows) {
    if (r.barcode === sample.barcode || keyOf(r) !== key) continue;
    const sku = supplierSku(r);
    if (sku) others.add(sku);
  }
  if (others.size !== 1) return null;
  const [other] = [...others];
  return other === own ? null : other;
}
