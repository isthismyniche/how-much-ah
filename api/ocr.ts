import type { VercelRequest, VercelResponse } from '@vercel/node';
import { ImageAnnotatorClient } from '@google-cloud/vision';

// Initialize Google Vision client
let visionClient: ImageAnnotatorClient | null = null;

function getVisionClient() {
  if (!visionClient && process.env.GOOGLE_VISION_CREDENTIALS) {
    try {
      const credentials = JSON.parse(process.env.GOOGLE_VISION_CREDENTIALS);
      visionClient = new ImageAnnotatorClient({
        credentials
      });
    } catch (error) {
      console.error('Failed to initialize Google Vision client:', error);
    }
  }
  return visionClient;
}

// Google Vision OCR
async function tryGoogleVision(imageData: string, debug?: boolean) {
  const client = getVisionClient();
  if (!client) {
    throw new Error('Google Vision client not initialized');
  }

  // Remove data URL prefix if present
  const base64Data = imageData.split(',')[1] || imageData;

  const [result] = await client.textDetection({
    image: { content: base64Data }
  });

  const textAnnotations = result.textAnnotations;
  if (!textAnnotations || textAnnotations.length === 0) {
    throw new Error('No text detected');
  }

  // Skip first annotation (it's the full text)
  const words = textAnnotations.slice(1);

  // Group words by their vertical position (Y coordinate)
  interface Word {
    text: string;
    x: number;
    y: number;
    vertices: any;
  }

  const wordObjects: Word[] = words.map(word => {
    const vertices = word.boundingPoly?.vertices || [];
    const avgY = vertices.length > 0 
      ? vertices.reduce((sum: number, v: any) => sum + (v.y || 0), 0) / vertices.length
      : 0;
    const avgX = vertices.length > 0
      ? vertices.reduce((sum: number, v: any) => sum + (v.x || 0), 0) / vertices.length
      : 0;
    
    return {
      text: word.description || '',
      x: avgX,
      y: avgY,
      vertices
    };
  });

  // Column-aware line reconstruction (2026-12-06). The previous version ran every word
  // (text and numbers alike) through one flat, growing-range Y-tolerance merge. That breaks
  // on receipts with wrapped, multi-line item descriptions next to a right-aligned price
  // column (see tests/fixtures/receipts/home-singapore): ordinary per-word coordinate noise
  // on a price token is sometimes just large enough to cross into the row ABOVE instead of
  // its own row, especially when that row above is a tightly-spaced wrapped continuation
  // line. Root-caused via tests/fixtures/receipts/home-singapore/compressed-input.jpg:
  // a price token measurably closer (by Y) to the wrong row's text than its own.
  //
  // Fix: build line "skeletons" from non-price text only (its own Y-jitter is what the
  // original tolerance-based grouping handles fine), then attach each price-shaped token to
  // whichever skeleton line's mean Y is NEAREST - not just "within tolerance" of a
  // continuously-growing range - so a price can't drift into an adjacent row merely because
  // the current row's bounds happened to grow close enough to reach it.
  const isPriceShaped = (text: string): boolean => /^\$?\d{1,4}\.\d{2}$/.test(text);

  const skeletonWords = wordObjects.filter(w => !isPriceShaped(w.text));
  const priceWords = wordObjects.filter(w => isPriceShaped(w.text));

  const lines: Word[][] = [];
  const yTolerance = 15;

  skeletonWords.forEach(word => {
    let addedToLine = false;

    for (const line of lines) {
      const minY = Math.min(...line.map(w => w.y));
      const maxY = Math.max(...line.map(w => w.y));

      // Check if word is within the Y-range of this line (with tolerance)
      if (word.y >= minY - yTolerance && word.y <= maxY + yTolerance) {
        line.push(word);
        addedToLine = true;
        break;
      }
    }

    if (!addedToLine) {
      lines.push([word]);
    }
  });

  // Attach each price-shaped token to its nearest skeleton line by Y-distance (comparing
  // against that line's mean Y, which smooths ordinary per-word jitter within the line).
  // Falls back to starting its own line if nothing is plausibly close (e.g. a genuinely
  // isolated numeric line with no nearby text at all) - same as the original behavior for
  // an unmatched word.
  const maxAttachDistance = 50;

  priceWords.forEach(priceWord => {
    let bestLine: Word[] | null = null;
    let bestDistance = Infinity;

    for (const line of lines) {
      const meanY = line.reduce((sum, w) => sum + w.y, 0) / line.length;
      const distance = Math.abs(priceWord.y - meanY);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestLine = line;
      }
    }

    if (bestLine && bestDistance <= maxAttachDistance) {
      bestLine.push(priceWord);
    } else {
      lines.push([priceWord]);
    }
  });

  // Sort lines by (mean) Y position top to bottom
  lines.sort((a, b) => {
    const meanA = a.reduce((sum, w) => sum + w.y, 0) / a.length;
    const meanB = b.reduce((sum, w) => sum + w.y, 0) / b.length;
    return meanA - meanB;
  });

  // Sort words in each line by X position (left to right)
  lines.forEach(line => line.sort((a, b) => a.x - b.x));

  // Join words in each line to create text lines
  const textLines = lines.map(line => 
    line.map(w => w.text).join(' ')
  );

  const finalText = textLines.join('\n');

  // Format to match OCR.space response structure
  return {
    ParsedResults: [{
      ParsedText: finalText,
      TextOverlay: null,
      FileParseExitCode: 1,
      ErrorMessage: '',
      ErrorDetails: ''
    }],
    OCRExitCode: 1,
    IsErroredOnProcessing: false,
    ProcessingTimeInMilliseconds: '0',
    SearchablePDFURL: '',
    ocrMethod: 'google_vision_spatial',
    // Diagnostic tool (added 2026-12-06, used to root-cause the home-singapore fixture):
    // raw word boxes + how they ended up grouped into lines, for investigating future
    // row-misalignment reports. Only included when explicitly requested ({debug: true} in
    // the request body) - the app itself never reads this.
    ...(debug ? {
      debugLines: lines.map(line => line.map(w => ({ text: w.text, x: Math.round(w.x), y: Math.round(w.y) }))),
    } : {})
  };
}

// OCR.space fallback
async function tryOCRSpace(imageData: string) {
  const OCR_API_KEY = process.env.OCR_API_KEY || 'K84997741488957';

  const formData = new FormData();
  formData.append('base64Image', imageData);
  formData.append('apikey', OCR_API_KEY);
  formData.append('language', 'eng');
  formData.append('isOverlayRequired', 'false');
  formData.append('detectOrientation', 'true');
  formData.append('scale', 'true');
  formData.append('OCREngine', '2');
  formData.append('isTable', 'true');

  const response = await fetch('https://api.ocr.space/parse/image', {
    method: 'POST',
    body: formData,
  });

  if (!response.ok) {
    throw new Error(`OCR.space API error: ${response.status}`);
  }

  return await response.json();
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { imageData, debug } = req.body;

    if (!imageData) {
      return res.status(400).json({ error: 'No image data provided' });
    }

    let result;
    let ocrMethod = 'unknown';

    // Try Google Vision first
    try {
      console.log('Attempting Google Vision OCR...');
      result = await tryGoogleVision(imageData, debug === true);
      ocrMethod = 'google_vision';
      console.log('Google Vision succeeded');
    } catch (visionError) {
      // Fall back to OCR.space
      console.log('Google Vision failed, falling back to OCR.space:', visionError);
      try {
        result = await tryOCRSpace(imageData);
        ocrMethod = 'ocr_space';
        console.log('OCR.space succeeded');
      } catch (ocrSpaceError) {
        console.error('Both OCR methods failed:', ocrSpaceError);
        throw ocrSpaceError;
      }
    }

    // Add metadata about which method was used
    return res.status(200).json({
      ...result,
      ocrMethod // Include this for your analytics
    });

  } catch (error) {
    console.error('OCR Error:', error);
    return res.status(500).json({ 
      error: 'OCR processing failed',
      details: error instanceof Error ? error.message : 'Unknown error'
    });
  }
}