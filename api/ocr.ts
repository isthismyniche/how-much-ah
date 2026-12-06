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

  // Line reconstruction (2026-12-06, revised). First attempt: treat every decimal-money-
  // shaped token as an equally valid "this closes an item" signal, reattaching each one
  // independently to its nearest text line by Y-distance. That fixed the immediate bug
  // (home-singapore's amount column drifting into the wrong row) but left a real gap: on a
  // receipt with BOTH a unit-price and an amount column, each is price-shaped, so each
  // independently searches for its own nearest line - if the row's own description text
  // happens to split into two fragments (a separate, still-open issue), the unit price and
  // the amount can each "win" a DIFFERENT fragment, producing two bogus items instead of
  // one correct one.
  //
  // Fix: only one column should ever act as a closing signal. Cluster price-shaped tokens by
  // X-position to find the receipt's numeric columns; the RIGHTMOST one is the amount column
  // (receipts right-align the final/total figure) - only its tokens get nearest-line
  // reattachment. Tokens in any other numeric column (unit price, a decimal-formatted
  // quantity) are demoted to ordinary skeleton text: they can still end up placed somewhere
  // via the plain Y-tolerance merge below, but they can no longer independently search for
  // and claim a line, so at most one token per row can ever close an item.
  const isPriceShaped = (text: string): boolean => /^\$?\d{1,4}\.\d{2}$/.test(text);
  const allPriceShapedWords = wordObjects.filter(w => isPriceShaped(w.text));

  interface PriceColumn {
    tokens: Word[];
    avgX: number;
  }

  const clusterByX = (tokens: Word[], bandWidth: number): PriceColumn[] => {
    const sorted = [...tokens].sort((a, b) => a.x - b.x);
    const columns: Word[][] = [];
    sorted.forEach(token => {
      const lastColumn = columns[columns.length - 1];
      if (lastColumn && token.x - lastColumn[lastColumn.length - 1].x <= bandWidth) {
        lastColumn.push(token);
      } else {
        columns.push([token]);
      }
    });
    return columns.map(colTokens => ({
      tokens: colTokens,
      avgX: colTokens.reduce((sum, t) => sum + t.x, 0) / colTokens.length,
    }));
  };

  const priceColumns = clusterByX(allPriceShapedWords, 40);
  // A column formed from just one stray token isn't a real recurring column - ignore those
  // unless EVERY column is a singleton (a receipt with very few price tokens total), in
  // which case fall back to treating them all as one column (preserves today's behavior on
  // simple receipts with only one or two prices).
  const recurringColumns = priceColumns.filter(c => c.tokens.length > 1);
  const candidateColumns = recurringColumns.length > 0 ? recurringColumns : priceColumns;
  const amountColumn = candidateColumns.length > 0
    ? candidateColumns.reduce((rightmost, c) => (c.avgX > rightmost.avgX ? c : rightmost))
    : null;
  const amountTokenSet = new Set(amountColumn?.tokens ?? []);

  const priceWords = allPriceShapedWords.filter(w => amountTokenSet.has(w));
  const skeletonWords = wordObjects.filter(w => !amountTokenSet.has(w));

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

  // Attach each amount-column token to its nearest skeleton line by Y-distance (comparing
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
      // Raw words in Vision's own original order (pre-reconstruction) - needed to faithfully
      // simulate the greedy, order-dependent merge algorithm locally without redeploying.
      debugRawWords: wordObjects.map(w => ({ text: w.text, x: Math.round(w.x), y: Math.round(w.y) })),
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