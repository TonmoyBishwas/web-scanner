/**
 * single_line_absorb (01/12): on a meat note with exactly ONE line, a carton
 * whose label-OCR name matches no line goes to that line, held for the
 * worker's look (needs_review), instead of opening an item of its own.
 *
 * Why (IN264215915, Baladi, 29/11 — GR26000258): one line, 97200001 kebab,
 * 103 cartons. The label reader invented dairy names for two of them:
 *  - P1, camera read `4290467456823` (the sticker prints `7290001456825`;
 *    five digits off, yet a valid check digit), OCR name "חלב בקר יוסף",
 *    8 kg — the note's own 824 / 103 = 8 kg a carton, and the OCR read the
 *    sticker's printed digits as `7290001456825`;
 *  - P2, a photo capture whose printed digits came back `290001456825`
 *    (the EAN without its leading 7, so booked NOBC-), "איכותיות גבינות
 *    מהדרין", 3 kg.
 * Each became an item with no item_code, off the line and out of Priority
 * (101 cartons / 810.2 kg sent for 103 / 824).
 *
 * The rule, for a carton whose name the invoice ladder (lib/invoice-match.ts
 * matchInvoiceItem) put on no line, on a one-line meat note:
 *  - 'absorb': booked on the line, `needs_review` (the amber "tap to check
 *    this carton" — counted, visible, the worker's Save settles it);
 *  - 'foreign': a REALLY different product — keeps its own name as today,
 *    and is held for review too (never booked silently).
 * 'foreign' needs ALL of:
 *  1. a camera-decoded barcode (not a photo capture) that names a product:
 *     a GTIN with a valid check digit (or a 2… in-house 13-digit code), a
 *     GS1-128 whose leading 13/14 digits are compared, or a Glatt 25-digit
 *     code's item code;
 *  2. the line's code is known — its item code (12+ digits), or the codes
 *     of cartons on the open lists that are on the line by name — and none
 *     of the carton's codes (decoded barcode, OCR'd printed digits) is a
 *     near match of it (isNearCode), nor its Glatt item code the line's;
 *  3. the label reader read a name (one that matches no line — the reason
 *     the rule was asked at all).
 * So a far code alone, or a strange name alone, is not enough: the label
 * reader's invented names (dairy brands on a kebab carton) look exactly as
 * foreign as a real stranger's, and the IN264215915 cartons told themselves
 * apart by their codes — P1's printed digits ARE the line's EAN and its
 * camera read keeps the EAN's item reference; P2 had no decoded code. Two
 * independent signals (a product code that is not the line's, and a name
 * that is not the line's) are a different product; anything less is the line.
 * The weight decides nothing: catch-weight products of 10–12 kg overlap, so
 * a stranger at the line's weight is common (multi-line replay, 01/12).
 * When in doubt the carton is absorbed and held — the client's preference
 * (counted and visible) over a silent item of its own.
 */
import type { InvoiceItem } from './invoice-match';
import { gtinCheckDigitValid, isInHouseCode, parseGlattCode } from './carton-barcode';
import { isMintedLabelBarcode } from './label-batches';

const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');
const noLeadingZeros = (s: string) => s.replace(/^0+/, '');

/** Hamming distance of two equal-length strings. */
function hamming(a: string, b: string): number {
  let n = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
  return n;
}

/** Shortest code compared at all: shorter reads are fragments (classifyRead). */
const MIN_NEAR_DIGITS = 8;

/**
 * Is `read` a misread of `ref` (both digit strings, non-digits ignored)?
 *  - the same digits;
 *  - same length and at most 3 digits different;
 *  - same length (12+) and the same item reference — the 5 digits before
 *    the check digit — so the misread sits in the prefix or the check digit
 *    (`4290467456823` for `7290001456825`: …45682…);
 *  - `ref` trimmed by up to 3 digits at either end (`290001456825` for
 *    `7290001456825`; a lost check digit), 10+ digits left;
 *  - `read` longer and starting with a 12+ digit `ref` (a GS1-128 that
 *    carries the GTIN as its prefix).
 */
export function isNearCode(read: string | null | undefined, ref: string | null | undefined): boolean {
  const r = digits(read);
  const c = digits(ref);
  if (r.length < MIN_NEAR_DIGITS || c.length < MIN_NEAR_DIGITS) return false;
  if (r === c) return true;
  if (r.length === c.length) {
    if (hamming(r, c) <= 3) return true;
    if (r.length >= 12 && r.slice(-6, -1) === c.slice(-6, -1)) return true;
    return false;
  }
  if (r.length < c.length) {
    return r.length >= 10 && c.length - r.length <= 3 && (c.endsWith(r) || c.startsWith(r));
  }
  return c.length >= 12 && r.startsWith(c);
}

/** The forms of a code compared with isNearCode: itself, and a GS1-128's leading 13 / 14 digits. */
function codeForms(code: string): string[] {
  const d = digits(code);
  if (d.length < 15) return [d];
  return [d, d.slice(0, 13), d.slice(0, 14)];
}

/**
 * What a camera-decoded barcode says the product is, for rule 1. Null when
 * it names no product: too short, a minted warehouse label, a short serial,
 * a 12–14 digit read failing its check digit.
 */
function productIdentity(code: string | null | undefined): { glatt: string } | { forms: string[] } | null {
  const d = digits(code);
  if (!d || isMintedLabelBarcode(d)) return null;
  const g = parseGlattCode(d);
  if (g) return { glatt: noLeadingZeros(g.item) };
  if (d.length < 12) return null;
  if (d.length <= 14) return gtinCheckDigitValid(d) || isInHouseCode(d) ? { forms: [d] } : null;
  if (d.length === 25 && d.startsWith('1')) return null; // Glatt-shaped misread
  return { forms: codeForms(d) };
}

export interface SingleLineAbsorbInput {
  /** The note's lines (session.ocr_data). */
  lines: InvoiceItem[] | undefined;
  /** session.category; absent = meat. */
  category?: string | null;
  /** The camera-decoded barcode; null / empty for a photo capture. */
  decoded?: string | null;
  /** The label reader's printed digits (ocr_data.barcode_digits). */
  printedDigits?: string | null;
  /** The name the label reader read (either language). */
  name?: string | null;
  /** Codes of cartons on the open lists that are on the line by name
   *  (barcode, the supplier code a minted label stands in for). */
  lineCodes?: Iterable<string | null | undefined>;
}

export type SingleLineAbsorb =
  | { verdict: 'absorb'; line: InvoiceItem; reason: 'no_product_code' | 'line_code_unknown' | 'near_code' | 'no_name' }
  | { verdict: 'foreign'; line: InvoiceItem };

/**
 * The one line a no-match carton goes to, and whether it is the line
 * ('absorb') or a really different product ('foreign') — see the header.
 * Null when the rule does not apply: not exactly one line, or a non-meat
 * note. The caller asks only for a carton the name ladder matched to no line.
 */
export function singleLineAbsorb(input: SingleLineAbsorbInput): SingleLineAbsorb | null {
  const lines = input.lines ?? [];
  if (lines.length !== 1) return null;
  if ((input.category ?? 'meat') !== 'meat') return null;
  const line = lines[0];

  // 1. a decoded barcode that names a product
  const identity = productIdentity(input.decoded);
  if (!identity) return { verdict: 'absorb', line, reason: 'no_product_code' };

  // 2. the line's code known, and none of the carton's codes near it
  const lineCode = digits(line.item_code);
  const refs = [...(input.lineCodes ?? [])].map(digits).filter((c) => c.length >= MIN_NEAR_DIGITS);
  if ('glatt' in identity) {
    const known = new Set<string>();
    if (lineCode && lineCode.length <= 6) known.add(noLeadingZeros(lineCode));
    for (const r of refs) {
      const g = parseGlattCode(r);
      if (g) known.add(noLeadingZeros(g.item));
    }
    if (known.size === 0) return { verdict: 'absorb', line, reason: 'line_code_unknown' };
    const printed = parseGlattCode(digits(input.printedDigits));
    if (known.has(identity.glatt) || (printed && known.has(noLeadingZeros(printed.item)))) {
      return { verdict: 'absorb', line, reason: 'near_code' };
    }
  } else {
    const refForms = [...(lineCode.length >= 12 ? [lineCode] : []), ...refs].flatMap(codeForms);
    if (refForms.length === 0) return { verdict: 'absorb', line, reason: 'line_code_unknown' };
    const own = [...identity.forms, ...codeForms(digits(input.printedDigits))];
    if (own.some((o) => refForms.some((r) => isNearCode(o, r)))) return { verdict: 'absorb', line, reason: 'near_code' };
  }

  // 3. a name read (it matches no line)
  if (!String(input.name ?? '').trim()) return { verdict: 'absorb', line, reason: 'no_name' };
  return { verdict: 'foreign', line };
}
