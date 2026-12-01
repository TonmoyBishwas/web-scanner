/**
 * Runtime switches for scanner features (27/10): `public.scanner_flags`, one
 * row per flag — `enabled_all`, or a list of chat ids it is on for. Read by
 * the session GET (app/api/multi-pallet-session/route.ts), which hands the
 * page `features: { units_mode, camera_short_serial, … }`; flipping a row needs
 * no redeploy.
 *
 * A missing table, a missing row or any DB error is OFF: a feature behind a
 * flag must never switch on because the flag could not be read. The two
 * label switches (`carton_labels`, `lpn_labels`) are the exception: they
 * HIDE today's screens, so for them unreadable is ON = as today
 * (`defaultOnFlagFor`).
 *
 * Server only (the service-role client): the page sees `features` alone.
 */
import { supabase } from './supabase';
import { SHORT_SERIAL_SUPPLIER_VATS } from './carton-barcode';

export interface ScannerFlagRow {
  enabled_all?: unknown;
  chat_ids?: unknown;
}

/** On for everyone, or for this chat id; off for anything unreadable. */
export function flagEnabledFor(row: ScannerFlagRow | null | undefined, chatId: string | number | null | undefined): boolean {
  if (!row) return false;
  if (row.enabled_all === true) return true;
  const chat = String(chatId ?? '').trim();
  if (!chat || !Array.isArray(row.chat_ids)) return false;
  return row.chat_ids.some((c) => String(c ?? '').trim() === chat);
}

/**
 * One flag's row, cached for `ttlMs` per server instance: the session GET is
 * polled, and a flag flip may take that long to reach a running page. A
 * failed load is cached as "no row" (off) for the same time.
 */
export function cachedFlagRow(
  load: () => Promise<ScannerFlagRow | null>,
  ttlMs = 30_000,
  now: () => number = () => Date.now(),
): () => Promise<ScannerFlagRow | null> {
  let cached: { row: ScannerFlagRow | null; at: number } | null = null;
  return async () => {
    if (cached && now() - cached.at < ttlMs) return cached.row;
    let row: ScannerFlagRow | null = null;
    try {
      row = await load();
    } catch {
      row = null;
    }
    cached = { row, at: now() };
    return row;
  };
}

/**
 * Units-carton mode (lib/units-cartons.ts). One cache for the session GET,
 * which tells the page, and POST /api/carton-labels, which refuses a units
 * save while the flag is off for the session's chat.
 */
export const unitsModeRow = cachedFlagRow(async () => {
  const { data, error } = await supabase
    .from('scanner_flags')
    .select('enabled_all, chat_ids')
    .eq('flag', 'units_mode')
    .maybeSingle();
  if (error) return null;
  return (data as ScannerFlagRow | null) ?? null;
});

/** Units mode for this chat; off when the flag cannot be read. */
export async function unitsModeOn(chatId: string | number | null | undefined): Promise<boolean> {
  return flagEnabledFor(await unitsModeRow(), chatId);
}

/** One flag's row by name, cached like `unitsModeRow`; a DB error is no row (off). */
function flagRow(flag: string) {
  return cachedFlagRow(async () => {
    const { data, error } = await supabase
      .from('scanner_flags')
      .select('enabled_all, chat_ids')
      .eq('flag', flag)
      .maybeSingle();
    if (error) return null;
    return (data as ScannerFlagRow | null) ?? null;
  });
}

/**
 * The receive form's redesign (28/10): compact line cards and the
 * one-item-at-a-time expiry walk. Read by the form page (first render) and
 * its poll (GET /api/receipt-form/{id} → `features.receive_redesign`).
 */
export const receiveRedesignRow = flagRow('receive_redesign');

/** The receive redesign for this chat; off when the flag cannot be read, never a throw. */
export async function receiveRedesignOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return flagEnabledFor(await receiveRedesignRow(), chatId);
  } catch {
    return false;
  }
}

/**
 * The camera books a short carton serial (item 1, 04/11): Wall Dan's 6-digit
 * running numbers, read by the camera, are booked like any full barcode —
 * no photo tap — on a short-serial supplier's receipt only
 * (lib/carton-barcode.ts SHORT_SERIAL_SUPPLIER_VATS, cameraSerialAccepted).
 * A missing row is OFF; the page then refuses the read as today.
 */
export const cameraShortSerialRow = flagRow('camera_short_serial');

/**
 * The flag row AND the receipt's supplier VAT, with the VAT cached per
 * receipt for `vatTtlMs`. Only a found, non-null VAT is cached: a miss, a
 * null or a failed lookup is asked again next time, so a VAT written after
 * the first look does not hold the feature off. Any throw is off.
 */
export function shortSerialGate(
  row: () => Promise<ScannerFlagRow | null>,
  lookupVat: (receiptId: string) => Promise<string | null>,
  vats: readonly string[],
  vatTtlMs = 10 * 60_000,
  now: () => number = () => Date.now(),
): (chatId: string | number | null | undefined, receiptId: string | null | undefined) => Promise<boolean> {
  const cache = new Map<string, { vat: string; at: number }>();
  return async (chatId, receiptId) => {
    try {
      const receipt = String(receiptId ?? '').trim();
      if (!receipt) return false;
      if (!flagEnabledFor(await row(), chatId)) return false;
      const hit = cache.get(receipt);
      let vat: string | null;
      if (hit && now() - hit.at < vatTtlMs) {
        vat = hit.vat;
      } else {
        const raw = await lookupVat(receipt);
        vat = raw == null ? null : String(raw).trim() || null;
        if (vat) cache.set(receipt, { vat, at: now() });
        else cache.delete(receipt);
      }
      return !!vat && vats.includes(vat);
    } catch {
      return false;
    }
  };
}

/** The receipt's deliveries.supplier_vat; null on a miss or any error. */
async function receiptSupplierVat(receiptId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('deliveries')
    .select('supplier_vat')
    .eq('id', receiptId)
    .maybeSingle();
  if (error || !data) return null;
  const vat = (data as { supplier_vat?: unknown }).supplier_vat;
  return vat == null ? null : String(vat);
}

/** Camera short serials for this chat on this receipt; off when anything cannot be read. */
export const cameraShortSerialOn = shortSerialGate(
  cameraShortSerialRow,
  receiptSupplierVat,
  SHORT_SERIAL_SUPPLIER_VATS,
);

/**
 * Manual capture review (04/11, client: "stop creating cartons with MANUAL
 * barcodes until fixed"): a photo capture whose printed digits were not read
 * stays held for review instead of being booked as NOBC- (lib/no-barcode.ts
 * unreadDigitsOutcome), and no booking goes out with a MANUAL- placeholder
 * (provisionalAtBooking). A missing row is OFF.
 */
export const manualCaptureReviewRow = flagRow('manual_capture_review');

/** Manual capture review for this chat; off when the flag cannot be read, never a throw. */
export async function manualCaptureReviewOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return flagEnabledFor(await manualCaptureReviewRow(), chatId);
  } catch {
    return false;
  }
}

/**
 * Manual capture target hint (04/11, Well Done 48745): a photo tapped within
 * a moment of the camera reading a short carton serial asks the label reader
 * for THAT label only (lib/manual-target.ts), and a reply naming another
 * number is held for review instead of booked or dropped as a duplicate.
 * A missing row is OFF; the capture then goes out exactly as before.
 */
export const manualTargetHintRow = flagRow('manual_target_hint');

/** The manual target hint for this chat; off when the flag cannot be read, never a throw. */
export async function manualTargetHintOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return flagEnabledFor(await manualTargetHintRow(), chatId);
  } catch {
    return false;
  }
}

/**
 * Typed digits one short of a code on the list (04/11, Baladi 200009700258
 * for 2000097200258): the edit panel takes the one code they fit
 * (lib/typed-near-match.ts) into the existing "already on the list"
 * question instead of refusing. A missing row is OFF.
 */
export const typedNearMatchRow = flagRow('typed_near_match');

/** Typed near match for this chat; off when the flag cannot be read, never a throw. */
export async function typedNearMatchOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return flagEnabledFor(await typedNearMatchRow(), chatId);
  } catch {
    return false;
  }
}

/**
 * The single-item question after "Done scanning?" (04/11, Glatt ground
 * turkey: the label prints no net weight). "Done scanning?" no longer
 * closes the question for the pallet, and an edit-panel save may raise it
 * (lib/uniform-candidate.ts uniformAfterEditAllowed). A missing row is OFF.
 */
export const uniformAfterCountRow = flagRow('uniform_after_count');

/** Uniform-after-count for this chat; off when the flag cannot be read, never a throw. */
export async function uniformAfterCountOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return flagEnabledFor(await uniformAfterCountRow(), chatId);
  } catch {
    return false;
  }
}

/**
 * "All boxes identical" never on a short carton serial (04/11): a Wall Dan
 * 6-digit running number (camera, photo digits or typed) is ONE carton, so
 * copying it to N cartons books N cartons under one carton's number
 * (lib/identical-boxes.ts identicalAllowed `noSerial`). A missing row is OFF;
 * the action is then offered exactly as before.
 */
export const identicalNoSerialRow = flagRow('identical_no_serial');

/** identical_no_serial for this chat; off when the flag cannot be read, never a throw. */
export async function identicalNoSerialOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return flagEnabledFor(await identicalNoSerialRow(), chatId);
  } catch {
    return false;
  }
}

/**
 * A label read that never came back (04/11): the page shows the existing
 * palletVerify.networkError once per outage (lib/ocr-network-notice.ts),
 * where today it only traces ocr_network_failed. A missing row is OFF; the
 * failed read is then silent on screen as before.
 */
export const ocrNetworkNoticeRow = flagRow('ocr_network_notice');

/** ocr_network_notice for this chat; off when the flag cannot be read, never a throw. */
export async function ocrNetworkNoticeOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return flagEnabledFor(await ocrNetworkNoticeRow(), chatId);
  } catch {
    return false;
  }
}

/**
 * No hand-made carton codes (Mevaser 05/11, decisions 2 and 5): the edit
 * panel offers no "create barcode", a carton whose barcode cannot be read is
 * booked with no barcode at all (box_inventory.barcode NULL — pending, never
 * a MANUAL- or NOBC- marker; lib/no-hand-codes.ts), and a carton with a real
 * barcode but no weight goes to the weight field, not to Delete / New carton.
 * A missing row is OFF; everything then behaves exactly as before.
 */
export const noHandCodesRow = flagRow('no_hand_codes');

/** no_hand_codes for this chat; off when the flag cannot be read, never a throw. */
export async function noHandCodesOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return flagEnabledFor(await noHandCodesRow(), chatId);
  } catch {
    return false;
  }
}

/**
 * A Glatt carton's own item code decides its invoice line (11/11, MB Glatt
 * 261064790): the 5-digit item code a Glatt 25-digit code carries is
 * compared with the lines' short codes (lib/invoice-match.ts
 * matchGlattItemCode), where today only 12+ digit codes are. Read by the
 * session GET (`features.glatt_code_match`) and the pallet completion route.
 * A missing row is OFF; lines are then matched exactly as before.
 */
export const glattCodeMatchRow = flagRow('glatt_code_match');

/** glatt_code_match for this chat; off when the flag cannot be read, never a throw. */
export async function glattCodeMatchOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return flagEnabledFor(await glattCodeMatchRow(), chatId);
  } catch {
    return false;
  }
}

/**
 * "Different carton?" / identical save keeps the source carton's weight in
 * step (11/11, Asher Shahar IN26014927): when the worker saves a weight in
 * the form other than the source carton's label-OCR reading, for a batch or
 * over an implausible reading he never reviewed, the source carton takes
 * that weight too, as typed (lib/identical-boxes.ts sourceTakesFormWeight).
 * A missing row is OFF; the source keeps its reading as before.
 */
export const identicalSourceWeightRow = flagRow('identical_source_weight');

/** identical_source_weight for this chat; off when the flag cannot be read, never a throw. */
export async function identicalSourceWeightOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return flagEnabledFor(await identicalSourceWeightRow(), chatId);
  } catch {
    return false;
  }
}

/**
 * A weight 3x off its item's median is doubted even when a name states it
 * in kg (12/11, Asher Shahar IN26014927 / IN26014515: the peas carton's
 * inner-bag label, 2.5 kg, beside 10 kg cartons; lib/weight-sanity.ts
 * findWeightSuspects `ratioOverKgName`). The ratio doubt then holds the
 * confirm until the worker opens the carton (lib/failed-read.ts
 * isOpenRatioDoubt). A missing row is OFF; the check is then exactly as before.
 *
 * A partial safeguard, not the fix (review 12/11): the doubt's text
 * (palletVerify.weightSuspectRatio) says a sticker reading the same weight
 * means it is right, and the inner bag's sticker does say 2.5 kg, so Save in
 * the edit panel with nothing changed settles it at 2.5 (lib/weight-check.test.ts).
 * Not on for this case until Mevaser settles that wording; if it goes on
 * before, turn identical_source_weight on with it (that writes the typed
 * 10 kg onto the source carton without the text).
 */
export const weightRatioOverKgNameRow = flagRow('weight_ratio_over_kg_name');

/** weight_ratio_over_kg_name for this chat; off when the flag cannot be read, never a throw. */
export async function weightRatioOverKgNameOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return flagEnabledFor(await weightRatioOverKgNameRow(), chatId);
  } catch {
    return false;
  }
}

/**
 * The copy form checks the weight against the note (15/11, Baladi
 * IN264207398): a "Different carton?" / identical save that would copy a
 * weight off the note's per-carton weight onto 2+ cartons (by more than 3%,
 * 2 kg or more in all) waits for the worker to book the note's weight, keep
 * the weight shown or type one, and the "Different carton?" source carton
 * takes the weight he settled on (lib/copy-note-weight.ts). Its texts are
 * PROPOSED (text freeze). A missing row is OFF; the save is exactly as before.
 */
export const copyNoteWeightCheckRow = flagRow('copy_note_weight_check');

/** copy_note_weight_check for this chat; off when the flag cannot be read, never a throw. */
export async function copyNoteWeightCheckOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return flagEnabledFor(await copyNoteWeightCheckRow(), chatId);
  } catch {
    return false;
  }
}

/**
 * A finger on a list too short to show a carton row raises the bottom sheet
 * to tall (16/11, David, Baladi IN264208817: the list at mid was a ~25px
 * strip on his phone and he scrolled it blind; lib/sheet-list-rise.ts). No
 * new text. A missing row is OFF; the sheet moves only by its handle, as today.
 */
export const sheetListRiseRow = flagRow('sheet_list_rise');

/** sheet_list_rise for this chat; off when the flag cannot be read, never a throw. */
export async function sheetListRiseOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return flagEnabledFor(await sheetListRiseRow(), chatId);
  } catch {
    return false;
  }
}

/**
 * A photo capture the label reader found no digits on is decoded by the
 * edge-to-edge Code 128 reader before it is booked NOBC- (18/11, Well Done
 * 48971: the same sticker's serial, read later by the camera, counted the
 * carton twice). Exactly one serial the camera would accept → booked under
 * it; else NOBC- as today (lib/nobc-photo-decode.ts). No new text. A missing
 * row is OFF; the photo is then never decoded.
 */
export const nobcPhotoDecodeRow = flagRow('nobc_photo_decode');

/** nobc_photo_decode for this chat; off when the flag cannot be read, never a throw. */
export async function nobcPhotoDecodeOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return flagEnabledFor(await nobcPhotoDecodeRow(), chatId);
  } catch {
    return false;
  }
}

/**
 * New carton opens its expiry on the expiry of the item's cartons already on
 * the list (18/11, Well Done 48936; lib/creator-expiry.ts): the most common,
 * on a tie the last scanned. Never the weight. No new text. A missing row is
 * OFF; the expiry then opens blank as today.
 */
export const creatorExpiryPrefillRow = flagRow('creator_expiry_prefill');

/** creator_expiry_prefill for this chat; off when the flag cannot be read, never a throw. */
export async function creatorExpiryPrefillOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return flagEnabledFor(await creatorExpiryPrefillRow(), chatId);
  } catch {
    return false;
  }
}

/**
 * On a one-line meat note, a carton whose label name matches no line goes to
 * that line, held for review, unless it is a really different product
 * (01/12, IN264215915; lib/single-line-absorb.ts). No new text. A missing
 * row is OFF; such a carton then opens an item of its own as today.
 */
export const singleLineAbsorbRow = flagRow('single_line_absorb');

/** single_line_absorb for this chat; off when the flag cannot be read, never a throw. */
export async function singleLineAbsorbOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return flagEnabledFor(await singleLineAbsorbRow(), chatId);
  } catch {
    return false;
  }
}

/**
 * A DEFAULT-ON switch for this chat (lib/label-switches.ts): no row, an
 * unreadable row or a failed read is ON — today's behaviour — so a switch
 * that hides something can never hide it because the flag could not be read.
 * A row is on for everyone (`enabled_all`) or for its listed chats only.
 */
export function defaultOnFlagFor(
  row: ScannerFlagRow | null | undefined,
  chatId: string | number | null | undefined,
): boolean {
  if (!row) return true;
  return flagEnabledFor(row, chatId);
}

/**
 * Carton labels (Mevaser 04/11 + 05/11): the warehouse's own carton-label
 * wording, save-labels buttons, Labels chip and "create a barcode for this
 * carton". DEFAULT-ON: a missing row is as today. Insert a row that is not
 * on for a chat to switch it off there.
 */
export const cartonLabelsRow = flagRow('carton_labels');

/** Carton labels for this chat; on (as today) when the flag cannot be read, never a throw. */
export async function cartonLabelsOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return defaultOnFlagFor(await cartonLabelsRow(), chatId);
  } catch {
    return true;
  }
}

/**
 * LPN pallet labels (Mevaser 05/11, a separate switch): the Pallets screen's
 * "Open sticker". DEFAULT-ON like `carton_labels`. The LPN itself, its
 * sticker page and the bot's sticker message are not behind it.
 */
export const lpnLabelsRow = flagRow('lpn_labels');

/** LPN labels for this chat; on (as today) when the flag cannot be read, never a throw. */
export async function lpnLabelsOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return defaultOnFlagFor(await lpnLabelsRow(), chatId);
  } catch {
    return true;
  }
}

/**
 * No per-carton delete (Mevaser 05/11): the rows lose their Delete action;
 * the top bar's Delete chip (select, then delete selected) stays the one
 * way. An ordinary flag: a missing row is OFF.
 */
export const topBarDeleteOnlyRow = flagRow('top_bar_delete_only');

/** top_bar_delete_only for this chat; off when the flag cannot be read, never a throw. */
export async function topBarDeleteOnlyOn(chatId: string | number | null | undefined): Promise<boolean> {
  try {
    return flagEnabledFor(await topBarDeleteOnlyRow(), chatId);
  } catch {
    return false;
  }
}

/**
 * The non-meat receive form v3 (Claude Design, approved by Mevaser 01/11;
 * lib/receive-v3.ts, docs/RECEIVE_FORM_V3.md). On for a form only when BOTH
 * hold: the row 'receive_form_v3' is on for the form's chat, and the form's
 * delivery supplier VAT (deliveries.supplier_vat) is listed in
 * RECEIVE_FORM_V3_SUPPLIER_VATS. A missing row, a missing table or any DB
 * error is OFF. v3 wins over 'receive_redesign' when both are on.
 */
export const receiveFormV3Row = flagRow('receive_form_v3');

/** Bnei Darom (שיווק והפצה בני דרום אגש"ח בע"מ): the supplier v3 starts with. */
export const RECEIVE_FORM_V3_DEFAULT_VATS: readonly string[] = ['570052894'];

/**
 * RECEIVE_FORM_V3_SUPPLIER_VATS: comma-separated VATs, trimmed, empty entries
 * dropped; unset or empty → Bnei Darom; the single value `all` (any case) =
 * any supplier, a null VAT included.
 */
export function parseV3SupplierVats(env: string | null | undefined): readonly string[] | 'all' {
  const raw = String(env ?? '').trim();
  if (raw.toLowerCase() === 'all') return 'all';
  const vats = raw.split(',').map((v) => v.trim()).filter(Boolean);
  return vats.length ? vats : RECEIVE_FORM_V3_DEFAULT_VATS;
}

/**
 * The flag row AND the delivery's supplier VAT, the VAT cached per delivery
 * for `vatTtlMs` (only a found, non-null VAT, as shortSerialGate). With
 * `all` the VAT is not read at all. A missing delivery id, a null VAT, a
 * failed read or any throw is off (unless `all`).
 */
export function receiveFormV3Gate(
  row: () => Promise<ScannerFlagRow | null>,
  lookupVat: (deliveryId: string) => Promise<string | null>,
  vats: () => readonly string[] | 'all',
  vatTtlMs = 10 * 60_000,
  now: () => number = () => Date.now(),
): (chatId: string | number | null | undefined, deliveryId: string | null | undefined) => Promise<boolean> {
  const cache = new Map<string, { vat: string; at: number }>();
  return async (chatId, deliveryId) => {
    try {
      if (!flagEnabledFor(await row(), chatId)) return false;
      const list = vats();
      if (list === 'all') return true;
      const delivery = String(deliveryId ?? '').trim();
      if (!delivery) return false;
      const hit = cache.get(delivery);
      let vat: string | null;
      if (hit && now() - hit.at < vatTtlMs) {
        vat = hit.vat;
      } else {
        const raw = await lookupVat(delivery);
        vat = raw == null ? null : String(raw).trim() || null;
        if (vat) cache.set(delivery, { vat, at: now() });
        else cache.delete(delivery);
      }
      return !!vat && list.includes(vat);
    } catch {
      return false;
    }
  };
}

/** The receive form v3 for this chat + delivery; off when anything cannot be read, never a throw. */
export const receiveFormV3On = receiveFormV3Gate(receiveFormV3Row, receiptSupplierVat, () =>
  parseV3SupplierVats(process.env.RECEIVE_FORM_V3_SUPPLIER_VATS),
);

/**
 * The v3 gate for one form: Hebrew forms only, then receiveFormV3On. The v3
 * English texts are a translation Mevaser has not reviewed (text freeze), so
 * an English-language form keeps today's page, and its flag row is not read.
 */
export async function receiveFormV3OnForm(form: {
  chat_id: string | number | null | undefined;
  delivery_id: string | null | undefined;
  language: string | null | undefined;
}): Promise<boolean> {
  if (form.language === 'English') return false;
  return receiveFormV3On(form.chat_id, form.delivery_id).catch(() => false);
}
