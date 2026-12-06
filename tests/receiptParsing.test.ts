// Hand-crafted, synthetic cases - not real receipts (those live in
// tests/receiptParsing.fixtures.test.ts). These document specific parser behaviors and
// known limitations directly in code, independent of whatever real fixtures exist.
import { describe, it, expect } from 'vitest';
import { parseReceiptText, parseReceiptMetadata, findNearbyPrice } from '../src/lib/receiptParsing';

describe('parseReceiptText', () => {
  it('extracts name and price from a clean "name price" line (Pattern 1)', () => {
    const items = parseReceiptText('Salmon Steak 18.00\nChicken Rice 12.00');
    expect(items.map((i) => ({ name: i.name, price: i.price }))).toEqual([
      { name: 'Salmon Steak', price: 18 },
      { name: 'Chicken Rice', price: 12 },
    ]);
  });

  it('grabs the trailing number as price when a line has multiple numbers (qty, unit price, line total)', () => {
    // "Latte 3 6.50 19.50" = name, qty, unit price, line total - the regex is anchored to
    // the end of the line, so it always takes the LAST decimal number as the price.
    const items = parseReceiptText('Latte 3 6.50 19.50');
    expect(items).toHaveLength(1);
    expect(items[0].price).toBe(19.5);
  });

  it('finds price on a line below the item name+quantity (Pattern 2, forward search)', () => {
    const items = parseReceiptText('2 Chicken Rice\n12.00');
    expect(items).toHaveLength(1);
    expect(items[0].name).toBe('Chicken Rice');
    expect(items[0].price).toBe(12);
  });

  it('finds price on a line above the item name+quantity (Pattern 2, backward search)', () => {
    const items = parseReceiptText('12.00\n2 Chicken Rice');
    expect(items).toHaveLength(1);
    expect(items[0].price).toBe(12);
  });

  it('excludes unambiguous non-item lines (payment method, totals)', () => {
    const items = parseReceiptText('Salmon Steak 18.00\nVISA 18.00\nSUBTOTAL 18.00');
    expect(items).toHaveLength(1);
    expect(items[0].name).toBe('Salmon Steak');
  });

  it('does NOT exclude ambiguous words that could be real item names (left for Gemini flagging instead)', () => {
    const items = parseReceiptText('Lunch Promo Set 8.90');
    expect(items).toHaveLength(1);
    expect(items[0].name).toBe('Lunch Promo Set');
  });

  // Known limitation, documented rather than special-cased: a single line with three
  // numbers where none of them is reliably distinguishable by position alone (e.g. a
  // quantity that also happens to look like part of a price) can occasionally grab the
  // wrong number. This is deliberately not customized further - seeAgent context from
  // 2026-12-06 conversation for the specific case this came from.
});

describe('parseReceiptMetadata', () => {
  it('detects total, service charge percent, and GST percent', () => {
    const text = [
      '1 Salmon Steak', '18.00',
      'SUBTOTAL', '18.00',
      'SERVICE CHARGE 10%', '1.80',
      'GST 9%', '1.78',
      'TOTAL', '21.58',
    ].join('\n');

    const metadata = parseReceiptMetadata(text);
    expect(metadata.total).toBe(21.58);
    expect(metadata.serviceChargeDetected).toBe(true);
    expect(metadata.serviceChargePercent).toBe(10);
    expect(metadata.gstDetected).toBe(true);
    expect(metadata.gstPercent).toBe(9);
  });

  it('does not treat a negated charge line as detecting that charge', () => {
    const metadata = parseReceiptMetadata('Service Charge Waived\nGST Exempt');
    expect(metadata.serviceChargeDetected).toBe(false);
    expect(metadata.gstDetected).toBe(false);
  });

  it('does not treat "Total Qty" as a currency total', () => {
    const metadata = parseReceiptMetadata('Total Qty: 4\nSalmon Steak 18.00\nTOTAL\n18.00');
    expect(metadata.total).toBe(18);
  });

  it('recognizes "Amount due" and "Amt Payable" as grand-total synonyms', () => {
    // Confirmed across two independent real receipts (2026-12-06): Merci Marcel uses
    // "Amount due", HOME Singapore uses "Amt Payable" - neither ever prints "Total".
    expect(parseReceiptMetadata('Amount due SGD 300.35').total).toBe(300.35);
    expect(parseReceiptMetadata('Amt Payable : SGD 227.81').total).toBe(227.81);
  });

  it('prefers the total printed after its label over an unrelated charge line printed before it', () => {
    // Regression guard for a bug introduced and caught in the same review pass: searching
    // backward before forward grabbed the GST line (right before "TOTAL") instead of the
    // total's own value (right after it).
    const text = ['GST 9%', '2.97', 'TOTAL', '35.97'].join('\n');
    expect(parseReceiptMetadata(text).total).toBe(35.97);
  });

  it('still finds the total when its value is printed above the label', () => {
    const text = ['35.97', 'TOTAL', 'VISA'].join('\n');
    expect(parseReceiptMetadata(text).total).toBe(35.97);
  });
});

describe('findNearbyPrice', () => {
  it('respects maxPrice as an exclusive upper bound', () => {
    expect(findNearbyPrice(['500.00'], 0, { forward: 0, backward: 0, maxPrice: 500 })).toBeNull();
    const lines = ['x', '499.99'];
    expect(findNearbyPrice(lines, 0, { forward: 1, maxPrice: 500 })?.price).toBe(499.99);
  });

  it('skips excluded indices', () => {
    const lines = ['x', '12.00', '15.00'];
    const excludeIndices = new Set([1]);
    expect(findNearbyPrice(lines, 0, { forward: 2, excludeIndices })?.price).toBe(15);
  });
});
