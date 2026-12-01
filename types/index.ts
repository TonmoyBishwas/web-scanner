export type { PalletSlot, RosterEntry, LooseTask, SlotStatus } from '@/lib/pallet-slots';
import type { PalletSlot, RosterEntry, LooseTask } from '@/lib/pallet-slots';

// Barcode Data Types
export interface ParsedBarcode {
  type: 'id-only' | '31-digit' | '25-digit' | 'short' | 'unknown';
  sku: string;  // Just the ID - barcode is identifier only
  weight: number;  // Always 0 - comes from OCR only
  expiry: string;  // Always empty - comes from OCR only
  raw_barcode: string;
  expiry_source: 'ocr_required';  // Always requires OCR
}

// OCR result from box sticker (new Gemini format)
export interface BoxStickerOCR {
  product_name?: string | null;           // DEPRECATED: Legacy field for backwards compatibility
  product_name_hebrew?: string | null;    // Hebrew product name (primary)
  product_name_english?: string | null;   // English product name (for matching fallback)
  weight_kg: number | null;              // Net weight in KG
  production_date: string | null;        // YYYY-MM-DD
  expiry_date: string | null;            // YYYY-MM-DD
  barcode_digits: string | null;         // Barcode digits from image
  /**
   * The SUPPLIER's own batch/lot code, when the carton label prints one under
   * an explicit מנה/אצווה/לוט/Batch/Lot heading. Null otherwise — the bot's OCR
   * parser deliberately rejects anything that looks like a date or a slice of
   * the barcode, because a wrong batch is worse than a missing one for recalls.
   */
  supplier_batch?: string | null;
}

// Session Data Types
export interface InvoiceItem {
  item_index: number;
  item_code: string;
  item_name_english: string;
  item_name_hebrew: string;
  quantity_kg: number;
  expected_boxes: number;
}

export interface ScanEntry {
  // Barcode is JUST an identifier for deduplication
  barcode: string;

  // Timestamp
  scanned_at: string;

  // Image storage (REQUIRED for all scans)
  image_url: string;            // Cloudinary URL (required)
  image_public_id: string;      // Cloudinary public ID

  // OCR results (primary data source)
  ocr_data?: BoxStickerOCR;
  ocr_processed_at?: string;
  ocr_status: 'pending' | 'complete' | 'failed' | 'manual';

  // Manual entry fallback
  manual_entry?: {
    item_name: string;
    weight: number;
    expiry: string;
    notes?: string;
  };

  // Resolved by user (when OCR fails)
  resolved_item_name?: string;
  resolved_weight?: number;
  resolved_expiry?: string;

  // Smart inference
  inferred_weight?: number;

  // Metadata
  scan_method: 'barcode' | 'manual_capture' | 'force_confirm';
}

export interface ScannedItem {
  item_index: number;
  item_name: string;
  scanned_count: number;
  scanned_weight: number;
  expected_weight: number;
  expected_boxes: number;
}

export type Language = 'English' | 'Hebrew';

export interface ScanSession {
  token: string;
  chat_id: string;
  operation_type: string;
  document_number: string;
  invoice_items: InvoiceItem[];
  scanned_barcodes: ScanEntry[];
  scanned_items: Record<string, ScannedItem>;
  created_at: string;
  expires_at: string;
  status: 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
  completed_at?: string;
  webhook_sent?: boolean;
  invoice_image_url?: string;
  issued_boxes?: IssuedBox[];
  user_info?: {
    chat_id: string;
    nickname: string;
    role: string;
    phone?: string;
  };
  /** User's preferred language ("English" / "Hebrew"). Set by the bot
   *  when creating the session; the page reads it on mount and renders
   *  its UI in this language. Defaults to "English" if missing. */
  language?: Language;
}

export interface SessionResponse {
  token: string;
  scan_url: string;
  expires_at: string;
}

export interface ScanRequest {
  token: string;
  barcode: string;
  parsed_data?: ParsedBarcode;
  image_url?: string;
  image_public_id?: string;
  detected_at: string;
  document_number?: string;
  scan_method?: 'barcode' | 'manual_capture' | 'force_confirm';
}

// Manual Entry Data
export interface ManualEntryData {
  token: string;
  item_name: string;
  weight: number;
  expiry: string;
  notes?: string;
  image_url?: string;
  image_public_id?: string;
  document_number?: string;
}

export interface ScanResponse {
  success: boolean;
  is_duplicate: boolean;
  matched_item?: ScannedItem;
  overall_progress?: {
    total_items: number;
    total_weight_scanned: number;
    total_weight_expected: number;
    completion_rate: number;
    total_boxes_scanned: number;
    total_boxes_expected: number;
  };
  error?: string;
  message?: string;
}

export interface CompleteRequest {
  token: string;
}

export interface CompleteResponse {
  success: boolean;
  summary: Record<string, ScannedItem>;
  scanned_barcodes: ScanEntry[];
  error?: string;
}

// OCR API types
export interface OCRRequest {
  token: string;
  image?: string;      // base64 image (deprecated)
  image_url?: string;  // Cloudinary URL (preferred)
  barcode: string;
}

export interface OCRResponse {
  success: boolean;
  ocr_data?: BoxStickerOCR;
  error?: string;
}

// Issue types for OCR resolution
export interface OCRIssue {
  barcode: string;
  image_url: string;
  type: 'missing_name' | 'missing_weight' | 'missing_both';
  inferred_weight?: number;
  ocr_data?: BoxStickerOCR;
}

// Issue (Issue to Production) types
export interface IssuedBox {
  barcode: string;
  sku: string;
  item_name: string;
  weight: number;
  expiry: string;
  supplier: string;
  invoice_number: string;
  box_record_id: string;
  batch_id: string;
  transaction_id: string;
  issued_at: string;
}

export interface BoxLookupResult {
  found: boolean;
  box?: {
    record_id: string;
    barcode: string;
    sku: string;
    weight: number;
    expiry: string;
    status: string;
    batch_id: string;
    item_name: string;
    supplier: string;
    invoice_number: string;
    received_date: string;
    production_date?: string;
  };
  error?: 'not_found' | 'already_issued' | 'error';
  message?: string;
}

// ─── Pallet types ─────────────────────────────────────────────────────────────

export interface PalletBoxScan {
  barcode: string;
  item_name: string;
  item_name_hebrew?: string;
  sku: string;
  weight: number;
  expiry: string;
  image_url: string;
  scanned_at: string;
}

export interface PalletSession {
  token: string;
  chat_id: string;
  pallet_number: number;
  pallet_count: number;
  scale_weight: number;
  expected_box_count: number;
  invoice_document_number: string;
  ocr_data: Array<{
    item_code: string;
    item_name_english: string;
    item_name_hebrew: string;
    quantity_kg: number;
  }>;
  scanned_boxes: PalletBoxScan[];
  status: 'active' | 'verified' | 'completed';
  created_at: string;
}

export interface PalletVerificationResult {
  verified: boolean;
  lpn: string;
  item_name: string;
  item_code: string;
  ocr_box_weight: number;
  /** ocr_box_weight × expected_box_count */
  calculated_total_weight: number;
  scale_weight: number;
  box_count: number;
  verified_scan_count: number;
  mismatches: string[];
}

// ─── Multi-Pallet Session ─────────────────────────────────────────────────────

export interface MultiPalletBoxScan {
  barcode: string;
  sku: string;
  item_name: string;
  item_name_hebrew?: string;
  weight: number;
  expiry: string;
  /**
   * Production date off the same sticker as the expiry (`YYYY-MM-DD`). Read by
   * the OCR since day one but discarded on the pallet path until 2026-09; the
   * bot now stores it in `box_inventory.production_date`, where Priority reads
   * it to build the batch.
   */
  production_date?: string;
  /** Supplier batch/lot — see `BoxStickerOCR.supplier_batch`. Worker-editable. */
  supplier_batch?: string;
  scanned_at: string;
  /**
   * Public URL of the box-sticker photo in Supabase Storage, written to
   * `box_inventory.box_image_url` by the bot. Uploaded in the background the
   * moment the sticker is captured, so it is absent when the upload failed or
   * has not landed yet — the box is stored either way.
   */
  image_url?: string;
  /**
   * A carton counted in units, not kg (New carton's units mode, loose pile
   * only — lib/units-cartons.ts): the units in it, a whole number above 0.
   * `weight` is then 0, and the bot credits the note line with the units.
   */
  units?: number;
  /** The units save this carton came from — one list row per save. */
  units_batch?: string;
  /**
   * The weight the sticker OCR read, before any barcode override
   * (/api/multi-pallet-ocr `ocr_weight_kg`; null = it read none). Set once
   * from the OCR response and never changed after — not by an edit, an
   * identical copy, the barcode reconcile or the confirm pass. Sent to the
   * bot as `ocr_weight_kg` for box_inventory.ocr_weight_kg, the
   * barcode-vs-OCR weight check (Mevaser, 28/10).
   */
  ocr_weight?: number | null;
  /**
   * Where the barcode came from (lib/barcode-provenance.ts): 'scan' |
   * 'photo_digits' | 'minted' | 'typed'. Set by the page where it knows
   * (a manual capture's digits, a typed code); the complete routes derive
   * the rest and send it to the bot with `barcode_format_ok` (01/11).
   */
  barcode_source?: 'scan' | 'photo_digits' | 'minted' | 'typed';
  /**
   * Where the weight came from (lib/weight-source.ts, 04/11). The complete
   * routes derive it (weightSourceOf) and send it to the bot for
   * box_inventory.weight_source. Optional: rows cached before still parse.
   */
  weight_source?: 'label_ocr' | 'label_barcode' | 'typed' | 'twin_copy' | 'identical_copy'
    | 'note_avg' | 'units' | 'unknown';
  /** The worker changed this carton's weight (edit panel, or a copy form vs its sample). */
  weight_typed?: boolean;
  /** A copy (identical / twin / New carton): the weight source of the carton it was copied from. */
  weight_copied_from?: 'label_ocr' | 'label_barcode' | 'typed' | 'twin_copy' | 'identical_copy'
    | 'note_avg' | 'units' | 'unknown';
  /** The note's per-carton weight, booked in the copy form's note question
   *  (copy_note_weight_check, lib/copy-note-weight.ts): weight_source 'note_avg'. */
  weight_from_note?: boolean;
}

export interface MultiPalletSession {
  token: string;
  chat_id: string;
  pallet_count: number;
  loose_box_count: number;
  current_pallet: number;
  current_box_count?: number;  // persisted so refresh doesn't lose the entered count
  document_number: string;
  ocr_data: Array<{
    item_code: string;
    item_name_english: string;
    item_name_hebrew: string;
    quantity_kg: number;
    /** Weight-based non-meat (Type A) only: invoice carton count and per-carton
     *  weight. The scanner scans one box per item and computes the total as
     *  unit_weight_kg × cartons. Absent/0 for meat and count-based non-meat. */
    box_count?: number;
    unit_weight_kg?: number;
    /** The specific supplier invoice this line came from. Present on a
     *  multi-invoice delivery (two same-supplier invoices merged onto one
     *  physical pallet); equals `document_number` for a normal delivery. Lets
     *  the pallet-complete webhook stamp each box with its true invoice number. */
    document_number?: string;
    /** The note line's unit, set by the bot. Absent = 'kg'. 'units' = the
     *  line's quantity_kg holds a count of units, not kilograms. */
    unit?: 'kg' | 'units';
  }>;
  /**
   * Runtime feature switches for this session's chat — added by the session
   * GET from `public.scanner_flags` (lib/scanner-flags.ts), never stored on
   * the session. Absent = everything as today (off; the label switches,
   * default-on, are absent when on).
   */
  features?: {
    /** New carton's units mode in the loose pile (lib/units-cartons.ts). */
    units_mode?: boolean;
    /** The camera books a 6-digit carton serial on a short-serial supplier's
     *  receipt (Wall Dan; lib/scanner-flags.ts cameraShortSerialOn). Present
     *  only when on. */
    camera_short_serial?: boolean;
    /** A photo capture with no digits read is held, never booked NOBC-,
     *  and nothing books with a MANUAL- placeholder (lib/no-barcode.ts). */
    manual_capture_review?: boolean;
    /** A photo capture right after the camera read a short serial asks the
     *  label reader for that label only (lib/manual-target.ts). Present
     *  only when on. */
    manual_target_hint?: boolean;
    /** Edit panel: typed digits one short of a code on the list take that
     *  code into the "already on the list" question (lib/typed-near-match.ts). */
    typed_near_match?: boolean;
    /** "Done scanning?" no longer closes the single-item question, and an
     *  edit-panel save may raise it (lib/uniform-candidate.ts
     *  uniformAfterEditAllowed). */
    uniform_after_count?: boolean;
    /** "All boxes identical" is not offered on a short carton serial
     *  (lib/identical-boxes.ts identicalAllowed `noSerial`). Present only
     *  when on. */
    identical_no_serial?: boolean;
    /** A label read that never came back shows palletVerify.networkError,
     *  once per outage (lib/ocr-network-notice.ts). Present only when on. */
    ocr_network_notice?: boolean;
    /** No hand-made carton codes: no "create barcode", an unreadable
     *  barcode is booked pending (NULL), a real barcode with no weight goes
     *  to the weight field (lib/no-hand-codes.ts). Present only when on. */
    no_hand_codes?: boolean;
    /** Carton labels (lib/label-switches.ts). DEFAULT-ON: present, as
     *  `false`, only when a scanner_flags row turns them off for this chat. */
    carton_labels?: boolean;
    /** LPN pallet sticker link (lib/label-switches.ts). DEFAULT-ON, like
     *  `carton_labels`: present only as `false`. */
    lpn_labels?: boolean;
    /** No per-carton Delete; the top bar's Delete chip only
     *  (lib/label-switches.ts). Present only when on. */
    top_bar_delete_only?: boolean;
    /** A Glatt carton's own 5-digit item code decides its invoice line
     *  (lib/invoice-match.ts matchGlattItemCode). Present only when on. */
    glatt_code_match?: boolean;
    /** "Different carton?" save: a form weight other than the source
     *  carton's label-OCR reading is written onto the source carton too, as
     *  typed (lib/identical-boxes.ts sourceTakesFormWeight). Present only when on. */
    identical_source_weight?: boolean;
    /** A weight 3x off its item's median is a ratio doubt even when a name
     *  states it in kg (lib/weight-sanity.ts findWeightSuspects
     *  `ratioOverKgName`). Present only when on. */
    weight_ratio_over_kg_name?: boolean;
    /** The "Different carton?" / identical save is held when it would copy
     *  a weight off the note's per-carton weight onto 2+ cartons
     *  (lib/copy-note-weight.ts). Present only when on. */
    copy_note_weight_check?: boolean;
    /** A pull on the list or the tool dock raises the bottom sheet to tall
     *  while the list is too short to show a carton row
     *  (lib/sheet-list-rise.ts). Present only when on. */
    sheet_list_rise?: boolean;
    /** A photo capture with no digits read is decoded by the Code 128
     *  reader before it is booked NOBC-; exactly one accepted serial books
     *  it under that serial (lib/nobc-photo-decode.ts). Present only when on. */
    nobc_photo_decode?: boolean;
    /** New carton's expiry opens on the item's cartons' expiry on the list
     *  (lib/creator-expiry.ts). Never the weight. Present only when on. */
    creator_expiry_prefill?: boolean;
    /** On a one-line meat note, a carton whose label name matches no line
     *  goes to that line, held for review, unless it is a really different
     *  product (lib/single-line-absorb.ts). Present only when on. */
    single_line_absorb?: boolean;
  };
  receipt_id?: string;
  completed_pallets: Array<{
    pallet_number: number;
    lpn: string;
    pallet_type: string;
    box_count: number;
    /** Every box barcode registered on this pallet. Feeds the cross-worker
     *  duplicate guard and Labels' "already booked" check; meat only, where
     *  catch-weight barcodes are unique. */
    barcodes?: string[];
    /** Who scanned this pallet — the claimed slot's owner for split jobs,
     *  or the session's own chat_id for a single-scanner delivery. Always
     *  written (optional only because it predates this field). */
    worker_chat_id?: string;
  }>;
  /** Every loose-box barcode booked by /api/multi-pallet-loose-complete — the
   *  loose pile's counterpart of `completed_pallets[].barcodes`. Lets the
   *  Labels screen refuse to delete a label whose carton is already booked
   *  before the bot has written box_inventory (lib/carton-labels.ts). */
  loose_barcodes?: string[];
  status: 'planning' | 'active' | 'completed';
  created_at: string;
  /** User's preferred language. Set by the bot when creating the session. */
  language?: Language;
  /**
   * 'meat' (default) or 'non_meat'. A non-meat session (weight-based Type A)
   * mints an `NM-`-prefixed LPN and echoes `nonmeat_meta` back to the bot so
   * the received stock lands in the non-meat ledger.
   */
  category?: 'meat' | 'non_meat';
  nonmeat_meta?: {
    supplier_he?: string;
    supplier_en?: string;
    invoice_number?: string;
    invoice_date?: string;
    invoice_url?: string | null;
    session_id?: string;
  } | null;
  /**
   * Type A only: cartons of each invoice item already committed across earlier
   * pallets, keyed by `item_code` (or `he:<normalized hebrew name>` when no
   * code). Drives the per-pallet count pre-fill (remaining = invoice count −
   * committed) so an item split across pallets is never double-counted.
   */
  nonmeat_committed?: Record<string, number>;
  /**
   * Meat short-shipment / damaged-sticker feature switch (bot config
   * MEAT_DISCREPANCY_ENABLED). When true the meat scanner enables the
   * "Stickers damaged — enter counts" declared-count mode and stops
   * hard-blocking on unreadable boxes. Off/undefined → the meat flow renders
   * exactly as before, so in-flight sessions keep the old behaviour.
   */
  meat_discrepancy?: boolean;
  /**
   * Meat equivalent of `nonmeat_committed`: boxes of each invoice item already
   * committed via the damaged-sticker declared-count mode on earlier pallets,
   * keyed by `nonMeatItemKey` (item_code or `he:<normalized>`). Drives the
   * per-pallet "remaining" pre-fill in the manual-count flow. Only manual
   * (damaged) pallets contribute — normally-scanned pallets do not.
   */
  meat_committed?: Record<string, number>;
  /**
   * 'single' (default, and the shape of every pre-split session) keeps the
   * `current_pallet` cursor. 'split' replaces it with the `pallets` slot array.
   * Absent means single, so in-flight sessions are unaffected.
   */
  mode?: 'single' | 'split';
  /** Split only: the manager who planned the job. Receives the delivery summary. */
  owner_chat_id?: string;
  /** Split only: who is on this job and how much capacity each reserved. */
  roster?: RosterEntry[];
  /** Split only: one entry per pallet. Replaces `current_pallet`. */
  pallets?: PalletSlot[];
  /** Split only: the loose-box task, or null when the delivery has none. */
  loose?: LooseTask | null;
  /**
   * Split only: true once the bot confirmed the plan handoff (Delivery rows
   * created, workers messaged). A session that is `active` with this unset is
   * committed but un-notified — POSTing /api/split-plan again re-fires the
   * webhook rather than returning `already_committed`.
   */
  handoff_ok?: boolean;
}

// ─── UI State Types ────────────────────────────────────────────────────────────

export interface ScanStoreState {
  scannedBarcodes: Map<string, ParsedBarcode>;
  scannedItems: ScannedItem[];
  isScanning: boolean;
  error: string | null;

  // Actions
  addScan: (barcode: string, data: ParsedBarcode, matchedItem: ScannedItem) => void;
  isDuplicate: (barcode: string) => boolean;
  setScanning: (scanning: boolean) => void;
  setError: (error: string | null) => void;
  clear: () => void;
}

// ─── Carton labels (New carton / Labels) ─────────────────────────────────────

/** Sticker sizes the Labels screen can print. */
export type LabelSize = '10x10' | '10x15' | 'a4';

/**
 * One warehouse-minted box sticker = one physical carton.
 *
 * Created by the New carton tool for a box that arrived with a missing or
 * unreadable supplier sticker. Purely a label record — it books no stock; the
 * printed sticker is scanned into the delivery through the normal inbound path.
 */
export interface CartonLabel {
  id: string;
  /** Ties together the stickers created in one New carton submission. */
  batch_id: string;
  /** 16-digit minted barcode (GS1 internal prefix 28 — never a supplier GTIN). */
  barcode: string;
  /** Human-readable serial printed on the sticker, e.g. C-260903-4F2A. */
  serial: string;
  session_token: string | null;
  document_number: string | null;
  item_code: string | null;
  item_name_hebrew: string | null;
  item_name_english: string | null;
  weight_kg: number | null;
  /** Size of the batch this sticker belongs to (same on every row of a batch). */
  quantity: number;
  production_date: string | null;
  expiry_date: string | null;
  notes: string | null;
  /** False when the worker chose a barcode-free sticker (default is true). */
  print_barcode: boolean;
  label_size: LabelSize;
  /** 'void' = printed, then cancelled before its carton was booked (Delete sheet, 2026-10-15). */
  status: 'created' | 'printed' | 'void';
  print_count: number;
  printed_at: string | null;
  created_at: string;
  /**
   * `new_carton` — the New carton chip (label only, books no stock).
   * `identical` — the "all boxes identical" action on pallet-verify: the
   * batch is booked as stock, one box_inventory row per minted barcode.
   * `receiving` — minted from the edit panel for one carton whose printed
   * barcode is destroyed; that scan row is booked under the minted code.
   */
  origin: CartonLabelOrigin;
  /** The supplier barcode read off the sample carton (shared by every box). */
  source_barcode: string | null;
  /** Pallet the batch was minted on; 0 = the loose pile. */
  pallet_number: number | null;
  /**
   * A carton counted in units, not kg (lib/units-cartons.ts): how many units
   * it holds (`weight_kg` is then null). Read only by the units save — the
   * other label reads do not select it.
   */
  units_per_carton?: number | null;
}

export type CartonLabelOrigin = 'new_carton' | 'identical' | 'receiving';
