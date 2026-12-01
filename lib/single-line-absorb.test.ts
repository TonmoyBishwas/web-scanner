import { describe, it, expect } from 'vitest';
import { isNearCode, singleLineAbsorb } from './single-line-absorb';
import { gtinCheckDigitValid } from './carton-barcode';
import { matchInvoiceItem, type InvoiceItem } from './invoice-match';

/**
 * single_line_absorb (01/12). IN264215915 (Baladi, GR26000258), session
 * gN8flRU1DY9CrL4PXMPb6: one line, 103 cartons, 824 kg. The reads and
 * names below are that session's (scanner_events / box_inventory).
 */
const KEBAB: InvoiceItem = {
  item_code: '97200001',
  item_name_hebrew: "קבונים 30 גר' מוסדי 8 קג - גורמה העדה החרדית",
  item_name_english: '8g Zucchini 30g - Ultra-Orthodox Edah HaChareidit certification',
  quantity_kg: 824,
};
const NOTE = [KEBAB];
const EAN = '7290001456825'; // what every kebab sticker prints
const P1_CAMERA = '4290467456823'; // camera misread, 09:23:37
const P1_NAME = 'חלב בקר יוסף';
const P2_PRINTED = '290001456825'; // label reader's printed digits, 09:25:30
const P2_NAME = 'איכותיות גבינות מהדרין';
// A real product of another supplier: valid check digit, nothing like the EAN.
const FOREIGN = '7296007123450';
const FOREIGN_FAR = '4012345678901';
const FOREIGN_NAME = 'שוקיים עוף קטן קפוא';

describe('isNearCode', () => {
  it('takes both IN264215915 misreads as the kebab EAN', () => {
    expect(isNearCode(P1_CAMERA, EAN)).toBe(true); // same item reference …45682…
    expect(isNearCode(P2_PRINTED, EAN)).toBe(true); // the EAN minus its leading 7
    expect(isNearCode(EAN, EAN)).toBe(true);
  });

  it('the P1 camera read is a valid GTIN five digits off — the check digit alone cannot catch it', () => {
    expect(gtinCheckDigitValid(P1_CAMERA)).toBe(true);
  });

  it('up to 3 digits different, same length', () => {
    expect(isNearCode('7290001456000', EAN)).toBe(true); // 3 off
    expect(isNearCode('7290009996000', EAN)).toBe(false); // 6 off, other item reference
  });

  it('a trimmed form: up to 3 digits off either end, 10+ left', () => {
    expect(isNearCode('729000145682', EAN)).toBe(true); // check digit lost
    expect(isNearCode('90001456825', EAN)).toBe(true);
    expect(isNearCode('0001456825', EAN)).toBe(true);
    expect(isNearCode('001456825', EAN)).toBe(false); // 9 digits: a fragment
    expect(isNearCode('29000145682', EAN)).toBe(false); // both ends cut: not a plain trim
  });

  it('a GS1-128 that carries the GTIN as its prefix', () => {
    expect(isNearCode(`${EAN}015205456509092027`, EAN)).toBe(true);
  });

  it('a foreign product is not near', () => {
    expect(gtinCheckDigitValid(FOREIGN)).toBe(true);
    expect(isNearCode(FOREIGN, EAN)).toBe(false);
    expect(isNearCode(FOREIGN_FAR, EAN)).toBe(false);
  });

  it('nothing shorter than 8 digits is compared', () => {
    expect(isNearCode('456825', EAN)).toBe(false);
    expect(isNearCode('', EAN)).toBe(false);
    expect(isNearCode(EAN, '97200')).toBe(false);
  });
});

describe('singleLineAbsorb: IN264215915 replay', () => {
  it('the dairy names match no line (what opened two items)', () => {
    expect(matchInvoiceItem(P1_NAME, 'Josef Milk', NOTE, [P1_CAMERA])).toBeNull();
    expect(matchInvoiceItem(P2_NAME, 'High-quality Dairy Cheeses', NOTE, [P2_PRINTED])).toBeNull();
  });

  it('P1: camera misread, printed digits = the EAN (the first carton on the list) → absorbed', () => {
    const r = singleLineAbsorb({
      lines: NOTE, category: 'meat', decoded: P1_CAMERA, printedDigits: EAN, name: P1_NAME, lineCodes: [EAN],
    });
    expect(r).toEqual({ verdict: 'absorb', line: KEBAB, reason: 'near_code' });
  });

  it('P1 without the printed digits: the camera read alone is near the EAN', () => {
    const r = singleLineAbsorb({ lines: NOTE, decoded: P1_CAMERA, name: P1_NAME, lineCodes: [EAN] });
    expect(r?.verdict).toBe('absorb');
  });

  it('P1 with no line carton on the list yet (the line code 97200001 is no GTIN): absorbed', () => {
    const r = singleLineAbsorb({ lines: NOTE, decoded: P1_CAMERA, name: P1_NAME, lineCodes: [] });
    expect(r).toEqual({ verdict: 'absorb', line: KEBAB, reason: 'line_code_unknown' });
  });

  it('P2: a photo capture (no decoded code) → absorbed', () => {
    const r = singleLineAbsorb({ lines: NOTE, decoded: null, printedDigits: P2_PRINTED, name: P2_NAME, lineCodes: [EAN] });
    expect(r).toEqual({ verdict: 'absorb', line: KEBAB, reason: 'no_product_code' });
  });
});

describe('singleLineAbsorb: a really different product', () => {
  it('a valid foreign GTIN far from the line code, and a name read → foreign', () => {
    const r = singleLineAbsorb({ lines: NOTE, decoded: FOREIGN, printedDigits: FOREIGN, name: FOREIGN_NAME, lineCodes: [EAN] });
    expect(r).toEqual({ verdict: 'foreign', line: KEBAB });
    expect(singleLineAbsorb({ lines: NOTE, decoded: FOREIGN_FAR, name: FOREIGN_NAME, lineCodes: [EAN] })?.verdict).toBe('foreign');
  });

  it('a GS1-128 catch-weight code of another product → foreign', () => {
    const cw = '7290003670437011442526823082027'; // שוקיים, IN264215969
    expect(singleLineAbsorb({ lines: NOTE, decoded: cw, name: FOREIGN_NAME, lineCodes: [EAN] })?.verdict).toBe('foreign');
  });

  it('its printed digits near the line code → absorbed whatever the camera read', () => {
    const r = singleLineAbsorb({ lines: NOTE, decoded: FOREIGN, printedDigits: EAN, name: FOREIGN_NAME, lineCodes: [EAN] });
    expect(r).toEqual({ verdict: 'absorb', line: KEBAB, reason: 'near_code' });
  });

  it('no name read: a far code alone is not enough', () => {
    expect(singleLineAbsorb({ lines: NOTE, decoded: FOREIGN, name: '  ', lineCodes: [EAN] }))
      .toEqual({ verdict: 'absorb', line: KEBAB, reason: 'no_name' });
  });

  it('a line code of 12+ digits is the reference with nothing on the list', () => {
    const line = { ...KEBAB, item_code: EAN };
    expect(singleLineAbsorb({ lines: [line], decoded: FOREIGN, name: FOREIGN_NAME })?.verdict).toBe('foreign');
    expect(singleLineAbsorb({ lines: [line], decoded: P1_CAMERA, name: P1_NAME })?.verdict).toBe('absorb');
  });

  it('a minted warehouse label, a short serial or a checksum-failing read names no product', () => {
    expect(singleLineAbsorb({ lines: NOTE, decoded: '2826112992578118', name: FOREIGN_NAME, lineCodes: [EAN] })?.verdict).toBe('absorb');
    expect(singleLineAbsorb({ lines: NOTE, decoded: '410405', name: FOREIGN_NAME, lineCodes: [EAN] })?.verdict).toBe('absorb');
    expect(singleLineAbsorb({ lines: NOTE, decoded: '7296007123451', name: FOREIGN_NAME, lineCodes: [EAN] })?.verdict).toBe('absorb');
  });
});

describe('singleLineAbsorb: Glatt (25-digit codes)', () => {
  const BALLS: InvoiceItem = { item_code: '5086', item_name_hebrew: 'כדורי עוף-ת. הזנה', item_name_english: '' };
  const C05086 = '1050861100101011067939359';
  const C05076 = '1050761100101017067924891';
  it('its own Glatt item code is the line → absorbed', () => {
    expect(singleLineAbsorb({ lines: [BALLS], decoded: C05086, name: 'שניצל' })?.verdict).toBe('absorb');
  });
  it('another item code with a name read → foreign; without one → absorbed', () => {
    expect(singleLineAbsorb({ lines: [BALLS], decoded: C05076, name: 'שניצלון הודו' })?.verdict).toBe('foreign');
    expect(singleLineAbsorb({ lines: [BALLS], decoded: C05076, name: '' })?.verdict).toBe('absorb');
  });
  it('a line code that is no Glatt code and no Glatt carton on the list: unknown → absorbed', () => {
    expect(singleLineAbsorb({ lines: NOTE, decoded: C05076, name: 'שניצלון הודו' }))
      .toEqual({ verdict: 'absorb', line: KEBAB, reason: 'line_code_unknown' });
  });
});

describe('singleLineAbsorb: does not apply', () => {
  it('two lines (49242 Well Done): null, everything as today', () => {
    const lines: InvoiceItem[] = [
      { item_code: '7290008432986', item_name_hebrew: 'שניצל מסעדות קפוא וול דאן בדץ', item_name_english: '' },
      { item_code: '7290006289360', item_name_hebrew: 'שוקיים וול דאן בדץ', item_name_english: '' },
    ];
    expect(singleLineAbsorb({ lines, decoded: P1_CAMERA, name: P1_NAME })).toBeNull();
    expect(singleLineAbsorb({ lines, decoded: null, name: P2_NAME })).toBeNull();
  });
  it('no lines, or a non-meat note: null', () => {
    expect(singleLineAbsorb({ lines: [], decoded: null })).toBeNull();
    expect(singleLineAbsorb({ lines: undefined, decoded: null })).toBeNull();
    expect(singleLineAbsorb({ lines: NOTE, category: 'non_meat', decoded: null })).toBeNull();
  });
});
