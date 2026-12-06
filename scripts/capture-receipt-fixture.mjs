#!/usr/bin/env node
// Captures a receipt fixture the way a real user's browser would produce it: compresses the
// photo with the same two-pass settings as handleFileUpload in src/App.tsx, sends THAT
// (not the raw original) to the live OCR endpoint, and saves the result.
//
// This matters: Vision OCR's output is not resolution-independent - compression artifacts
// can change how it groups words into lines, sometimes merging rows that were cleanly
// separated in the original photo. A fixture captured from the uncompressed original does
// not reflect what the app actually sees in production.
//
// Usage: node scripts/capture-receipt-fixture.mjs <photo-path> <fixture-dir> [ocr-endpoint]
//   e.g. node scripts/capture-receipt-fixture.mjs ~/Downloads/receipt.jpg tests/fixtures/receipts/my-receipt
//
// Writes into <fixture-dir>: photo.jpeg (original, for reference), compressed-input.jpg (what
// was actually sent to OCR - kept so a discrepancy can be re-investigated later), raw-ocr.txt.
// It does NOT write expected.json - that still has to be hand-verified against the real receipt.

import sharp from 'sharp';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_OCR_ENDPOINT = 'https://pay-how-much-ah.vercel.app/api/ocr';

async function compressPass(inputBuffer, { maxWidthOrHeight, maxSizeMB, initialQuality }) {
  const maxBytes = maxSizeMB * 1024 * 1024;
  let quality = Math.round(initialQuality * 100);
  let buffer = await sharp(inputBuffer)
    .resize({ width: maxWidthOrHeight, height: maxWidthOrHeight, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality })
    .toBuffer();

  while (buffer.length > maxBytes && quality > 20) {
    quality -= 10;
    buffer = await sharp(inputBuffer)
      .resize({ width: maxWidthOrHeight, height: maxWidthOrHeight, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality })
      .toBuffer();
  }
  return buffer;
}

// Mirrors handleFileUpload's exact two-pass logic (src/App.tsx): first pass targets 0.5MB /
// 1500px / quality 0.7; if still over 1MB, a second pass targets 0.3MB / 1200px / quality 0.6.
async function compressLikeApp(originalBuffer) {
  const pass1 = await compressPass(originalBuffer, { maxWidthOrHeight: 1500, maxSizeMB: 0.5, initialQuality: 0.7 });
  if (pass1.length > 1_000_000) {
    return compressPass(pass1, { maxWidthOrHeight: 1200, maxSizeMB: 0.3, initialQuality: 0.6 });
  }
  return pass1;
}

async function main() {
  const [photoPath, fixtureDir, ocrEndpoint = DEFAULT_OCR_ENDPOINT] = process.argv.slice(2);
  if (!photoPath || !fixtureDir) {
    console.error('Usage: node scripts/capture-receipt-fixture.mjs <photo-path> <fixture-dir> [ocr-endpoint]');
    process.exit(1);
  }

  fs.mkdirSync(fixtureDir, { recursive: true });

  const originalBuffer = fs.readFileSync(photoPath);
  fs.copyFileSync(photoPath, path.join(fixtureDir, 'photo.jpeg'));

  console.log('Compressing like the app does...');
  const compressedBuffer = await compressLikeApp(originalBuffer);
  const meta = await sharp(compressedBuffer).metadata();
  console.log(`  -> ${meta.width}x${meta.height}, ${compressedBuffer.length} bytes`);
  fs.writeFileSync(path.join(fixtureDir, 'compressed-input.jpg'), compressedBuffer);

  console.log(`Sending to ${ocrEndpoint}...`);
  const base64 = compressedBuffer.toString('base64');
  const response = await fetch(ocrEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageData: `data:image/jpeg;base64,${base64}` }),
  });

  if (!response.ok) {
    console.error(`OCR request failed: HTTP ${response.status}`);
    process.exit(1);
  }

  const data = await response.json();
  const text = data?.ParsedResults?.[0]?.ParsedText;
  if (typeof text !== 'string') {
    console.error('No ParsedText in OCR response:', JSON.stringify(data));
    process.exit(1);
  }

  fs.writeFileSync(path.join(fixtureDir, 'raw-ocr.txt'), text);
  console.log(`OCR method: ${data.ocrMethod}`);
  console.log(`Wrote ${path.join(fixtureDir, 'raw-ocr.txt')}`);
  console.log('\n--- Raw OCR text ---');
  console.log(text);
  console.log('---------------------');
  console.log('\nNext: hand-verify against the real receipt and write expected.json (see tests/fixtures/receipts/README.md).');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
