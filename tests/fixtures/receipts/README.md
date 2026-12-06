# Receipt fixtures

Each subfolder here is one real receipt, used as a **regression reference** -
not something the parser is tuned to pass. The question a fixture test answers
is "did a code change break something that used to work correctly," never
"make this specific receipt parse perfectly."

If a fixture fails because of a genuinely hard/ambiguous case (e.g. three
numbers on one line with no reliable way to tell which is the line total),
the right fix is usually to leave it failing and note it as a known
limitation in the test file - not to add a narrower regex aimed at that one
receipt. Tuning until every fixture passes 100% just means the parser has
memorized these specific receipts, which tells us nothing about the next one.

## Format

```
tests/fixtures/receipts/<name>/
  raw-ocr.txt     # frozen OCR output for this receipt (see below)
  expected.json   # hand-verified ground truth - NOT just "whatever the
                  # parser currently outputs"
  photo.jpg       # optional - the original photo, for human reference only.
                  # Not read by any automated test.
```

`expected.json` shape:

```json
{
  "items": [
    { "name": "Salmon Steak", "price": 18.00 },
    { "name": "Chicken Rice", "price": 12.00 }
  ],
  "total": 35.97,
  "serviceChargeDetected": true,
  "serviceChargePercent": 10,
  "gstDetected": true,
  "gstPercent": 9,
  "notes": "optional free-text note, e.g. about a known limitation on this receipt"
}
```

`items`/`total`/`serviceChargeDetected`/etc. are all optional - only assert
what you've actually verified against the real receipt. Prices are matched
to 1 cent of tolerance, not exact float equality.

## Why frozen OCR text, not the photo

Tests run against `raw-ocr.txt`, not the photo itself - re-running live OCR
on every test run would be slow, cost money, and be non-deterministic
(OCR engines change over time). To add a new fixture from a real photo:
upload it through the app once, copy the `=== RAW OCR OUTPUT ===` block from
the browser console, save it as `raw-ocr.txt`, then hand-verify the expected
items against the real receipt and write `expected.json`.
