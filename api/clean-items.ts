import type { VercelRequest, VercelResponse } from '@vercel/node';

const GEMINI_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const TIMEOUT_MS = 6000;
const MAX_ITEMS = 60;
const MAX_NAME_LENGTH = 200;

const buildPrompt = (names: string[]): string => {
  return `You are cleaning up item names extracted via OCR from restaurant receipts, for a bill-splitting app. For each input name, return a short, human-friendly dish/item name as it would appear on a menu.

Rules:
- Strip OCR noise: leading quantity numbers/brackets (e.g. "[1]", "2x"), stray price fragments, asterisks, trailing dashes/punctuation.
- Strip order modifiers and notes that aren't part of the dish name (e.g. "no sugar", "no olives", "extra spicy", "less ice", "add-on").
- Do NOT invent, merge, split, or guess items you can't identify - if a name is unclear, return your best-effort cleaned version of the same text rather than something unrelated.
- Keep it short (a few words), in natural title case.
- Return exactly ${names.length} items, in the same order as the input, as a JSON array of strings. No extra commentary.

Input items:
${JSON.stringify(names)}`;
};

async function cleanWithGemini(names: string[], apiKey: string): Promise<string[]> {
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
          responseSchema: { type: 'ARRAY', items: { type: 'STRING' } },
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
    if (!Array.isArray(cleaned) || cleaned.length !== names.length || !cleaned.every((n: unknown) => typeof n === 'string' && n.trim().length > 0)) {
      throw new Error('Gemini response shape mismatch');
    }

    return cleaned.map((n: string) => n.trim());
  } finally {
    clearTimeout(timeout);
  }
}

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
    return res.status(200).json({ cleaned: names, source: 'passthrough' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(200).json({ cleaned: names, source: 'not_configured' });
  }

  try {
    const cleaned = await cleanWithGemini(names, apiKey);
    return res.status(200).json({ cleaned, source: 'gemini' });
  } catch (error) {
    console.error('Gemini cleanup failed, falling back to original names:', error);
    return res.status(200).json({ cleaned: names, source: 'fallback' });
  }
}
