import type { VercelRequest, VercelResponse } from '@vercel/node';

const GEMINI_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const TIMEOUT_MS = 6000;
const MAX_ITEMS = 60;
const MAX_NAME_LENGTH = 200;

interface CleanedEntry {
  name: string;
  notAnItem: boolean;
}

const buildPrompt = (names: string[]): string => {
  return `You are cleaning up item lines extracted via OCR from restaurant receipts, for a bill-splitting app. Some lines are genuine purchased items (food/drink/merchandise); others are things OCR mistakenly picked up as if they were items - e.g. subtotal, service charge, tax/GST, payment method (Visa/Mastercard/NETS/PayNow), cash/change, table/order number, cashier/operator name, receipt metadata.

For each input line, return an object with:
- "name": a short, human-friendly cleaned name as it would appear on a menu. Strip OCR noise (leading quantity numbers/brackets, stray price fragments, asterisks, trailing punctuation) and order modifiers/notes ("no sugar", "extra spicy", "add-on"). If the line isn't a real item, still return your best-effort cleaned version of the text - never invent unrelated text.
- "notAnItem": true only if you are fairly confident this line is NOT a purchased item (it's a payment/total/tax/metadata line instead). Default to false when unsure.

Do NOT invent, merge, split, or guess items you can't identify.

Return exactly ${names.length} objects, in the same order as the input, as a JSON array. No extra commentary.

Input items:
${JSON.stringify(names)}`;
};

async function cleanWithGemini(names: string[], apiKey: string): Promise<CleanedEntry[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const response = await fetch(`${GEMINI_URL}?key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts: [{ text: buildPrompt(names) }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                name: { type: 'STRING' },
                notAnItem: { type: 'BOOLEAN' },
              },
              required: ['name', 'notAnItem'],
            },
          },
          temperature: 0.1,
        },
      }),
    });

    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      throw new Error(`Gemini API error: ${response.status} - ${bodyText.slice(0, 500)}`);
    }

    const data = await response.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (typeof text !== 'string') {
      throw new Error('No text in Gemini response');
    }

    const cleaned = JSON.parse(text);
    const isValidEntry = (entry: unknown): entry is CleanedEntry =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof (entry as CleanedEntry).name === 'string' &&
      (entry as CleanedEntry).name.trim().length > 0 &&
      typeof (entry as CleanedEntry).notAnItem === 'boolean';

    if (!Array.isArray(cleaned) || cleaned.length !== names.length || !cleaned.every(isValidEntry)) {
      throw new Error('Gemini response shape mismatch');
    }

    return cleaned.map((entry: CleanedEntry) => ({ name: entry.name.trim(), notAnItem: entry.notAnItem }));
  } finally {
    clearTimeout(timeout);
  }
}

const passthroughResult = (names: string[]): CleanedEntry[] =>
  names.map((name) => ({ name, notAnItem: false }));

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { names } = req.body;

  if (!Array.isArray(names) || names.length === 0 || !names.every((n) => typeof n === 'string')) {
    return res.status(400).json({ error: 'names must be a non-empty string array' });
  }

  if (names.length > MAX_ITEMS || names.some((n: string) => n.length > MAX_NAME_LENGTH)) {
    // Not worth the round trip / cost for an abnormally large payload - just pass through.
    return res.status(200).json({ cleaned: passthroughResult(names), source: 'passthrough' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(200).json({ cleaned: passthroughResult(names), source: 'not_configured' });
  }

  try {
    const cleaned = await cleanWithGemini(names, apiKey);
    return res.status(200).json({ cleaned, source: 'gemini' });
  } catch (error) {
    console.error('Gemini cleanup failed, falling back to original names:', error);
    return res.status(200).json({ cleaned: passthroughResult(names), source: 'fallback' });
  }
}
