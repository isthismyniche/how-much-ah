// Runs parseReceiptText/parseReceiptMetadata against every real receipt fixture under
// tests/fixtures/receipts/. See tests/fixtures/receipts/README.md for the fixture format
// and the "regression reference, not optimization target" philosophy - a failure here means
// "something changed," not automatically "the code needs to special-case this receipt."
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseReceiptText, parseReceiptMetadata } from '../src/lib/receiptParsing';

interface ExpectedItem {
  name: string;
  price: number;
}

interface ExpectedFixture {
  // Only items the deterministic parser gets exactly right (name AND price) belong here -
  // this is the regression-guarded baseline. Anything with a known artifact (truncated
  // wrapped text, a mislabeled name, a spurious extra item) goes in knownLimitations
  // instead, documented but not asserted - we're not chasing every receipt to 100%.
  items?: ExpectedItem[];
  total?: number;
  serviceChargeDetected?: boolean;
  serviceChargePercent?: number;
  gstDetected?: boolean;
  gstPercent?: number;
  notes?: string;
  knownLimitations?: string[];
}

const FIXTURES_DIR = join(__dirname, 'fixtures', 'receipts');

const fixtureNames = readdirSync(FIXTURES_DIR).filter((name) =>
  statSync(join(FIXTURES_DIR, name)).isDirectory()
);

if (fixtureNames.length === 0) {
  describe('receipt fixtures', () => {
    it.skip('no fixtures yet - add real receipts under tests/fixtures/receipts/<name>/', () => {});
  });
}

describe.each(fixtureNames)('receipt fixture: %s', (name) => {
  const dir = join(FIXTURES_DIR, name);
  const rawOcr = readFileSync(join(dir, 'raw-ocr.txt'), 'utf-8');
  const expected: ExpectedFixture = JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf-8'));

  const parsedItems = parseReceiptText(rawOcr);
  const metadata = parseReceiptMetadata(rawOcr);

  if (expected.items) {
    // Each expected item must match a DISTINCT parsed item - tracked so two identical
    // expected entries (the same dish ordered twice) each require their own match rather
    // than both being satisfied by the same single parsed item.
    const consumed = new Set<number>();

    expected.items.forEach((expectedItem, i) => {
      it(`item ${i + 1}: "${expectedItem.name}" ($${expectedItem.price.toFixed(2)})`, () => {
        const matchIndex = parsedItems.findIndex(
          (p, idx) => !consumed.has(idx) && Math.abs(p.price - expectedItem.price) < 0.01 && p.name === expectedItem.name
        );
        if (matchIndex === -1) {
          throw new Error(
            `Expected item not found.\n  Looking for: ${JSON.stringify(expectedItem)}\n  Got: ${JSON.stringify(parsedItems.map(p => ({ name: p.name, price: p.price })))}`
          );
        }
        consumed.add(matchIndex);
      });
    });
  }

  if (expected.total !== undefined) {
    it(`detects receipt total $${expected.total.toFixed(2)}`, () => {
      expect(metadata.total).toBeDefined();
      expect(Math.abs((metadata.total ?? 0) - expected.total!)).toBeLessThan(0.01);
    });
  }

  if (expected.serviceChargeDetected !== undefined) {
    it(`service charge detection = ${expected.serviceChargeDetected}`, () => {
      expect(metadata.serviceChargeDetected).toBe(expected.serviceChargeDetected);
    });
  }

  if (expected.serviceChargePercent !== undefined) {
    it(`service charge percent = ${expected.serviceChargePercent}`, () => {
      expect(metadata.serviceChargePercent).toBe(expected.serviceChargePercent);
    });
  }

  if (expected.gstDetected !== undefined) {
    it(`GST detection = ${expected.gstDetected}`, () => {
      expect(metadata.gstDetected).toBe(expected.gstDetected);
    });
  }

  if (expected.gstPercent !== undefined) {
    it(`GST percent = ${expected.gstPercent}`, () => {
      expect(metadata.gstPercent).toBe(expected.gstPercent);
    });
  }
});
