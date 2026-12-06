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
  raw-ocr.txt          # frozen OCR output for this receipt (see below)
  expected.json        # hand-verified ground truth - NOT just "whatever the
                       # parser currently outputs"
  photo.jpeg           # the original, uncompressed photo - for human reference
                       # only, not read by any automated test
  compressed-input.jpg # the actual bytes that were sent to OCR (see below) -
                       # kept so a discrepancy can be re-investigated later
                       # without re-deriving it from scratch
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
  "notes": "optional free-text note, e.g. about the receipt's format",
  "knownLimitations": [
    "optional list of specific things the parser currently gets wrong on this receipt -",
    "documented, NOT asserted. Keeps the gap visible without making CI red for something",
    "we've deliberately decided not to chase."
  ]
}
```

`items` only lists items where the parser gets BOTH the name and price exactly
right - that's the actual regression-guarded baseline. Prices are matched to
1 cent of tolerance; names must match exactly. An item with a known artifact
(a wrapped/truncated name, a mislabeled name, a spurious extra item) belongs
in `knownLimitations` instead, as a plain description - visible, honest, but
not something that fails the build every time it's still true tomorrow.

`items`/`total`/`serviceChargeDetected`/etc. are all optional - only assert
what you've actually verified against the real receipt.

## Why frozen OCR text, not the photo

Tests run against `raw-ocr.txt`, not the photo itself - re-running live OCR
on every test run would be slow, cost money, and be non-deterministic
(OCR engines change over time).

## Why `raw-ocr.txt` must come from the COMPRESSED image, not the original

This bit is important and was gotten wrong once already (2026-12-06): the
live app always compresses a photo client-side (`browser-image-compression`,
~1500px / quality 0.7, a second pass to ~1200px / quality 0.6 if still over
1MB) **before** sending it to OCR - never the original. Google Vision's
output is not resolution-independent: compression artifacts can change how
it groups words into lines, sometimes merging rows that read cleanly in the
original photo. A `raw-ocr.txt` captured from the uncompressed original does
not reliably reflect what the app actually sees in production, and can miss
real bugs entirely (or report one that isn't reproducible with real traffic).

To add a new fixture from a real photo, use the capture script - it
replicates the app's exact compression settings before calling OCR:

```bash
node scripts/capture-receipt-fixture.mjs <photo-path> tests/fixtures/receipts/<name>
```

This writes `photo.jpeg`, `compressed-input.jpg`, and `raw-ocr.txt` into the
fixture folder and prints the result. It does NOT write `expected.json` -
that still has to be hand-verified against the real receipt, by a human
looking at the photo, not by trusting whatever the parser output looks like.

(The alternative - uploading through the running app and copying the
`=== RAW OCR OUTPUT ===` block from the browser console - also captures the
real compressed path, since that's what the app itself sends, and is the
more exact option. The script uses `sharp` (Node-native) rather than the
app's actual `browser-image-compression` (browser-only, Canvas-based) to
approximate the same resize+quality settings - close enough to reproduce
compression-induced OCR issues, but not guaranteed byte-identical to what a
real browser would produce for the same photo.)
