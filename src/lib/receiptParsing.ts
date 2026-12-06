// Pure, deterministic parsing of Google Vision's raw OCR text into receipt items and
// metadata (printed total, Service Charge/GST). No React, no network calls - this is what
// lets these functions be unit-tested directly against frozen OCR-text fixtures.

export interface ParsedReceiptItem {
  id: string;
  name: string;
  price: number;
  assignedTo: string[];
}

export interface ReceiptMetadata {
  total?: number;
  serviceChargeDetected: boolean;
  serviceChargePercent?: number;
  gstDetected: boolean;
  gstPercent?: number;
}

// Finds a standalone "$X.XX"-shaped line within a few lines of `index`, searching backward
// then forward. `maxPrice` is exclusive and differs by caller - an individual line item is
// sanity-bounded well under $500, but a receipt's grand total legitimately isn't (a big
// group bill), so metadata detection passes a much higher bound.
export const findNearbyPrice = (
  lines: string[],
  index: number,
  options: { backward?: number; forward?: number; maxPrice?: number; excludeIndices?: Set<number> } = {}
): { price: number; lineIndex: number } | null => {
  const { backward = 0, forward = 0, maxPrice = Infinity, excludeIndices } = options;

  const tryLine = (i: number): { price: number; lineIndex: number } | null => {
    if (i < 0 || i >= lines.length || excludeIndices?.has(i)) return null;
    const match = lines[i].match(/^\$?\s*(\d{1,4}\.\d{2})\s*$/);
    if (!match) return null;
    const price = parseFloat(match[1]);
    return price > 0 && price < maxPrice ? { price, lineIndex: i } : null;
  };

  for (let offset = 1; offset <= backward; offset++) {
    const result = tryLine(index - offset);
    if (result) return result;
  }
  for (let offset = 1; offset <= forward; offset++) {
    const result = tryLine(index + offset);
    if (result) return result;
  }
  return null;
};

export const parseReceiptText = (text: string): ParsedReceiptItem[] => {
  const items: ParsedReceiptItem[] = [];
  const lines = text.split('\n').map(line => line.trim()).filter(line => line.length > 0);

  // Only terms that are essentially never part of a real dish/item name - ambiguous
  // ones like "discount"/"promo"/"member"/"loyalty" are deliberately left out of this
  // hard, silent, unrecoverable exclusion (a false match here means the item never even
  // reaches the list). Those are instead left for Gemini's flaggedForReview to catch,
  // which is reviewable and dismissable rather than a silent drop.
  const excludeTerms = [
    'total', 'subtotal', 'tax', 'gst', 'service', 'charge',
    'cash', 'change', 'payment', 'receipt', 'thank', 'survey', 'price',
    'visa', 'mastercard', 'amex', 'nets', 'paynow', 'debit', 'cashback', 'vat',
    'svc chg', 'svc charge', 'cover charge', 'approval code', 'auth code',
    'terminal', 'merchant', 'invoice no', 'ref no', 'table no', 'order no',
    'cashier', 'operator'
  ];

  const shouldExclude = (text: string): boolean => {
    const lowerText = text.toLowerCase();
    return excludeTerms.some(term => lowerText.includes(term));
  };

  const processedIndices = new Set<number>();

  lines.forEach((line, index) => {
    if (processedIndices.has(index) || shouldExclude(line)) {
      return;
    }

    // Pattern 1: Price on same line - "1 Item Name $ 5.50" or "Item Name 1 $ 21.00"
    const sameLineMatch = line.match(/^(.+?)\s+\$?\s*(\d+\.\d{2})$/);
    if (sameLineMatch) {
      let itemText = sameLineMatch[1].trim();
      const price = parseFloat(sameLineMatch[2]);

      // Remove quantity prefix (1, 2, etc.)
      itemText = itemText.replace(/^\d+\s+/, '');
      // Remove trailing $ and numbers
      itemText = itemText.replace(/\s*\d*\s*\$?\s*$/, '').trim();
      // Remove asterisks and plus signs (modifiers)
      itemText = itemText.replace(/^[\*\+\s]+/, '').trim();

      if (itemText.length >= 3 && !shouldExclude(itemText) && price > 0 && price < 500) {
        items.push({
          id: `ocr-${Date.now()}-${index}`,
          name: itemText,
          price: price,
          assignedTo: []
        });
        processedIndices.add(index);
        return;
      }
    }

    // Pattern 2: Item with quantity prefix (for when price is separate)
    const itemMatch = line.match(/^(\d+)\s+([A-Z][A-Za-z\s&'()]{2,})$/i);

    if (itemMatch) {
      let itemName = itemMatch[2].trim();

      // Remove trailing $
      itemName = itemName.replace(/\$$/, '').trim();
      // Remove asterisks and plus signs
      itemName = itemName.replace(/^[\*\+\s]+/, '').trim();

      if (itemName.length < 3 || shouldExclude(itemName)) {
        return;
      }

      // Look backward (2-3 lines) then forward (1-2 lines) for a standalone price.
      const priceResult = findNearbyPrice(lines, index, {
        backward: 3,
        forward: 2,
        maxPrice: 500,
        excludeIndices: processedIndices,
      });

      if (priceResult !== null) {
        items.push({
          id: `ocr-${Date.now()}-${index}`,
          name: itemName,
          price: priceResult.price,
          assignedTo: []
        });
        processedIndices.add(priceResult.lineIndex);
        processedIndices.add(index);
      }
    }
  });

  return items;
};

// Best-effort extraction of the receipt's own printed Total/Service Charge/GST,
// purely from keyword + regex matching on the raw OCR text (no LLM, no cost).
// Used only as a soft signal - a missed/garbled line just means we skip the check,
// never a wrong auto-correction of anything.
export const parseReceiptMetadata = (text: string): ReceiptMetadata => {
  const lines = text.split('\n').map(line => line.trim()).filter(line => line.length > 0);
  const metadata: ReceiptMetadata = { serviceChargeDetected: false, gstDetected: false };

  const extractPercent = (line: string): number | undefined => {
    const match = line.match(/(\d{1,2}(?:\.\d{1,2})?)\s*%/);
    return match ? parseFloat(match[1]) : undefined;
  };

  // Same line first (the label and its price often share a line, e.g. "TOTAL $35.97"),
  // then forward, then backward as a fallback. Forward must come first: the line right
  // before a "Total" label is usually an unrelated charge (SC/GST) amount, not the total
  // itself, whereas the total's own value is almost always the line right after the label.
  const findPriceNearLine = (index: number): number | undefined => {
    const sameLine = lines[index].match(/\$?\s*(\d{1,4}\.\d{2})\s*$/);
    if (sameLine) {
      const price = parseFloat(sameLine[1]);
      if (price > 0) return price;
    }
    const forward = findNearbyPrice(lines, index, { forward: 2 });
    if (forward) return forward.price;
    return findNearbyPrice(lines, index, { backward: 2 })?.price;
  };

  // A line saying the charge was explicitly NOT applied ("Service Charge Waived",
  // "GST Exempt") shouldn't be treated as detecting that charge.
  const isNegated = (line: string): boolean =>
    /waived|exempt|not\s*incl|excl(uding|\.)|n\/?a\b|\bnil\b/.test(line);

  lines.forEach((line, index) => {
    const lower = line.toLowerCase();

    const isSubtotal = /sub\s*-?\s*total/.test(lower);
    // Exclude "Total Qty" / "Total Items" etc - a count, not a currency total.
    const isNonCurrencyTotal = /total\s*(qty|quantity|items?|pax|count)\b/.test(lower);
    const hasTotalKeyword = /\btotal\b/.test(lower) && !isSubtotal && !isNonCurrencyTotal;
    // Synonyms seen on real receipts that never use the word "total" at all for the grand
    // total line - "Amount due" (Merci Marcel) and "Amt Payable" (HOME Singapore) are both
    // confirmed across independent, unrelated receipts, not a one-off guess.
    const hasTotalSynonym = /\bamount\s*due\b|\bamt\s*payable\b|\bbalance\s*due\b/.test(lower);
    if (hasTotalKeyword || hasTotalSynonym) {
      const price = findPriceNearLine(index);
      if (price !== undefined) {
        // Prefer the largest "total"-labeled value found - the grand total tends to be
        // the biggest number, ahead of smaller lines like "total discount".
        metadata.total = metadata.total !== undefined ? Math.max(metadata.total, price) : price;
      }
    }

    if (/\bsvc\b|\bservice\s*charge\b|\bs\/c\b/.test(lower) && !isNegated(lower)) {
      metadata.serviceChargeDetected = true;
      const pct = extractPercent(line);
      if (pct !== undefined) metadata.serviceChargePercent = pct;
    }

    if (/\bgst\b|\bvat\b|goods\s*and\s*services\s*tax/.test(lower) && !isNegated(lower)) {
      metadata.gstDetected = true;
      const pct = extractPercent(line);
      if (pct !== undefined) metadata.gstPercent = pct;
    }
  });

  return metadata;
};
