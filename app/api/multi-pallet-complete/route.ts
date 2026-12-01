import { logServerEvent, errorData, postToBot } from '@/lib/server-events';
import { NextRequest, NextResponse, after } from 'next/server';
import { getRedisClient, sessionStorage } from '@/lib/redis';
import { t } from '@/lib/i18n/server';
import type { MultiPalletSession, MultiPalletBoxScan, Language } from '@/types';
import { groupKeyForBox, groupBoxesByName } from '@/lib/group-key';
import { cartonOwnCodes, matchInvoiceItem, rowCartonCodes, snapGlattByOwnCode, type InvoiceMatchOptions } from '@/lib/invoice-match';
import { parseGlattCode } from '@/lib/carton-barcode';
import { nonMeatItemKey } from '@/lib/nonmeat-key';
import { markDone, isComplete } from '@/lib/pallet-slots';
import { isSplitSession, splitStateOf, applySplitState } from '@/lib/session-mode';
import { normalizeBoxExpiries } from '@/lib/expiry';
import { findUnprintedForSession } from '@/lib/carton-labels';
import { printGate, barcodesBeingBooked, labelGateError, unprintedOnList } from '@/lib/label-gate';
import { pendingLabelsUrl } from '@/lib/label-link';
import { sessionBookedBarcodes } from '@/lib/label-batches';
import { isEmptySummaryLine } from '@/lib/pallet-lines';
import { snapNamelessByCode } from '@/lib/failed-read';
import { rawOcrWeightKg } from '@/lib/barcode-weight';
import { barcodeProvenance } from '@/lib/barcode-provenance';
import { weightSourceOf } from '@/lib/weight-source';
import { glattCodeMatchOn, noHandCodesOn } from '@/lib/scanner-flags';
import { pendingBarcodes, pendingSampleBarcode } from '@/lib/no-hand-codes';

const SESSION_TTL = 7200;
// "Same weight" means the printed weights are EXACTLY equal — a fixed-weight
// product stamps the identical kg on every box. Catch-weight boxes that look
// close (e.g. 10.090 vs 10.080 — 10 g apart) are DIFFERENT and must each be
// scanned, so there is NO grace band (changed from 0.5 kg on 2026-05-31). This
// epsilon (0.1 g — below the 1 g label resolution) only absorbs floating-point
// noise. Mirrors UNIFORM_WEIGHT_TOLERANCE in pallet-verify/page.tsx.
const UNIFORM_WEIGHT_TOLERANCE_KG = 0.0001;

function sessionKey(token: string) {
  return `pallet:multi:${token}`;
}

async function getSession(token: string): Promise<MultiPalletSession | null> {
  const redis = getRedisClient();
  const raw = await redis.get(sessionKey(token));
  if (!raw) return null;
  return typeof raw === 'string' ? JSON.parse(raw) : (raw as MultiPalletSession);
}

function generateLPN(documentNumber: string, palletNumber: number, category?: string): string {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const docShort = documentNumber.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || 'DOC';
  // Weight-based non-meat pallets get an NM- prefix so the bot's outbound
  // gateway routes them to the non-meat ledger.
  const prefix = category === 'non_meat' ? 'NM-' : '';
  return `${prefix}LPN-${date}-${docShort}-P${palletNumber}`;
}

/**
 * Classify the pallet into one of the four configurations the warehouse
 * domain recognises:
 *
 *   1. Single   — one item, all weights EXACTLY equal                 →  single
 *   2. Mix (a)  — one item, weights differ at all (even ~10 g)        →  mix
 *   3. Mix (b)  — 2+ items, varying weights per item                  →  mix
 *   4. Mix (c)  — 2+ items, each item uniform internally              →  mix
 *
 * Pre-2026-05-15 this was keyed on `box.sku` (= barcode digits), so
 * scenario (a) wrongly returned 'single' and scenario (1) sometimes
 * split into multiple SKUs when OCR misread a barcode digit. Now keyed
 * on the OCR'd Hebrew name via groupKeyForBox.
 */
function detectPalletType(
  boxes: MultiPalletBoxScan[],
  mergeMap?: Map<string, string>,
): { pallet_type: 'single' | 'mix'; uniform_weight: boolean } {
  if (boxes.length === 0) return { pallet_type: 'single', uniform_weight: true };

  const groups = groupBoxesByName(boxes, mergeMap);
  if (groups.size > 1) return { pallet_type: 'mix', uniform_weight: false };

  const [onlyGroup] = groups.values();
  const weights = onlyGroup.map((b) => b.weight).filter((w) => w > 0);
  if (weights.length < 2) return { pallet_type: 'single', uniform_weight: true };

  const range = Math.max(...weights) - Math.min(...weights);
  return range < UNIFORM_WEIGHT_TOLERANCE_KG
    ? { pallet_type: 'single', uniform_weight: true }
    : { pallet_type: 'mix', uniform_weight: false };
}

/**
 * Look up the invoice line item that matches a scanned-name group. Returns
 * the OCR'd short item_code from the invoice if found — otherwise empty
 * string. Bot's `_find_stock_batch_for_item` falls back to name-based
 * matching so an empty item_code is still safe for downstream writes.
 */
function findInvoiceItemCode(
  groupKey: string,
  sampleNameHebrew: string,
  sampleNameEnglish: string,
  invoiceItems: MultiPalletSession['ocr_data'] | undefined,
  /** glatt_code_match (11/11): the group's cartons and the match options.
   *  Absent (flag off): names only, as before. */
  glatt?: { boxes: MultiPalletBoxScan[]; opts: InvoiceMatchOptions },
): string {
  void groupKey; // grouping is name-based; kept for call-site stability
  // The page's rule (lib/invoice-match.ts matchGlattItemCode): the group's
  // own Glatt codes — none from a carton whose product the worker settled
  // (cartonOwnCodes) — then the names, never onto a line other cartons'
  // Glatt codes already are. Glatt codes only: the 12+ digit code step stays
  // off here, as before. Each carton was already put on its own code's line
  // (snapGlattByOwnCode), so a group's codes are one line's or none.
  const codes = glatt
    ? glatt.boxes.flatMap((b) => cartonOwnCodes(b)).filter((c) => parseGlattCode(c))
    : undefined;
  return matchInvoiceItem(sampleNameHebrew, sampleNameEnglish, invoiceItems, codes, glatt?.opts)?.item_code || '';
}

/**
 * Resolve which supplier invoice a scanned box/item belongs to. On a normal
 * delivery every line shares `session.document_number`; on a multi-invoice
 * delivery (two same-supplier invoices merged onto one physical pallet) each
 * invoice line carries its own `document_number`, so a box that name-matches
 * that line gets stamped with the correct invoice. Falls back to the (single or
 * combined) session document number when nothing matches.
 */
function findInvoiceDoc(
  sampleNameHebrew: string,
  sampleNameEnglish: string,
  invoiceItems: MultiPalletSession['ocr_data'] | undefined,
  fallback: string,
): string {
  return matchInvoiceItem(sampleNameHebrew, sampleNameEnglish, invoiceItems)?.document_number || fallback;
}

/**
 * POST /api/multi-pallet-complete
 * Finalise one pallet within a multi-pallet session.
 *
 * Body:
 *   token          - session token
 *   scanned_boxes  - array of MultiPalletBoxScan
 *   box_count      - total box count declared by worker (used for uniform single)
 *   uniform_groups - optional per-NAME-KEY overrides where one or more items
 *                    are uniform-weight. Worker scans 2 sample boxes and
 *                    reports the real total_count; we trust that.
 *   merge_map      - optional Map of {originalKey → canonicalKey} representing
 *                    AI-suggested merges the worker accepted. Server applies
 *                    this when grouping so the webhook payload reflects the
 *                    worker's confirmed item set.
 */
type UniformGroupOverride = {
  // Post-2026-05-15: keyed on the normalized name (`he:...`/`en:...`).
  // Older clients may still send `sku` — accept either for graceful rollout.
  name_key?: string;
  sku?: string;
  total_count: number;
  avg_weight?: number;
};

export async function POST(request: NextRequest) {
  let traceToken = '';
  try {
    const body = await request.json();
    traceToken = typeof body?.token === 'string' ? body.token : '';
    const { token, scanned_boxes: rawScannedBoxes, box_count, uniform_groups, merge_map, nonmeat_items: rawNonmeatItems,
      manual_declared, manual_items, worker_chat_id, supplier_pallet_ref, pallet_number: clientPallet } = body as {
      token: string;
      /** The pallet the page is booking (single jobs): refused when it is no
       *  longer the session's current pallet — another tab / phone booked it. */
      pallet_number?: number;
      /** The supplier's shipping-pallet label the worker scanned (MEV-10). */
      supplier_pallet_ref?: string;
      scanned_boxes: MultiPalletBoxScan[];
      box_count: number;
      uniform_groups?: UniformGroupOverride[];
      merge_map?: Record<string, string>;
      // Weight-based non-meat (Type A): one entry per invoice item scanned on
      // this pallet. Totals are computed server-side from session.ocr_data.
      nonmeat_items?: Array<{
        item_key: string;
        box_count: number;
        sample_barcode?: string;
        /** Read off the ONE sample carton the worker scanned for this item. */
        expiry_date?: string;
        supplier_batch?: string;
      }>;
      // Meat damaged-sticker mode: worker declared per-item box counts instead
      // of scanning every box. Totals use the invoice per-box weight.
      manual_declared?: boolean;
      manual_items?: Array<{ item_key: string; box_count: number; sample_barcode?: string }>;
      // Split jobs: which worker is finishing this pallet. Ignored on single
      // sessions (the cursor's owner is always session.chat_id there).
      worker_chat_id?: string;
    };

    // Every expiry goes to the bot as ISO. A row from an older client, or one
    // restored from a browser cache written before the fix, can still carry
    // DD/MM/YYYY — which the bot stored as box_expiry NULL (lib/expiry.ts).
    let scanned_boxes = Array.isArray(rawScannedBoxes)
      ? normalizeBoxExpiries(rawScannedBoxes)
      : rawScannedBoxes;
    let nonmeat_items = rawNonmeatItems;

    if (!token) {
      return NextResponse.json({ success: false, error: t(undefined, 'errors.missingToken') }, { status: 400 });
    }

    let errorResult: { status: number; body: Record<string, unknown> } | null = null;
    let okResult: Record<string, unknown> | null = null;

    // Lock the session for the full read-modify-write so concurrent
    // pallet-completes can't clobber `current_pallet` / `completed_pallets`.
    await sessionStorage.withLock(token, async () => {
    const session = await getSession(token);
    if (!session) {
      errorResult = { status: 404, body: { success: false, error: t(undefined, 'errors.sessionNotFound') } };
      return;
    }
    const lang = session.language as Language | undefined;
    if (session.status === 'completed') {
      errorResult = { status: 400, body: { success: false, code: 'session_completed', error: t(lang, 'errors.sessionAlreadyCompleted') } };
      return;
    }

    // no_hand_codes (05/11): a carton with no readable barcode is booked
    // with none — '' here, box_inventory.barcode NULL — never as a MANUAL-
    // placeholder or a NOBC- marker; a Type A sample captured by photo
    // likewise (lib/no-hand-codes.ts). One row in, one row out: counts,
    // samples and declared totals are untouched. Flag off: as sent.
    const noHandCodes = await noHandCodesOn(session.chat_id);
    if (noHandCodes) {
      if (Array.isArray(scanned_boxes)) scanned_boxes = pendingBarcodes(scanned_boxes);
      nonmeat_items = nonmeat_items?.map((ni) => ({ ...ni, sample_barcode: pendingSampleBarcode(ni.sample_barcode) }));
    }

    // Split jobs: the worker is finishing the slot they claimed, which is not
    // a global cursor — two workers hold two different slots at once. Single
    // jobs keep the cursor exactly as before.
    const split = isSplitSession(session);
    const workerChatId = split ? String(worker_chat_id ?? '') : session.chat_id;
    const claimedSlot = split
      ? (session.pallets ?? []).find(
          (p) => p.owner === workerChatId && p.status === 'claimed',
        )
      : undefined;
    if (split && !claimedSlot) {
      errorResult = { status: 409, body: { success: false, error: 'no_claimed_pallet' } };
      return;
    }
    const palletNumber = split ? claimedSlot!.n : session.current_pallet;
    if (!split && clientPallet !== undefined && clientPallet !== null
      && Number(clientPallet) !== session.current_pallet) {
      errorResult = {
        status: 409,
        body: { success: false, error: 'pallet_already_completed', current_pallet: session.current_pallet },
      };
      return;
    }

    // ── Print gate: no LPN while saved labels are unprinted ──────────────────
    // An unprinted label blocks when its carton is on THIS pallet's list, or
    // when it is a New carton label anywhere in the session (lib/label-gate.ts).
    // Checked here, inside the lock and before all three paths (non-meat,
    // damaged-sticker, scan-every-box), so nothing is written, the cursor does
    // not move and no bot webhook fires — and with no webhook, the last pallet
    // cannot close the delivery or start the Priority push. The page shows its
    // amber "Print N labels first" for this code, never the raw string.
    const unprintedLabels = await findUnprintedForSession(token);
    const beingBooked = barcodesBeingBooked({ scanned_boxes, nonmeat_items, manual_items });
    // LABEL_PRINT_GATE off (the default since 2026-10-15) → never blocks:
    // the unprinted cartons are booked label_printed:false just below.
    const labelGate = printGate(unprintedLabels, beingBooked, sessionBookedBarcodes(session));
    if (labelGate.count > 0) {
      errorResult = { status: 409, body: labelGateError(labelGate) };
      return;
    }
    // Q5: New carton rows booked before their label was printed. Each such
    // box goes to the bot with `label_printed: false` (the key is absent on
    // every other box), and the payload carries `unprinted_labels` = how many.
    const unprintedBooked = unprintedOnList(unprintedLabels, beingBooked);
    const labelPrintedFlag = (barcode: string): { label_printed?: false } =>
      unprintedBooked.has((barcode || '').trim()) ? { label_printed: false } : {};
    // The signed "print later" page for this note (lib/label-link.ts) — in
    // every answer, and to the bot with the unprinted count so its message
    // can carry the same link. Null when LPN_SECRET is not set.
    const labelsUrl = pendingLabelsUrl(
      process.env.NEXT_PUBLIC_APP_URL || request.nextUrl.origin,
      session.document_number,
    );

    // ── Weight-based non-meat (Type A): invoice-authoritative math ──────────
    // The worker scanned one box per item on this pallet; the total for each
    // item is invoice unit-weight × the per-pallet carton count. We never trust
    // scanned weights here — everything comes from session.ocr_data.
    if (session.category === 'non_meat') {
      const nmLpn = generateLPN(session.document_number, palletNumber, 'non_meat');
      const byKey = new Map<string, MultiPalletSession['ocr_data'][number]>();
      for (const line of session.ocr_data || []) byKey.set(nonMeatItemKey(line), line);

      const items = (nonmeat_items || [])
        .map((ni) => {
          const line = byKey.get(ni.item_key);
          const cartons = Math.max(0, Math.floor(Number(ni.box_count) || 0));
          if (!line || cartons <= 0) return null;
          // A units line (lib/units-cartons.ts): quantity_kg holds its units,
          // so this is units per carton and the total is in the line's own
          // unit — what the bot credits it with. Zeroing it would book a
          // false shortfall; pinned in multi-pallet-complete-route.test.ts.
          const unit =
            line.unit_weight_kg && line.unit_weight_kg > 0
              ? line.unit_weight_kg
              : line.box_count && line.quantity_kg
                ? line.quantity_kg / line.box_count
                : 0;
          const unitRounded = Math.round(unit * 1000) / 1000;
          return {
            item_code: line.item_code || '',
            item_name: line.item_name_english || '',
            item_name_english: line.item_name_english || '',
            item_name_hebrew: line.item_name_hebrew || '',
            name_key: ni.item_key,
            box_count: cartons,
            calculated_total_weight: Math.round(unit * cartons * 1000) / 1000,
            ocr_box_weight: unitRounded,
            uniform_weight: true,
            sample_barcode: ni.sample_barcode || '',
            // Every carton of a weight-type non-meat item is identical, so the
            // sample sticker's dates speak for the whole lot. Before 2026-09
            // the non-meat ledger had no shelf-life data at all.
            expiry_date: ni.expiry_date || '',
            supplier_batch: ni.supplier_batch || '',
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      if (items.length === 0) {
        errorResult = { status: 400, body: { success: false, error: t(lang, 'errors.serverError') } };
        return;
      }

      const nmScannedBoxes = items.map((it) => ({
        barcode: it.sample_barcode,
        sku: '',
        weight: it.ocr_box_weight,
        expiry: it.expiry_date,
        item_name: it.item_name,
        item_name_hebrew: it.item_name_hebrew,
        supplier_batch: it.supplier_batch,
      }));

      const nmPayload: Record<string, unknown> = {
        token: session.token,
        chat_id: session.chat_id,
        pallet_number: palletNumber,
        lpn: nmLpn,
        category: 'non_meat',
        nonmeat_meta: session.nonmeat_meta ?? null,
        scale_weight: 0,
        document_number: session.document_number,
        verified_scan_count: items.length,
        scanned_boxes: nmScannedBoxes,
      };
      if (items.length > 1) {
        nmPayload.pallet_type = 'mix';
        nmPayload.items = items;
      } else {
        const only = items[0];
        nmPayload.pallet_type = 'single';
        nmPayload.item_code = only.item_code;
        nmPayload.item_name = only.item_name;
        nmPayload.item_name_hebrew = only.item_name_hebrew;
        nmPayload.box_count = only.box_count;
        nmPayload.ocr_box_weight = only.ocr_box_weight;
        nmPayload.calculated_total_weight = only.calculated_total_weight;
        nmPayload.expiry_date = only.expiry_date;
        nmPayload.supplier_batch = only.supplier_batch;
      }

      // Accumulate committed cartons per item so a later pallet pre-fills the
      // correct remaining and never double-counts a split item.
      const committed: Record<string, number> = { ...(session.nonmeat_committed || {}) };
      for (const it of items) committed[it.name_key] = (committed[it.name_key] || 0) + it.box_count;

      const totalCartons = items.reduce((s, it) => s + it.box_count, 0);
      const nmNextPallet = palletNumber + 1;
      const nmAllDone = nmNextPallet > session.pallet_count; // loose is 0 for Type A

      const nmUpdated: MultiPalletSession = {
        ...session,
        current_pallet: nmNextPallet,
        status: nmAllDone ? 'completed' : 'active',
        nonmeat_committed: committed,
        completed_pallets: [
          ...session.completed_pallets,
          {
            pallet_number: palletNumber,
            lpn: nmLpn,
            pallet_type: items.length > 1 ? 'mix' : 'single',
            box_count: totalCartons,
          },
        ],
      };
      const redisNm = getRedisClient();
      await redisNm.set(sessionKey(token), JSON.stringify(nmUpdated), { ex: SESSION_TTL });

      const botUrl = process.env.TELEGRAM_BOT_WEBHOOK_URL;
      if (botUrl) {
        // after(): Vercel keeps the function alive until the bot has the
        // call. A bare fire-and-forget fetch could be cut off when the
        // response returned — and the last pallet's call is the one that
        // closes the delivery and starts the Priority push. Registered only
        // AFTER the session write above succeeded: Next runs an after()
        // callback even when the handler fails afterwards, so registering it
        // first booked the pallet in the bot while the session cursor never
        // moved — and the worker's retry booked the same boxes again.
        const botBody = JSON.stringify(nmPayload); // serialized now, sent after the response
        after(() =>
          postToBot(token, `${botUrl}/webhook/pallet-complete`, botBody, { route: 'multi-pallet-complete', branch: 'non_meat', pallet: palletNumber })
            .catch((err) => console.error('[multi-pallet-complete] Bot webhook (non_meat) failed:', err)),
        );
      }

      const nmAppUrl = process.env.NEXT_PUBLIC_APP_URL || request.nextUrl.origin;
      okResult = {
        success: true,
        lpn: nmLpn,
        lpn_url: `${nmAppUrl}/pallet/${nmLpn}`,
        labels_url: labelsUrl,
        pallet_number: palletNumber,
        next_pallet: nmAllDone ? null : nmNextPallet,
        all_done: nmAllDone,
      };
      return;
    }

    // ── Meat damaged-sticker mode: worker DECLARED per-item box counts ──────
    // Stickers were unreadable, so instead of scanning every box the worker
    // entered how many boxes of each invoice item are on this pallet. Totals
    // use the invoice per-box weight (quantity_kg / box_count) — no per-box
    // scan is required, so the pallet can always complete. The bot writes the
    // meat ledger but marks the lines unverified (sticker_damaged=true).
    if (manual_declared) {
      const mLpn = generateLPN(session.document_number, palletNumber); // meat prefix
      const byKey = new Map<string, MultiPalletSession['ocr_data'][number]>();
      for (const line of session.ocr_data || []) byKey.set(nonMeatItemKey(line), line);

      const items = (manual_items || [])
        .map((mi) => {
          const line = byKey.get(mi.item_key);
          const cartons = Math.max(0, Math.floor(Number(mi.box_count) || 0));
          if (!line || cartons <= 0) return null;
          // A units line: units per carton, total in the line's own unit (see
          // the non-meat branch above). Units cartons are counted one by one
          // only in the loose pile; this declared path keeps the note's ratio.
          const unit = line.box_count && line.quantity_kg ? line.quantity_kg / line.box_count : 0;
          const unitRounded = Math.round(unit * 1000) / 1000;
          return {
            item_code: line.item_code || '',
            item_name: line.item_name_english || '',
            item_name_english: line.item_name_english || '',
            item_name_hebrew: line.item_name_hebrew || '',
            name_key: mi.item_key,
            box_count: cartons,
            calculated_total_weight: Math.round(unit * cartons * 1000) / 1000,
            ocr_box_weight: unitRounded,
            uniform_weight: true,
            sticker_damaged: true,
            sample_barcode: mi.sample_barcode || '',
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      if (items.length === 0) {
        errorResult = { status: 400, body: { success: false, error: t(lang, 'errors.serverError') } };
        return;
      }

      // Only items with a scanned sample box become traceable box_inventory rows.
      const mScannedBoxes = items
        .filter((it) => it.sample_barcode)
        .map((it) => ({
          barcode: it.sample_barcode,
          sku: '',
          name_key: it.name_key,
          weight: it.ocr_box_weight,
          expiry: '',
          item_name: it.item_name,
          item_name_hebrew: it.item_name_hebrew,
          // The note's per-carton average, not this sample's label (04/11).
          weight_source: 'note_avg' as const,
        }));

      const mPayload: Record<string, unknown> = {
        token: session.token,
        chat_id: session.chat_id,
        pallet_number: palletNumber,
        lpn: mLpn,
        category: 'meat',
        manual_declared: true,
        pallet_type: items.length > 1 ? 'mix' : 'single',
        scale_weight: 0,
        document_number: session.document_number,
        verified_scan_count: mScannedBoxes.length,
        items,
        scanned_boxes: mScannedBoxes,
      };

      // Accumulate declared boxes per item so a later pallet pre-fills the
      // correct remaining and never double-counts a split item.
      const committed: Record<string, number> = { ...(session.meat_committed || {}) };
      for (const it of items) committed[it.name_key] = (committed[it.name_key] || 0) + it.box_count;

      const totalBoxes = items.reduce((s, it) => s + it.box_count, 0);

      // Advance session: split jobs mark the claimed slot done instead of
      // touching current_pallet — a split session can reach this branch too
      // (unreadable stickers, declared counts). Single jobs keep advancing
      // the cursor exactly as before.
      const mNextPallet = palletNumber + 1;
      const mAllPalletsDone = mNextPallet > session.pallet_count;

      const mCompletedEntry = {
        pallet_number: palletNumber,
        lpn: mLpn,
        pallet_type: items.length > 1 ? 'mix' : 'single',
        box_count: totalBoxes,
        // Who declared this pallet's counts. Drives the per-worker close-out
        // the bot sends at finalization.
        worker_chat_id: workerChatId,
      };

      let mUpdated: MultiPalletSession;
      let mIsFinal: boolean;

      if (split) {
        const marked = markDone(splitStateOf(session), palletNumber, mLpn, totalBoxes);
        if (!marked.ok) {
          errorResult = { status: 409, body: { success: false, error: marked.reason } };
          return;
        }
        mUpdated = {
          ...applySplitState(session, marked.state),
          meat_committed: committed,
          completed_pallets: [...session.completed_pallets, mCompletedEntry],
        };
        mIsFinal = isComplete(marked.state);
        if (mIsFinal) mUpdated.status = 'completed';
      } else {
        // Same completion rule this branch has always had: every pallet
        // declared AND no loose boxes declared on this delivery. The original
        // code wrote `status: mFullyDone ? 'completed' : 'active'` here;
        // dropping it would silently stop this branch from ever completing a
        // single-scanner delivery — the same omission Step 2 had to guard
        // against in the plain meat branch.
        mIsFinal = mAllPalletsDone && session.loose_box_count === 0;
        mUpdated = {
          ...session,
          current_pallet: mNextPallet,
          meat_committed: committed,
          completed_pallets: [...session.completed_pallets, mCompletedEntry],
          status: mIsFinal ? 'completed' : 'active',
        };
      }

      mPayload.worker_chat_id = workerChatId;
      mPayload.owner_chat_id = session.owner_chat_id ?? session.chat_id;
      mPayload.is_final = mIsFinal;
      mPayload.all_completed_pallets = mIsFinal ? mUpdated.completed_pallets : undefined;
      // Everyone on the job, so the bot can send each of them their own
      // close-out at finalization without a second lookup.
      mPayload.roster_chat_ids = mIsFinal ? (session.roster ?? []).map((r) => r.chat_id) : undefined;

      const redisM = getRedisClient();
      await redisM.set(sessionKey(token), JSON.stringify(mUpdated), { ex: SESSION_TTL });

      const botUrl = process.env.TELEGRAM_BOT_WEBHOOK_URL;
      if (botUrl) {
        // after(): see the non-meat branch — the call must not be lost, and
        // it is registered only once the session write above succeeded.
        const botBody = JSON.stringify(mPayload); // serialized now, sent after the response
        after(() =>
          postToBot(token, `${botUrl}/webhook/pallet-complete`, botBody, { route: 'multi-pallet-complete', branch: 'manual', pallet: palletNumber })
            .catch((err) => console.error('[multi-pallet-complete] Bot webhook (manual) failed:', err)),
        );
      }

      const mAppUrl = process.env.NEXT_PUBLIC_APP_URL || request.nextUrl.origin;
      // Split sessions: next_pallet/all_done are cursor-derived and meaningless
      // per-worker (the worker who closes the highest-numbered slot isn't
      // necessarily the one who finishes the delivery). isFinal is already the
      // right answer; the job screen decides what a split worker does next.
      okResult = {
        success: true,
        lpn: mLpn,
        lpn_url: `${mAppUrl}/pallet/${mLpn}`,
        labels_url: labelsUrl,
        pallet_number: palletNumber,
        next_pallet: split ? null : (mAllPalletsDone ? null : mNextPallet),
        all_done: split ? mIsFinal : mAllPalletsDone,
      };
      return;
    }

    const lpn = generateLPN(session.document_number, palletNumber, session.category);

    // A row with no name whose own code is exactly one invoice line's item
    // code takes that line's names before anything is grouped (S03, 23/10:
    // a carton whose label read failed was booked nameless, SCN-11 dropped
    // its group, and the bot attached it to no line — lib/failed-read.ts).
    // The page now holds such a row; this covers any path that still sends
    // one (the soft force-confirm, a page cached before the fix).
    // glatt_code_match (11/11): a Glatt carton's own item code names its
    // line, here as on the page (lib/invoice-match.ts). The codes the
    // fallback must not land on: this pallet's cartons and the session's
    // booked ones. Off: undefined, every match exactly as before.
    const glattMatch: InvoiceMatchOptions | undefined = (await glattCodeMatchOn(session.chat_id))
      ? { glattCodeMatch: true, sessionCodes: [...sessionBookedBarcodes(session), ...rowCartonCodes(scanned_boxes)] }
      : undefined;
    const snap = snapNamelessByCode(scanned_boxes, session.ocr_data, glattMatch);
    if (snap.snapped.length) {
      console.warn(`[multi-pallet-complete] named ${snap.snapped.length} nameless box(es) by code on ${session.document_number} P${palletNumber}: ${snap.snapped.join(', ')}`);
      scanned_boxes = snap.boxes;
    }
    // glatt_code_match: each carton by its own code before grouping, never
    // the group's pooled codes (review 11/11). Off: nothing changes.
    const glattSnap = snapGlattByOwnCode(scanned_boxes, session.ocr_data, glattMatch);
    if (glattSnap.snapped.length) {
      console.warn(`[multi-pallet-complete] renamed ${glattSnap.snapped.length} Glatt box(es) by own code on ${session.document_number} P${palletNumber}: ${glattSnap.snapped.join(', ')}`);
      scanned_boxes = glattSnap.boxes;
    }

    // Worker-accepted AI merges (originalKey → canonicalKey).
    const mergeMap = new Map<string, string>(Object.entries(merge_map ?? {}));

    const { pallet_type, uniform_weight } = detectPalletType(scanned_boxes, mergeMap);

    // Build webhook payload — same contract as existing /webhook/pallet-complete
    let webhookPayload: Record<string, unknown>;

    if (pallet_type === 'mix') {
      // Group boxes by the OCR'd Hebrew name (with the worker's accepted merges
      // applied). The barcode digits play no role in grouping — they only exist
      // to prevent duplicate scans of the same physical box.
      const grouped = groupBoxesByName(scanned_boxes, mergeMap);

      // SCN-11: a group with no name and no weight (a row whose OCR read
      // nothing) would become a ghost pallet item the bot books no box for.
      // Left out of `items` — its row still travels in scanned_boxes below —
      // unless it is all there is (the bot never gets an empty item list).
      const allGroups = Array.from(grouped.entries());
      const lineGroups = allGroups.filter(([nameKey, itemBoxes]) => {
        const empty = isEmptySummaryLine(
          {
            // The line's item_code is matched from these names below, so a
            // line with no name has none either.
            item_code: null,
            item_name: itemBoxes.find((b) => b.item_name)?.item_name,
            item_name_hebrew: itemBoxes.find((b) => b.item_name_hebrew)?.item_name_hebrew,
          },
          itemBoxes,
        );
        if (empty) console.warn(`[multi-pallet-complete] SCN-11 empty summary line (${itemBoxes.length} box(es), key ${JSON.stringify(nameKey)}) on ${session.document_number} P${palletNumber}`);
        return !empty;
      });
      const items = (lineGroups.length > 0 ? lineGroups : allGroups).map(([nameKey, itemBoxes]) => {
        const override =
          uniform_groups?.find((g) => g.name_key === nameKey) ??
          // Backward-compat: older clients sent `sku` (which used to be the
          // grouping key). If the override's sku matches any scanned box's
          // sku in this group, accept it.
          uniform_groups?.find((g) => g.sku && itemBoxes.some((b) => b.sku === g.sku));
        const weights = itemBoxes.map((b) => b.weight).filter((w) => w > 0);
        const weightRange = weights.length > 1 ? Math.max(...weights) - Math.min(...weights) : 0;
        const isUniform = override !== undefined || weightRange < UNIFORM_WEIGHT_TOLERANCE_KG;
        const scannedAvg = weights.length > 0 ? weights.reduce((a, b) => a + b, 0) / weights.length : 0;
        const avgWeight = override?.avg_weight ?? scannedAvg;
        // For uniform sub-groups the worker only physically scans 2 sample
        // boxes; total_count is the true count reported via the prompt.
        const totalBoxCount = override?.total_count ?? itemBoxes.length;
        const calcWeight = isUniform
          ? Math.round(avgWeight * totalBoxCount * 1000) / 1000
          : Math.round(weights.reduce((a, b) => a + b, 0) * 1000) / 1000;

        // Sample box → invoice cross-ref. The first box in the group is
        // representative since they all share a normalized name.
        const sample = itemBoxes[0];
        const itemNameEnglish = itemBoxes.find((b) => b.item_name)?.item_name || '';
        const itemNameHebrew = itemBoxes.find((b) => b.item_name_hebrew)?.item_name_hebrew || '';
        const invoiceItemCode = findInvoiceItemCode(
          nameKey,
          itemNameHebrew,
          itemNameEnglish,
          session.ocr_data,
          glattMatch && { boxes: itemBoxes, opts: glattMatch },
        );

        return {
          // item_code is the OCR'd short product code from the invoice
          // (e.g. "10004"), NOT the barcode digits. Empty when no invoice
          // line matches this name — bot falls back to name-based Stock
          // Batches matching.
          item_code: invoiceItemCode,
          item_name: itemNameEnglish,
          item_name_hebrew: itemNameHebrew,
          name_key: nameKey,
          box_count: totalBoxCount,
          calculated_total_weight: calcWeight,
          uniform_weight: isUniform,
          sample_barcode: sample?.barcode || '',
          // Multi-invoice delivery: which invoice this item came from (for
          // display/audit); per-box provenance is carried on scanned_boxes below.
          document_number: findInvoiceDoc(itemNameHebrew, itemNameEnglish, session.ocr_data, session.document_number),
        };
      });

      webhookPayload = {
        chat_id: session.chat_id,
        pallet_number: palletNumber,
        lpn,
        pallet_type: 'mix',
        category: session.category ?? 'meat',
        nonmeat_meta: session.nonmeat_meta ?? null,
        scale_weight: 0,
        document_number: session.document_number,
        verified_scan_count: scanned_boxes.length,
        items,
        // scanned_boxes intentionally drops the `item_code` field — barcode
        // digits aren't a product identifier. The box's Hebrew name carries
        // its identity; bot looks up the parent Pallet Item via name match.
        scanned_boxes: scanned_boxes.map((b) => ({
          barcode: b.barcode,
          // Barcode-derived; the bot's GTIN cross-check reads it. Stored as
          // box_sku only with box_sku_item_code off (on: the pallet item's code).
          sku: b.sku,
          name_key: mergeMap.get(groupKeyForBox(b)) ?? groupKeyForBox(b),
          weight: b.weight,
          expiry: b.expiry,
          item_name: b.item_name,
          item_name_hebrew: b.item_name_hebrew,
          // Multi-invoice delivery: stamp each box with ITS invoice number so
          // the bot writes the right box_inventory.invoice_number per box.
          document_number: findInvoiceDoc(b.item_name_hebrew || '', b.item_name || '', session.ocr_data, session.document_number),
          // Sticker photo, uploaded client-side while scanning. The bot writes
          // it to box_inventory.box_image_url; null when the upload failed,
          // which must never hold up a pallet.
          image_url: b.image_url ?? null,
          // Read off the same sticker as the weight and expiry. Priority builds
          // its batch (מנה) from the production date, and needs the supplier's
          // own lot code for traceability/recall.
          production_date: b.production_date || null,
          supplier_batch: b.supplier_batch || null,
          // The sticker OCR's own weight, before any barcode override — the
          // bot stores it in box_inventory.ocr_weight_kg for the
          // barcode-vs-OCR weight check. Not `ocr_weight`: the bot's
          // reconcile already uses that key for the weight it was sent.
          ocr_weight_kg: rawOcrWeightKg(b.ocr_weight),
          // Where the code came from and whether it passes its format check
          // (lib/barcode-provenance.ts, 01/11) — for box_inventory, never shown.
          // None for a carton with no code at all (no_hand_codes): NULL, pending.
          // Flag off: every carton as before, an empty code included.
          ...(b.barcode || !noHandCodes ? barcodeProvenance(b) : {}),
          // Where the weight came from (lib/weight-source.ts, 04/11) — for
          // box_inventory.weight_source, never shown.
          weight_source: weightSourceOf(b),
          ...labelPrintedFlag(b.barcode),
        })),
        unprinted_labels: unprintedBooked.size,
        labels_url: unprintedBooked.size > 0 ? labelsUrl : undefined,
      };
    } else {
      // Single-item pallet — exactly one name-group.
      const grouped = groupBoxesByName(scanned_boxes, mergeMap);
      const [onlyGroupBoxes] = grouped.values() ?? [scanned_boxes];
      const itemBoxes = onlyGroupBoxes ?? scanned_boxes;
      const itemNameEnglish = itemBoxes.find((b) => b.item_name)?.item_name || '';
      const itemNameHebrew = itemBoxes.find((b) => b.item_name_hebrew)?.item_name_hebrew || '';
      const weights = itemBoxes.map((b) => b.weight).filter((w) => w > 0);
      const avgWeight =
        weights.length > 0 ? Math.round((weights.reduce((a, b) => a + b, 0) / weights.length) * 1000) / 1000 : 0;
      const totalBoxes = uniform_weight ? (box_count || itemBoxes.length) : itemBoxes.length;
      const calcWeight = uniform_weight
        ? Math.round(avgWeight * totalBoxes * 1000) / 1000
        : Math.round(weights.reduce((a, b) => a + b, 0) * 1000) / 1000;
      const invoiceItemCode = findInvoiceItemCode(
        '',
        itemNameHebrew,
        itemNameEnglish,
        session.ocr_data,
        glattMatch && { boxes: itemBoxes, opts: glattMatch },
      );

      webhookPayload = {
        chat_id: session.chat_id,
        pallet_number: palletNumber,
        lpn,
        pallet_type: 'single',
        category: session.category ?? 'meat',
        nonmeat_meta: session.nonmeat_meta ?? null,
        scale_weight: 0,
        document_number: session.document_number,
        verified_scan_count: itemBoxes.length,
        item_code: invoiceItemCode,
        item_name: itemNameEnglish,
        item_name_hebrew: itemNameHebrew,
        box_count: totalBoxes,
        ocr_box_weight: avgWeight,
        calculated_total_weight: calcWeight,
        scanned_boxes: scanned_boxes.map((b) => ({
          barcode: b.barcode,
          // As in the mix branch: box_sku only with box_sku_item_code off.
          sku: b.sku,
          name_key: mergeMap.get(groupKeyForBox(b)) ?? groupKeyForBox(b),
          weight: b.weight,
          expiry: b.expiry,
          item_name: b.item_name,
          item_name_hebrew: b.item_name_hebrew,
          // Multi-invoice delivery: the box's own invoice number (a single-item
          // pallet in a merged delivery still belongs to one specific invoice).
          document_number: findInvoiceDoc(b.item_name_hebrew || '', b.item_name || '', session.ocr_data, session.document_number),
          // See the mix branch — sticker photo for box_inventory.box_image_url.
          image_url: b.image_url ?? null,
          production_date: b.production_date || null,
          supplier_batch: b.supplier_batch || null,
          ocr_weight_kg: rawOcrWeightKg(b.ocr_weight),
          // Where the code came from and whether it passes its format check
          // (lib/barcode-provenance.ts, 01/11) — for box_inventory, never shown.
          // None for a carton with no code at all (no_hand_codes): NULL, pending.
          // Flag off: every carton as before, an empty code included.
          ...(b.barcode || !noHandCodes ? barcodeProvenance(b) : {}),
          // Where the weight came from (lib/weight-source.ts, 04/11) — for
          // box_inventory.weight_source, never shown.
          weight_source: weightSourceOf(b),
          ...labelPrintedFlag(b.barcode),
        })),
        unprinted_labels: unprintedBooked.size,
        labels_url: unprintedBooked.size > 0 ? labelsUrl : undefined,
      };
    }

    // Advance session: split jobs mark the claimed slot done; single jobs
    // keep advancing the current_pallet cursor exactly as before.
    const newCurrentPallet = palletNumber + 1;
    const allPalletsDone = newCurrentPallet > session.pallet_count;

    const completedEntry = {
      pallet_number: palletNumber,
      lpn,
      pallet_type,
      box_count: scanned_boxes.length,
      // Every box barcode registered on this pallet. Feeds the cross-worker
      // duplicate guard; meat only, where catch-weight barcodes are unique.
      barcodes: scanned_boxes.map((b) => b.barcode).filter(Boolean),
      // Who physically scanned this pallet. Drives the per-worker close-out
      // ("you finished N pallets") the bot sends at finalization.
      worker_chat_id: workerChatId,
    };

    let updatedSession: MultiPalletSession;
    let isFinal: boolean;

    if (split) {
      const marked = markDone(splitStateOf(session), palletNumber, lpn, scanned_boxes.length);
      if (!marked.ok) {
        errorResult = { status: 409, body: { success: false, error: marked.reason } };
        return;
      }
      updatedSession = {
        ...applySplitState(session, marked.state),
        completed_pallets: [...session.completed_pallets, completedEntry],
      };
      isFinal = isComplete(marked.state);
      if (isFinal) updatedSession.status = 'completed';
    } else {
      // Same completion rule as before the split feature existed: every
      // pallet scanned AND no loose boxes declared on this delivery.
      isFinal = allPalletsDone && session.loose_box_count === 0;
      updatedSession = {
        ...session,
        current_pallet: newCurrentPallet,
        status: isFinal ? 'completed' : 'active',
        completed_pallets: [...session.completed_pallets, completedEntry],
      };
    }

    // The bot's payload (sent after the session is saved, below).
    // token: lets the bot detect a stale plan (a manager who started a
    // second split job while an earlier one's webhook is still in flight).
    // Additive only — the bot already tolerates the field being absent.
    webhookPayload.token = session.token;
    if (supplier_pallet_ref) {
      webhookPayload.supplier_pallet_ref = String(supplier_pallet_ref).replace(/\D/g, '').slice(0, 32);
    }
    webhookPayload.worker_chat_id = workerChatId;
    webhookPayload.owner_chat_id = session.owner_chat_id ?? session.chat_id;
    webhookPayload.is_final = isFinal;
    webhookPayload.all_completed_pallets = isFinal ? updatedSession.completed_pallets : undefined;
    // Everyone on the job, so the bot can send each of them their own
    // close-out at finalization without a second lookup.
    webhookPayload.roster_chat_ids = isFinal ? (session.roster ?? []).map((r) => r.chat_id) : undefined;

    const redis = getRedisClient();
    await redis.set(sessionKey(token), JSON.stringify(updatedSession), { ex: SESSION_TTL });

    const botUrl = process.env.TELEGRAM_BOT_WEBHOOK_URL;
    if (botUrl) {
      // after(): Vercel keeps the function alive until the bot has the call
      // instead of freezing it mid-request once the response is out. The
      // last pallet's call is the one that closes the delivery, and the
      // automatic Priority push starts from that close. Registered only
      // once the session write above succeeded — Next runs an after()
      // callback even when the handler fails afterwards, and a booked pallet
      // whose session did not move is booked twice by the worker's retry.
      const botBody = JSON.stringify(webhookPayload); // serialized now, sent after the response
      after(() =>
        postToBot(token, `${botUrl}/webhook/pallet-complete`, botBody, { route: 'multi-pallet-complete', pallet: palletNumber })
          .catch((err) => console.error('[multi-pallet-complete] Bot webhook failed:', err)),
      );
    }

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || request.nextUrl.origin;

    // Split sessions: next_pallet/all_done are cursor-derived and meaningless
    // per-worker (the worker who closes the highest-numbered slot isn't
    // necessarily the one who finishes the delivery). isFinal is already the
    // right answer; the job screen decides what a split worker does next.
    okResult = {
      success: true,
      lpn,
      lpn_url: `${appUrl}/pallet/${lpn}`,
      labels_url: labelsUrl,
      pallet_number: palletNumber,
      next_pallet: split ? null : (allPalletsDone ? null : newCurrentPallet),
      all_done: split ? isFinal : allPalletsDone,
    };
    });

    if (errorResult) {
      const e = errorResult as { status: number; body: Record<string, unknown> };
      return NextResponse.json(e.body, { status: e.status });
    }
    return NextResponse.json(okResult);
  } catch (error) {
    console.error('[multi-pallet-complete] POST error:', error);
    await logServerEvent(traceToken, 'route_error', errorData(error, { route: 'multi-pallet-complete' }));
    return NextResponse.json({ success: false, error: t(undefined, 'errors.serverError') }, { status: 500 });
  }
}
