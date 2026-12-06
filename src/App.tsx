import React, { useState, useRef } from 'react';
import { Upload, ArrowLeft, Check, AlertCircle, Trash2, QrCode, Share2, ChevronDown, Download } from 'lucide-react';
import imageCompression from 'browser-image-compression';
import { useEffect } from 'react';
import QRCode from 'qrcode';
import { initGA, tracking } from './analytics';
import { buildPayNowPayload, isValidSgMobile, normalizeSgMobile } from './lib/paynow';

interface ReceiptItem {
  id: string;
  name: string;
  price: number;
  assignedTo: string[];
  flaggedForReview?: boolean;
}

interface Person {
  name: string;
}

interface Receipt {
  id: string;
  items: ReceiptItem[];
  payer: string;
  serviceChargeEnabled: boolean;
  serviceChargePercent: number;
  gstEnabled: boolean;
  gstPercent: number;
  uploadedImage: string;
  ocrDetectedTotal?: number;
}

// Shared by parseReceiptText's item/price matching and parseReceiptMetadata's total
// detection: finds a standalone "$X.XX"-shaped line within a few lines of `index`,
// searching backward then forward. `maxPrice` is exclusive and differs by caller - an
// individual line item is sanity-bounded well under $500, but a receipt's grand total
// legitimately isn't (a big group bill), so metadata detection passes a much higher bound.
const findNearbyPrice = (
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

export default function App() {
  useEffect(() => {
    initGA();
    tracking.reachedStep(1);
    setStepsVisited(new Set([1]));
    // Check for donation success/cancel
    const urlParams = new URLSearchParams(window.location.search);
    const donation = urlParams.get('donation');
    
    if (donation === 'success') {
      alert('Thank you so much for your support! 🙏');
      // Clean up URL
      window.history.replaceState({}, '', window.location.pathname);
    } else if (donation === 'cancelled') {
      // Silently clean up URL
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, [])

  const [step, setStep] = useState(1);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [currentReceiptIndex, setCurrentReceiptIndex] = useState(0);
  const [people, setPeople] = useState<Person[]>([]);
  const [newPersonName, setNewPersonName] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [ocrProgress, setOcrProgress] = useState(0);
  const [error, setError] = useState('');
  const [showCopyConfirm, setShowCopyConfirm] = useState(false);
  const [includeBreakdown, setIncludeBreakdown] = useState(false); 
  const [stepsVisited, setStepsVisited] = useState<Set<number>>(new Set());
  const [showDonationModal, setShowDonationModal] = useState(false);
  const [donationAmount, setDonationAmount] = useState(6);
  const [donationLoading, setDonationLoading] = useState(false);
  const [showAboutModal, setShowAboutModal] = useState(false);
  const [creditorPhones, setCreditorPhones] = useState<{ [name: string]: string }>({});
  const [qrGeneratingKey, setQrGeneratingKey] = useState<string | null>(null);
  const [savingAllQr, setSavingAllQr] = useState(false);
  const [showPaynowSection, setShowPaynowSection] = useState(false);
  const [showReconcileModal, setShowReconcileModal] = useState(false);
  // Bumped on "Start Over" so an in-flight handleFileUpload call (OCR/cleanup) that resolves
  // afterward can tell it's stale and skip writing its result back into the just-reset state.
  const uploadSessionRef = useRef(0);

  const setStepWithTracking = (newStep: number) => {
    setStep(newStep);
    window.scrollTo({ top: 0 });
    if (!stepsVisited.has(newStep)) {
      tracking.reachedStep(newStep);
      setStepsVisited(prev => new Set(prev).add(newStep));
    }
  };

  const createDefaultReceipt = (): Receipt => ({
    id: `receipt-${Date.now()}`,
    items: [],
    payer: '',
    serviceChargeEnabled: false,
    serviceChargePercent: 10,
    gstEnabled: false,
    gstPercent: 9,
    uploadedImage: ''
  });

  const getCurrentReceipt = (): Receipt => {
    return receipts[currentReceiptIndex] || createDefaultReceipt();
  };

  const currentReceipt = getCurrentReceipt();

  // Uses the functional setState form so sequential calls within one async handler (e.g.
  // handleFileUpload setting uploadedImage, then later items+metadata) always build on each
  // other rather than on a stale `receipts` snapshot captured when the handler started.
  const updateCurrentReceipt = (updates: Partial<Receipt>) => {
    setReceipts(prevReceipts => {
      const newReceipts = [...prevReceipts];
      newReceipts[currentReceiptIndex] = {
        ...(newReceipts[currentReceiptIndex] || createDefaultReceipt()),
        ...updates
      };
      return newReceipts;
    });
  };

  const parseReceiptText = (text: string): ReceiptItem[] => {
    const items: ReceiptItem[] = [];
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

  interface ReceiptMetadata {
    total?: number;
    serviceChargeDetected: boolean;
    serviceChargePercent?: number;
    gstDetected: boolean;
    gstPercent?: number;
  }

  // Best-effort extraction of the receipt's own printed Total/Service Charge/GST,
  // purely from keyword + regex matching on the raw OCR text (no LLM, no cost).
  // Used only as a soft signal - a missed/garbled line just means we skip the check,
  // never a wrong auto-correction of anything.
  const parseReceiptMetadata = (text: string): ReceiptMetadata => {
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
      if (/\btotal\b/.test(lower) && !isSubtotal && !isNonCurrencyTotal) {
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

  // Best-effort name cleanup + non-item flagging via Gemini
  // (e.g. "[1] Salmon Steak -no sugar" -> "Salmon Steak", "VISA ****1234" -> flagged).
  // Awaited before items are ever shown, so there's no pop/flash once the user sees them.
  // Never touches price and never removes an item - flags are just a hint shown in the UI,
  // and dismissable there. Returns the original items unchanged on any failure.
  const cleanUpItemNames = async (items: ReceiptItem[]): Promise<ReceiptItem[]> => {
    // Bounds the wait even if the serverless function itself is slow to start or never
    // responds - the server's own 6s Gemini timeout only covers the call *inside* the
    // function, not a cold start or network issue reaching it in the first place. Now that
    // this call is awaited before items are shown, an unbounded hang would otherwise freeze
    // the OCR spinner indefinitely.
    const controller = new AbortController();
    const clientTimeout = setTimeout(() => controller.abort(), 9000);
    try {
      const response = await fetch('/api/clean-items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ names: items.map(i => i.name) }),
        signal: controller.signal,
      });
      if (!response.ok) return items;

      const data = await response.json();
      const cleaned = data.cleaned;
      const isValidShape =
        data.source === 'gemini' &&
        Array.isArray(cleaned) &&
        cleaned.length === items.length &&
        cleaned.every((c: unknown) =>
          typeof c === 'object' && c !== null &&
          typeof (c as { name?: unknown }).name === 'string' &&
          typeof (c as { notAnItem?: unknown }).notAnItem === 'boolean'
        );

      // Guards against a stale cached client talking to a newer/older API shape (or vice
      // versa) - if the response doesn't look exactly as expected, keep the original names
      // rather than risk corrupting them.
      if (!isValidShape) return items;

      tracking.itemNamesCleaned(items.length);
      const flaggedCount = cleaned.filter((c: { notAnItem: boolean }) => c.notAnItem).length;
      if (flaggedCount > 0) tracking.itemsFlaggedForReview(flaggedCount);

      return items.map((item, idx) => ({
        ...item,
        name: cleaned[idx].name,
        flaggedForReview: cleaned[idx].notAnItem,
      }));
    } catch {
      return items;
    } finally {
      clearTimeout(clientTimeout);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
  
    setError('');
    setOcrProgress(0);
  
    const validTypes = ['image/jpeg', 'image/jpg', 'image/png'];
    if (!validTypes.includes(file.type)) {
      setError('Please upload JPG or PNG');
      return;
    }
  
    if (file.size > 10 * 1024 * 1024) {
      setError('File must be under 10MB');
      return;
    }
  
    if (step === 1) {
      setStepWithTracking(2);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    setIsProcessing(true);
    const mySession = uploadSessionRef.current;
    const isStale = () => uploadSessionRef.current !== mySession;
    tracking.ocrStarted();
    // After OCR starts
    if (currentReceiptIndex === 0) {
      tracking.firstReceiptOCR();
    } else {
      tracking.additionalReceiptOCR(currentReceiptIndex + 1);
    }

    try {
      const options = {
        maxSizeMB: 0.5,
        maxWidthOrHeight: 1500,
        useWebWorker: true,
        fileType: 'image/jpeg',
        initialQuality: 0.7
      };
      
      const compressedFile = await imageCompression(file, options);
      
      let finalFile = compressedFile;
      
      if (compressedFile.size > 1000000) {
        const options2 = {
          maxSizeMB: 0.3,
          maxWidthOrHeight: 1200,
          useWebWorker: true,
          fileType: 'image/jpeg',
          initialQuality: 0.6
        };
        finalFile = await imageCompression(compressedFile, options2);
      }
      
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result as string);
        reader.onerror = reject;
        reader.readAsDataURL(finalFile);
      });
      
      const originalBase64 = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result as string);
        reader.readAsDataURL(file);
      });
      
      if (isStale()) return;
      updateCurrentReceipt({ uploadedImage: originalBase64 });

      const response = await fetch('/api/ocr', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ imageData: base64 }),
      });
  
      if (!response.ok) {
        throw new Error(`API error: ${response.status}`);
      }
  
      const result = await response.json();
      
      if (result.IsErroredOnProcessing) {
        throw new Error(result.ErrorMessage || 'OCR failed');
      }
  
      if (!result.ParsedResults || result.ParsedResults.length === 0) {
        throw new Error('No text found in image');
      }
  
      const extractedText = result.ParsedResults[0].ParsedText;
      console.log('=== RAW OCR OUTPUT ===');
      console.log(extractedText);
      console.log('=== END RAW OUTPUT ===');

      const parsedItems = parseReceiptText(extractedText);
      console.log('=== PARSED ITEMS ===');
      console.log(parsedItems);
      console.log('=== END PARSED ITEMS ===');

      const metadata = parseReceiptMetadata(extractedText);
      const metadataUpdates: Partial<Receipt> = {
        ocrDetectedTotal: metadata.total,
        serviceChargeEnabled: metadata.serviceChargeDetected || currentReceipt.serviceChargeEnabled,
        serviceChargePercent: metadata.serviceChargePercent ?? currentReceipt.serviceChargePercent,
        gstEnabled: metadata.gstDetected || currentReceipt.gstEnabled,
        gstPercent: metadata.gstPercent ?? currentReceipt.gstPercent,
      };

      if (parsedItems.length === 0) {
        tracking.ocrFailed('No items found');
        if (!isStale()) {
          setError('No items found. Add manually below.');
          updateCurrentReceipt({ items: [], ...metadataUpdates });
        }
      } else {
        tracking.ocrSuccess(parsedItems.length);
        const cleanedItems = await cleanUpItemNames(parsedItems);
        if (!isStale()) {
          updateCurrentReceipt({ items: cleanedItems, ...metadataUpdates });
        }
      }

    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Unknown error';
      tracking.ocrFailed(errorMsg);
      if (!isStale()) {
        setError(`OCR failed: ${errorMsg}. Please add items manually.`);
        // Clear any ocrDetectedTotal left over from an earlier successful scan on this
        // receipt slot - otherwise a stale total can falsely trigger the reconciliation
        // check against items the user is about to enter by hand.
        updateCurrentReceipt({ items: [], ocrDetectedTotal: undefined });
      }
    } finally {
      if (!isStale()) {
        setIsProcessing(false);
        setOcrProgress(0);
      }
    }
  };
  
  const addPerson = () => {
    const trimmedName = newPersonName.trim();
    if (!trimmedName) return;
    
    if (people.some(p => p.name.toLowerCase() === trimmedName.toLowerCase())) {
      setError('Person already exists');
      return;
    }
    
    const newPeople = [...people, { name: trimmedName }];
    setPeople(newPeople);
    tracking.personAdded(newPeople.length);
    setNewPersonName('');
    setError('');
  };

  const removePerson = (name: string) => {
    if (currentReceiptIndex > 0) {
      setError('Cannot remove original party members');
      return;
    }

    const affectedReceipts = receipts
      .map((receipt, idx) => ({ idx, receipt }))
      .filter(({ idx, receipt }) =>
        idx !== currentReceiptIndex &&
        (receipt.payer === name || receipt.items.some(item => item.assignedTo.includes(name)))
      )
      .map(({ idx }) => idx + 1);

    if (affectedReceipts.length > 0) {
      setError(`Cannot remove ${name} - already assigned items or set as payer in Receipt ${affectedReceipts.join(', ')}. Unassign them there first.`);
      return;
    }

    setPeople(people.filter(p => p.name !== name));

    const newReceipts = receipts.map(receipt => ({
      ...receipt,
      items: receipt.items.map(item => ({
        ...item,
        assignedTo: item.assignedTo.filter(p => p !== name)
      })),
      payer: receipt.payer === name ? '' : receipt.payer
    }));
    setReceipts(newReceipts);
    setError('');
  };

  const addItem = () => {
    tracking.itemAddedManually();
    updateCurrentReceipt({
      items: [...currentReceipt.items, {
        id: `manual-${Date.now()}`,
        name: '',
        price: 0,
        assignedTo: []
      }]
    });
  };

  const updateItem = (id: string, field: 'name' | 'price', value: string | number) => {
    updateCurrentReceipt({
      items: currentReceipt.items.map(item =>
        item.id === id ? { ...item, [field]: value } : item
      )
    });
  };

  const dismissItemFlag = (id: string) => {
    tracking.itemFlagDismissed();
    updateCurrentReceipt({
      items: currentReceipt.items.map(item =>
        item.id === id ? { ...item, flaggedForReview: false } : item
      )
    });
  };

  const deleteItem = (id: string) => {
    tracking.itemDeleted();
    updateCurrentReceipt({
      items: currentReceipt.items.filter(item => item.id !== id)
    });
  };

  const togglePersonAssignment = (itemId: string, personName: string) => {
    updateCurrentReceipt({
      items: currentReceipt.items.map(item => {
        if (item.id !== itemId) return item;
        const isAssigned = item.assignedTo.includes(personName);
        const newAssignedTo = isAssigned
          ? item.assignedTo.filter(p => p !== personName)
          : [...item.assignedTo, personName];
        
        if (!isAssigned) {
          tracking.itemAssigned(newAssignedTo.length);
        }
        
        return {
          ...item,
          assignedTo: newAssignedTo
        };
      })
    });
  };

  const calculateReceiptTotal = (receipt: Receipt): number => {
    const subtotal = receipt.items.reduce((sum, item) => sum + (item.price || 0), 0);
    let total = subtotal;
    
    if (receipt.serviceChargeEnabled) {
      total += subtotal * (receipt.serviceChargePercent / 100);
    }
    
    if (receipt.gstEnabled) {
      const baseAmount = receipt.serviceChargeEnabled 
        ? subtotal * (1 + receipt.serviceChargePercent / 100)
        : subtotal;
      total += baseAmount * (receipt.gstPercent / 100);
    }
    
    return total;
  };

  const proceedToPayerStep = () => {
    if (currentReceiptIndex === 0) {
      tracking.completedFirstReceipt();
    }
    updateCurrentReceipt({ payer: currentReceipt.payer });
    setStepWithTracking(3);
  };

  // Soft, dismissable check: only fires if we actually detected a printed total on the
  // receipt AND it disagrees with what the (possibly already-edited) items add up to.
  // Never blocks - "Continue anyway" always works. Expected to legitimately mismatch
  // before service charge/GST are toggled on, which is why this is a gate on Continue,
  // not a constant banner.
  const handleNextFromItems = () => {
    if (people.length === 0) {
      setError('Add at least one person');
      return;
    }
    if (currentReceipt.items.length === 0) {
      setError('Add at least one item');
      return;
    }
    setError('');

    const detected = currentReceipt.ocrDetectedTotal;
    if (detected !== undefined) {
      const calculated = calculateReceiptTotal(currentReceipt);
      const mismatch = Math.abs(calculated - detected) > Math.max(0.05, detected * 0.01);
      if (mismatch) {
        tracking.reconciliationMismatchShown();
        setShowReconcileModal(true);
        return;
      }
    }

    proceedToPayerStep();
  };

  const validateStep3 = (): boolean => {
    if (!currentReceipt.payer) {
      setError('Please select who paid');
      return false;
    }
    setError('');
    return true;
  };

  const validateStep4 = (): boolean => {
    const unassigned = currentReceipt.items.filter(item => item.assignedTo.length === 0);
    if (unassigned.length > 0) {
      setError(`Assign people to: ${unassigned.map(i => i.name).join(', ')}`);
      return false;
    }
    setError('');
    return true;
  };

  const getPeopleWithNoItems = (): string[] => {
    return people
      .filter(p => !currentReceipt.items.some(item => item.assignedTo.includes(p.name)))
      .map(p => p.name);
  };

  const addAnotherReceipt = () => {
    if (receipts.length >= 3) {
      setError('Maximum of 3 receipts supported');
      return;
    }
    
    tracking.receiptAdded(receipts.length + 1);
    setCurrentReceiptIndex(receipts.length);
    setStepWithTracking(2);
    setError('');
  };

  const navigateToReceipt = (index: number) => {
    setCurrentReceiptIndex(index);
    setStepWithTracking(2);
    setError('');
  };

  // Shared by the text summary and the PayNow QR section, so both always agree on who owes whom.
  const calculateTransfers = (): { from: string; to: string; amount: number }[] => {
    const personConsumption: { [name: string]: number } = {};
    people.forEach(person => {
      personConsumption[person.name] = 0;
    });

    receipts.forEach(receipt => {
      receipt.items.forEach(item => {
        item.assignedTo.forEach(personName => {
          const shareAmount = item.price / item.assignedTo.length;
          personConsumption[personName] += shareAmount;
        });
      });

      people.forEach(person => {
        let personSubtotal = 0;
        receipt.items.forEach(item => {
          if (item.assignedTo.includes(person.name)) {
            const shareAmount = item.price / item.assignedTo.length;
            personSubtotal += shareAmount;
          }
        });

        if (receipt.serviceChargeEnabled) {
          personConsumption[person.name] += personSubtotal * (receipt.serviceChargePercent / 100);
        }

        if (receipt.gstEnabled) {
          const scAmount = receipt.serviceChargeEnabled
            ? personSubtotal * (receipt.serviceChargePercent / 100)
            : 0;
          personConsumption[person.name] += (personSubtotal + scAmount) * (receipt.gstPercent / 100);
        }
      });
    });

    const personPaid: { [name: string]: number } = {};
    people.forEach(person => {
      personPaid[person.name] = 0;
    });

    receipts.forEach(receipt => {
      if (receipt.payer) {
        personPaid[receipt.payer] += calculateReceiptTotal(receipt);
      }
    });

    const netPositions: { [name: string]: number } = {};
    people.forEach(person => {
      netPositions[person.name] = personPaid[person.name] - personConsumption[person.name];
    });

    const creditors = people.filter(p => netPositions[p.name] > 0.01)
      .map(p => ({ name: p.name, amount: netPositions[p.name] }))
      .sort((a, b) => b.amount - a.amount);

    const debtors = people.filter(p => netPositions[p.name] < -0.01)
      .map(p => ({ name: p.name, amount: -netPositions[p.name] }))
      .sort((a, b) => b.amount - a.amount);

    const transfers: { from: string; to: string; amount: number }[] = [];

    const creditorsCopy = creditors.map(c => ({ ...c }));
    const debtorsCopy = debtors.map(d => ({ ...d }));

    debtorsCopy.forEach(debtor => {
      let remaining = debtor.amount;

      for (const creditor of creditorsCopy) {
        if (remaining < 0.01) break;
        if (creditor.amount < 0.01) continue;

        const transferAmount = Math.min(remaining, creditor.amount);
        transfers.push({
          from: debtor.name,
          to: creditor.name,
          amount: transferAmount
        });

        remaining -= transferAmount;
        creditor.amount -= transferAmount;
      }
    });

    return transfers;
  };

  const generateSummaryText = (withBreakdown: boolean = true): string => {
    const personPaid: { [name: string]: number } = {};
    people.forEach(person => {
      personPaid[person.name] = 0;
    });

    receipts.forEach(receipt => {
      if (receipt.payer) {
        personPaid[receipt.payer] += calculateReceiptTotal(receipt);
      }
    });

    const transfers = calculateTransfers();

    let summary = '💰 Payment Summary:\n';
    
    if (transfers.length === 0) {
      summary += '\nAll settled! No transfers needed.\n';
    } else {
      transfers.forEach(t => {
        summary += `${t.from} → ${t.to}: $${t.amount.toFixed(2)}\n`;
      });
    }

    summary += '\n💳 Payments Made:\n';
    people.forEach(person => {
      if (personPaid[person.name] > 0) {
        summary += `${person.name} paid $${personPaid[person.name].toFixed(2)}\n`;
      }
    });

    if (withBreakdown) {
      summary += '\n📋 Breakdown by Receipt:\n';
      
      receipts.forEach((receipt, receiptIndex) => {
        summary += `\n[Receipt ${receiptIndex + 1}]\n`;
        
        people.forEach(person => {
          const personItems: { name: string; amount: number; percentage?: number }[] = [];
          let personSubtotal = 0;

          receipt.items.forEach(item => {
            if (item.assignedTo.includes(person.name)) {
              const shareCount = item.assignedTo.length;
              const shareAmount = item.price / shareCount;
              personSubtotal += shareAmount;

              personItems.push({
                name: item.name,
                amount: shareAmount,
                percentage: shareCount > 1 ? Math.round(100 / shareCount) : undefined
              });
            }
          });

          if (personItems.length === 0) return;

          let line = `${person.name}: `;
          
          personItems.forEach((item, idx) => {
            if (idx > 0) line += ', ';
            line += `${item.name} ($${item.amount.toFixed(2)}`;
            if (item.percentage) {
              const numPeople = Math.round(100 / item.percentage);
              const splitText = numPeople === 2 ? 'split between two' : `split among ${numPeople}`;
              line += ` - ${splitText}`;
            }
            line += ')';
          });

          let personSc = 0;
          let personGst = 0;

          if (receipt.serviceChargeEnabled) {
            personSc = personSubtotal * (receipt.serviceChargePercent / 100);
          }

          if (receipt.gstEnabled) {
            personGst = (personSubtotal + personSc) * (receipt.gstPercent / 100);
          }

          if (personSc > 0 || personGst > 0) {
            line += `, SC+GST ($${(personSc + personGst).toFixed(2)})`;
          }

          const personTotal = personSubtotal + personSc + personGst;
          line += ` = $${personTotal.toFixed(2)}`;
          summary += line + '\n';
        });

        summary += `Receipt ${receiptIndex + 1} Total: $${calculateReceiptTotal(receipt).toFixed(2)}\n`;
      });
    }

    summary += '\n---\nGenerated by Pay How Much Ah, a web app by Manish Nair. Try it out at https://pay-how-much-ah.vercel.app';
    
    return summary;
  };

  const copyToClipboard = () => {
    navigator.clipboard.writeText(generateSummaryText(includeBreakdown));
    tracking.summaryCopied();
    setShowCopyConfirm(true);
    setTimeout(() => setShowCopyConfirm(false), 2000);
  };

  const getReceiptIndicator = (): string => {
    if (receipts.length === 0) return '';
    
    const currentReceiptExists = receipts[currentReceiptIndex] !== undefined;
    
    if (!currentReceiptExists) {
      return `Receipt ${currentReceiptIndex + 1}`;
    }
    
    if (receipts.length === 1) return 'Receipt 1';
    return `Receipt ${currentReceiptIndex + 1} of ${receipts.length}`;
  };

  const handleDonation = async (amount: number) => {
    setDonationLoading(true);
    try {
      const response = await fetch('/api/create-donation-session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ amount }),
      });
  
      const data = await response.json();
  
      if (data.url) {
        // Redirect to Stripe Checkout
        window.location.href = data.url;
      } else {
        alert('Failed to initiate donation. Please try again.');
        setDonationLoading(false);
      }
    } catch (error) {
      console.error('Donation error:', error);
      alert('Failed to initiate donation. Please try again.');
      setDonationLoading(false);
    }
  };

  const buildPayNowQrImage = async (transfer: { from: string; to: string; amount: number }, mobile: string): Promise<Blob> => {
    const payload = buildPayNowPayload({
      mobile,
      amount: transfer.amount,
      recipientName: transfer.to,
      reference: `From ${transfer.from}`,
    });

    const qrCanvas = document.createElement('canvas');
    await QRCode.toCanvas(qrCanvas, payload, { width: 360, margin: 1 });

    const composite = document.createElement('canvas');
    composite.width = 440;
    composite.height = 620;
    const ctx = composite.getContext('2d');
    if (!ctx) throw new Error('Canvas not supported');

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, composite.width, composite.height);
    ctx.textAlign = 'center';

    // Payer's name is the most prominent line - so whoever this image is sent to can
    // immediately recognise it's theirs, and the sender can tell images apart at a glance.
    ctx.fillStyle = '#111827';
    ctx.font = 'bold 40px sans-serif';
    ctx.fillText(transfer.from, composite.width / 2, 58);

    ctx.font = '22px sans-serif';
    ctx.fillStyle = '#374151';
    ctx.fillText(`Pay ${transfer.to}`, composite.width / 2, 95);

    ctx.font = 'bold 34px sans-serif';
    ctx.fillStyle = '#111827';
    ctx.fillText(`$${transfer.amount.toFixed(2)}`, composite.width / 2, 138);

    ctx.drawImage(qrCanvas, (composite.width - 360) / 2, 165, 360, 360);

    ctx.font = '14px sans-serif';
    ctx.fillStyle = '#6b7280';
    ctx.fillText('Scan or upload to your banking app', composite.width / 2, 555);

    ctx.font = '12px sans-serif';
    ctx.fillStyle = '#9ca3af';
    ctx.fillText('Generated with Pay How Much Ah', composite.width / 2, 585);
    ctx.fillText('Try it out at pay-how-much-ah.vercel.app', composite.width / 2, 602);

    return new Promise((resolve, reject) => {
      composite.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Could not create image'));
      }, 'image/png');
    });
  };

  // Prefers the native share sheet (lets the user save straight to Photos/Camera Roll,
  // or send directly via Messages/WhatsApp) and falls back to a plain file download
  // on browsers/desktops without Web Share file support.
  const payNowFilename = (transfer: { to: string; amount: number }): string =>
    `paynow-${transfer.to}-${transfer.amount.toFixed(2)}.png`.replace(/\s+/g, '-');

  // Shared by sharePayNowQr and saveAllPayNowQr: prefers the native share sheet (lets the
  // user save straight to Photos/Camera Roll, or send directly via Messages/WhatsApp) for
  // one or many files at once, and falls back to a plain file download per file otherwise.
  // Just the file(s) - no title/text - since some share targets (e.g. Telegram) attach those
  // as a visible caption, and all context (recipient, amount, sender) is already on the image.
  const shareOrDownloadFiles = async (files: File[]): Promise<void> => {
    if (navigator.canShare && navigator.canShare({ files })) {
      try {
        await navigator.share({ files });
      } catch (shareErr) {
        // AbortError = user dismissed the share sheet - not a real failure.
        if (shareErr instanceof Error && shareErr.name !== 'AbortError') {
          throw shareErr;
        }
        return;
      }
    } else {
      files.forEach((file) => {
        const url = URL.createObjectURL(file);
        const link = document.createElement('a');
        link.href = url;
        link.download = file.name;
        link.click();
        URL.revokeObjectURL(url);
      });
    }
    tracking.paynowQrGenerated();
  };

  const sharePayNowQr = async (transfer: { from: string; to: string; amount: number }) => {
    const rawPhone = creditorPhones[transfer.to] || '';
    const mobile = normalizeSgMobile(rawPhone);
    if (!mobile) {
      setError(`Enter a valid Singapore mobile number for ${transfer.to}`);
      return;
    }

    const transferKey = `${transfer.from}-${transfer.to}`;
    setQrGeneratingKey(transferKey);
    setError('');

    try {
      const blob = await buildPayNowQrImage(transfer, mobile);
      const file = new File([blob], payNowFilename(transfer), { type: 'image/png' });
      await shareOrDownloadFiles([file]);
    } catch (err) {
      setError('Could not generate QR code. Please try again.');
      console.error('PayNow QR generation failed:', err);
    } finally {
      setQrGeneratingKey(null);
    }
  };

  // Shares every transfer that already has a valid phone number entered, in one go.
  // On mobile, sharing multiple images via navigator.share() surfaces a "Save All" option
  // in the native sheet, saving them all to Camera Roll in a single tap. Falls back to
  // downloading each file individually where multi-file Web Share isn't supported.
  const saveAllPayNowQr = async (transfers: { from: string; to: string; amount: number }[]) => {
    const readyTransfers = transfers.filter(t => isValidSgMobile(creditorPhones[t.to] || ''));
    if (readyTransfers.length === 0) {
      setError('Enter at least one valid PayNow number above first');
      return;
    }

    setSavingAllQr(true);
    setError('');

    try {
      // Each transfer's QR is independent - build them all concurrently rather than
      // waiting for each canvas render to finish before starting the next.
      const files = (await Promise.all(
        readyTransfers.map(async (transfer) => {
          const mobile = normalizeSgMobile(creditorPhones[transfer.to] || '');
          if (!mobile) return null;
          const blob = await buildPayNowQrImage(transfer, mobile);
          return new File([blob], payNowFilename(transfer), { type: 'image/png' });
        })
      )).filter((f): f is File => f !== null);

      if (files.length === 0) throw new Error('No QR codes could be generated');

      await shareOrDownloadFiles(files);
    } catch (err) {
      setError('Could not generate QR codes. Please try again.');
      console.error('Save all PayNow QR failed:', err);
    } finally {
      setSavingAllQr(false);
    }
  };

  return (
    <div className="min-h-screen bg-gray-50 py-8 px-4">
      <div className="max-w-2xl mx-auto">
        <div className="text-center mb-8">
          <h1 
            className="text-4xl font-bold text-gray-900 mb-2 cursor-pointer hover:text-gray-700 transition"
            onClick={() => {
              if (window.confirm('Start over? This will clear all data.')) {
                tracking.startedOver();
                uploadSessionRef.current += 1;
                setStep(1);
                setReceipts([]);
                setCurrentReceiptIndex(0);
                setPeople([]);
                setNewPersonName('');
                setIsProcessing(false);
                setOcrProgress(0);
                setError('');
                setShowCopyConfirm(false);
                setCreditorPhones({});
                setShowPaynowSection(false);
                setShowReconcileModal(false);
                setQrGeneratingKey(null);
                setSavingAllQr(false);
              }
            }}
          >
            Pay How Much Ah?
          </h1>
          <p className="text-gray-600">Split the cost easily - up to 3 receipts</p>
          <button
            onClick={() => setShowDonationModal(true)}
            className="mt-3 text-sm text-gray-500 hover:text-gray-700 transition"
          >
            ❤️ Support this project
          </button>
          <span className="text-gray-300">•</span>
          <button
            onClick={() => setShowAboutModal(true)}
            className="text-sm text-gray-500 hover:text-gray-700 transition"
          >
            ℹ️ About
          </button>
        </div>
        
        <div className="flex justify-between mb-8">
          {[1, 2, 3, 4, 5].map(num => (
            <div
              key={num}
              className={`flex-1 h-2 mx-1 rounded-full transition ${
                num <= step ? 'bg-gray-900' : 'bg-gray-200'
              }`}
            />
          ))}
        </div>

        {receipts.length > 0 && step >= 2 && step <= 4 && (
          <div className="mb-4 flex items-center justify-between">
            <div className="text-sm font-medium text-gray-700">
              {getReceiptIndicator()}
            </div>
            {receipts.length > 1 && (
              <div className="flex gap-2">
                {receipts.map((_, idx) => (
                  <button
                    key={idx}
                    onClick={() => navigateToReceipt(idx)}
                    className={`px-3 py-1 text-sm rounded ${
                      idx === currentReceiptIndex
                        ? 'bg-gray-900 text-white'
                        : 'bg-gray-200 hover:bg-gray-300'
                    }`}
                  >
                    R{idx + 1}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        
        <div className="bg-white rounded-xl shadow-sm p-6">
          {step === 1 && (
            <div className="text-center py-12">
              <Upload className="w-16 h-16 mx-auto mb-4 text-gray-400" />
              <h2 className="text-2xl font-semibold mb-4">Upload Your Receipt</h2>
              <p className="text-gray-600 mb-2">JPG or PNG (max 10MB)</p>
              <p className="text-sm text-gray-500 mb-6">📸 Clear photo on flat surface = better results</p>
              
              <div className="flex flex-col gap-3 items-center">
                <label className="px-6 py-3 bg-gray-900 text-white rounded-lg cursor-pointer hover:bg-gray-800 transition">
                  Upload & Scan Receipt
                  <input
                    type="file"
                    accept="image/jpeg,image/jpg,image/png"
                    onChange={handleFileUpload}
                    className="hidden"
                  />
                </label>
                
                <button
                    onClick={() => {
                      if (currentReceiptIndex === 0) {
                        tracking.firstReceiptManual();
                      }
                      tracking.skippedOCR();
                      setStepWithTracking(2);
                    }}
                    className="px-6 py-3 text-gray-700 border rounded-lg hover:bg-gray-50 transition"
                >
                  Skip - Enter Manually
                </button>
              </div>
              
              {error && (
                <div className="mt-4 p-3 bg-red-50 text-red-700 rounded-lg flex items-center gap-2 justify-center">
                  <AlertCircle className="w-5 h-5" />
                  <span className="text-sm">{error}</span>
                </div>
              )}
            </div>
          )}

          {step === 2 && (
            <div className="space-y-6">
              {isProcessing ? (
                <div className="text-center py-12">
                  <div className="animate-spin w-12 h-12 border-4 border-gray-300 border-t-gray-900 rounded-full mx-auto mb-4"></div>
                  <p className="text-gray-600 font-medium">Reading receipt...</p>
                  <p className="text-sm text-gray-500 mt-2">May take up to 10 seconds</p>
                  {ocrProgress > 0 && (
                    <div className="mt-4 max-w-xs mx-auto">
                      <div className="w-full bg-gray-200 rounded-full h-2">
                        <div 
                          className="bg-gray-900 h-2 rounded-full transition-all"
                          style={{ width: `${ocrProgress}%` }}
                        ></div>
                      </div>
                      <p className="text-xs text-gray-500 mt-1">{ocrProgress}%</p>
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {currentReceiptIndex > 0 && (
                    <div className="mb-4">
                      <label className="w-full px-6 py-3 bg-gray-100 text-gray-700 rounded-lg cursor-pointer hover:bg-gray-200 transition flex items-center justify-center gap-2">
                        <Upload className="w-5 h-5" />
                        Upload Receipt {currentReceiptIndex + 1}
                        <input
                          type="file"
                          accept="image/jpeg,image/jpg,image/png"
                          onChange={handleFileUpload}
                          className="hidden"
                        />
                      </label>
                    </div>
                  )}

                  {currentReceipt.uploadedImage && (
                    <div className="mb-4">
                      <p className="text-sm text-gray-600 mb-2">Receipt:</p>
                      <img src={currentReceipt.uploadedImage} alt="Receipt" className="max-h-40 mx-auto rounded border" />
                    </div>
                  )}

                  <div>
                    <div className="flex justify-between items-center mb-3">
                      <h3 className="text-lg font-semibold">Items</h3>
                      {currentReceipt.items.length === 0 && <span className="text-sm text-gray-500">Add manually</span>}
                    </div>
                    <div className="space-y-2">
                      {currentReceipt.items.map(item => (
                        <div
                          key={item.id}
                          className={item.flaggedForReview ? 'bg-amber-50 border border-amber-300 rounded-lg p-2' : ''}
                        >
                          {item.flaggedForReview && (
                            <div className="flex items-center justify-between mb-1.5 px-1">
                              <span className="text-xs text-amber-700 flex items-center gap-1">
                                <AlertCircle className="w-3 h-3" />
                                Flagged for review - might not be an item
                              </span>
                              <button
                                onClick={() => dismissItemFlag(item.id)}
                                className="text-amber-700 hover:text-amber-900 p-0.5"
                                aria-label="This is a real item - dismiss flag"
                              >
                                <Check className="w-4 h-4" />
                              </button>
                            </div>
                          )}
                          <div className="flex gap-2 items-center">
                            <input
                              type="text"
                              value={item.name}
                              onChange={(e) => updateItem(item.id, 'name', e.target.value)}
                              placeholder="Item name"
                              className="flex-1 min-w-0 px-3 py-2 border rounded-lg focus:ring-2 focus:ring-gray-900"
                            />
                            <div className="flex items-center gap-1 flex-shrink-0">
                              <span className="text-gray-600">$</span>
                              <input
                                type="number"
                                value={item.price || ''}
                                onChange={(e) => updateItem(item.id, 'price', parseFloat(e.target.value) || 0)}
                                onBlur={(e) => {
                                  const val = parseFloat(e.target.value);
                                  if (!isNaN(val) && val > 0) {
                                    updateItem(item.id, 'price', parseFloat(val.toFixed(2)));
                                    e.target.value = val.toFixed(2);
                                  } else if (e.target.value === '' || val === 0) {
                                    updateItem(item.id, 'price', 0);
                                  }
                                }}
                                placeholder="0.00"
                                step="0.01"
                                className="w-20 px-2 py-2 border rounded-lg focus:ring-2 focus:ring-gray-900"
                              />
                            </div>
                            <button
                              onClick={() => deleteItem(item.id)}
                              className="flex-shrink-0 p-2 text-red-600 hover:bg-red-50 rounded-lg transition"
                              aria-label="Delete item"
                            >
                              <Trash2 className="w-5 h-5" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                    <button
                      onClick={addItem}
                      className="mt-3 px-4 py-2 border rounded-lg hover:bg-gray-50 transition"
                    >
                      + Add Item
                    </button>
                  </div>

                  <div className="border-t pt-6">
                    <h3 className="text-lg font-semibold mb-3">Service Charge & GST</h3>
                    <div className="space-y-3">
                      <div className="flex items-center gap-3">
                        <input
                          type="checkbox"
                          id="sc"
                          checked={currentReceipt.serviceChargeEnabled}
                          onChange={(e) => {
                            updateCurrentReceipt({ serviceChargeEnabled: e.target.checked });
                            tracking.serviceChargeToggled(e.target.checked);
                          }}
                          className="w-4 h-4"
                        />
                        <label htmlFor="sc" className="flex-1">Service Charge</label>
                        <input
                          type="number"
                          value={currentReceipt.serviceChargePercent === 0 ? '' : currentReceipt.serviceChargePercent}
                          onChange={(e) => {
                            const value = e.target.value === '' ? 0 : parseFloat(e.target.value);
                            updateCurrentReceipt({ serviceChargePercent: isNaN(value) ? 0 : value });
                          }}
                          disabled={!currentReceipt.serviceChargeEnabled}
                          className="w-20 px-3 py-1 border rounded-lg disabled:bg-gray-100"
                        />
                        <span>%</span>
                      </div>
                      <div className="flex items-center gap-3">
                        <input
                          type="checkbox"
                          id="gst"
                          checked={currentReceipt.gstEnabled}
                          onChange={(e) => {
                            updateCurrentReceipt({ gstEnabled: e.target.checked });
                            tracking.gstToggled(e.target.checked);
                          }}
                          className="w-4 h-4"
                        />
                        <label htmlFor="gst" className="flex-1">GST</label>
                        <input
                          type="number"
                          value={currentReceipt.gstPercent === 0 ? '' : currentReceipt.gstPercent}
                          onChange={(e) => {
                            const value = e.target.value === '' ? 0 : parseFloat(e.target.value);
                            updateCurrentReceipt({ gstPercent: isNaN(value) ? 0 : value });
                          }}
                          disabled={!currentReceipt.gstEnabled}
                          className="w-20 px-3 py-1 border rounded-lg disabled:bg-gray-100"
                        />
                        <span>%</span>
                      </div>
                    </div>
                  </div>

                  <div className="bg-gray-50 p-4 rounded-lg">
                    <div className="flex justify-between text-lg font-semibold">
                      <span>Receipt Total</span>
                      <span>${calculateReceiptTotal(currentReceipt).toFixed(2)}</span>
                    </div>
                  </div>

                  <div className="p-3 bg-yellow-50 border border-yellow-200 text-yellow-800 rounded-lg flex items-start gap-2">
                    <AlertCircle className="w-5 h-5 flex-shrink-0 mt-0.5" />
                    <div className="text-sm">
                      <span className="font-medium">Check accuracy:</span> Verify all items and prices match your receipt. OCR may miss or misread some details.
                    </div>
                  </div>

                  {error && (
                    <div className="p-3 bg-red-50 text-red-700 rounded-lg flex items-center gap-2">
                      <AlertCircle className="w-5 h-5" />
                      <span className="text-sm">{error}</span>
                    </div>
                  )}

                  <div>
                    <h3 className="text-lg font-semibold mb-3">Party Members</h3>
                    <div className="flex gap-2 mb-3">
                      <input
                        type="text"
                        value={newPersonName}
                        onChange={(e) => setNewPersonName(e.target.value)}
                        onKeyPress={(e) => e.key === 'Enter' && addPerson()}
                        placeholder="Name"
                        className="flex-1 px-3 py-2 border rounded-lg focus:ring-2 focus:ring-gray-900"
                      />
                      <button
                        onClick={addPerson}
                        className="px-4 py-2 bg-gray-900 text-white rounded-lg hover:bg-gray-800"
                      >
                        Add
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {people.map(person => (
                        <div key={person.name} className="px-3 py-1 bg-gray-100 rounded-full flex items-center gap-2">
                          <span>{person.name}</span>
                          {currentReceiptIndex === 0 && (
                            <button
                              onClick={() => removePerson(person.name)}
                              className="text-gray-600 hover:text-red-600"
                            >
                              ×
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                    {currentReceiptIndex > 0 && (
                      <p className="text-xs text-gray-500 mt-2">
                        Original members cannot be removed. You can add new members.
                      </p>
                    )}
                  </div>

                  <button
                    onClick={handleNextFromItems}
                    className="w-full px-6 py-3 bg-gray-900 text-white rounded-lg hover:bg-gray-800"
                  >
                    Next: Select Payer
                  </button>
                </>
              )}
            </div>
          )}

          {step === 3 && (
            <div className="space-y-6">
              <h2 className="text-2xl font-semibold">Who Paid?</h2>
              <div className="space-y-2">
                {people.map(person => (
                  <button
                    key={person.name}
                    onClick={() => updateCurrentReceipt({ payer: person.name })}
                    className={`w-full px-4 py-3 border-2 rounded-lg transition ${
                      currentReceipt.payer === person.name ? 'border-gray-900 bg-gray-50' : 'border-gray-200 hover:border-gray-400'
                    }`}
                  >
                    {person.name}
                  </button>
                ))}
              </div>
              {error && (
                <div className="p-3 bg-red-50 text-red-700 rounded-lg flex items-center gap-2">
                  <AlertCircle className="w-5 h-5" />
                  {error}
                </div>
              )}
              <div className="flex gap-3">
                <button onClick={() => setStepWithTracking(2)} className="px-6 py-3 border rounded-lg hover:bg-gray-50">
                  Back
                </button>
                <button
                  onClick={() => validateStep3() && setStepWithTracking(4)}
                  className="flex-1 px-6 py-3 bg-gray-900 text-white rounded-lg hover:bg-gray-800"
                >
                  Next: Assign Items
                </button>
              </div>
            </div>
          )}

          {step === 4 && (
            <div className="space-y-6">
              <h2 className="text-2xl font-semibold">Assign Items</h2>
              <div className="space-y-4">
                {currentReceipt.items.map(item => (
                  <div key={item.id} className="border rounded-lg p-4">
                    <div className="flex justify-between mb-3">
                      <span className="font-medium">{item.name}</span>
                      <span className="text-gray-600">${item.price.toFixed(2)}</span>
                    </div>
                    <div className="mb-2">
                      <button
                        onClick={() => {
                          // Toggle: if all are selected, unselect all; otherwise select all
                          const allPeople = people.map(p => p.name);
                          const allSelected = allPeople.every(name => item.assignedTo.includes(name));
                          
                          updateCurrentReceipt({
                            items: currentReceipt.items.map(i => 
                              i.id === item.id 
                                ? { ...i, assignedTo: allSelected ? [] : allPeople } 
                                : i
                            )
                          });
                        }}
                        className="px-3 py-1 text-xs bg-blue-100 text-blue-700 rounded-full hover:bg-blue-200 transition"
                      >
                        {people.every(p => item.assignedTo.includes(p.name)) ? 'Unselect All' : 'Select All'}
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {people.map(person => (
                        <button
                          key={person.name}
                          onClick={() => togglePersonAssignment(item.id, person.name)}
                          className={`px-3 py-1 rounded-full text-sm transition ${
                            item.assignedTo.includes(person.name)
                              ? 'bg-gray-900 text-white'
                              : 'bg-gray-100 hover:bg-gray-200'
                          }`}
                        >
                          {person.name}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
              {getPeopleWithNoItems().length > 0 && (
                <div className="p-3 bg-yellow-50 text-yellow-800 rounded-lg flex gap-2">
                  <AlertCircle className="w-5 h-5 flex-shrink-0" />
                  <div>
                    <p className="font-medium">No items:</p>
                    <p>{getPeopleWithNoItems().join(', ')}</p>
                  </div>
                </div>
              )}
              {error && (
                <div className="p-3 bg-red-50 text-red-700 rounded-lg flex items-center gap-2">
                  <AlertCircle className="w-5 h-5" />
                  {error}
                </div>
              )}
              <div className="flex gap-3">
                <button onClick={() => setStepWithTracking(3)} className="px-6 py-3 border rounded-lg hover:bg-gray-50">
                  Back
                </button>
                <div className="flex-1 flex gap-3">
                  {receipts.length < 3 && (
                    <button
                      onClick={() => {
                        if (!validateStep4()) return;
                        addAnotherReceipt();
                      }}
                      className="flex-1 px-6 py-3 bg-gray-200 text-gray-900 rounded-lg hover:bg-gray-300"
                    >
                      + Another Receipt
                    </button>
                  )}
                  <button
                    onClick={() => {
                      if (validateStep4()) {
                        const totalAmount = calculateReceiptTotal(currentReceipt);
                        tracking.summaryGenerated(receipts.length, totalAmount);
                        setStepWithTracking(5);
                      }
                    }}                    
                    className="flex-1 px-6 py-3 bg-gray-900 text-white rounded-lg hover:bg-gray-800"
                  >
                    Generate Summary
                  </button>
                </div>
              </div>
            </div>
          )}

          {step === 5 && (
            <div className="space-y-6">
              <h2 className="text-2xl font-semibold">Summary</h2>
              <div className="bg-gray-50 p-6 rounded-lg font-mono text-sm whitespace-pre-wrap">
                {generateSummaryText(includeBreakdown)}
              </div>
              <div className="flex items-center gap-2 p-3 bg-gray-50 rounded-lg">
                <input
                  type="checkbox"
                  id="includeBreakdown"
                  checked={includeBreakdown}
                  onChange={(e) => setIncludeBreakdown(e.target.checked)}
                  className="w-4 h-4"
                />
                <label htmlFor="includeBreakdown" className="text-sm cursor-pointer">
                  Include detailed breakdown by receipt
                </label>
              </div>

              <button
                onClick={copyToClipboard}
                className="w-full px-6 py-3 bg-gray-900 text-white rounded-lg hover:bg-gray-800 flex items-center justify-center gap-2"
              >
                {showCopyConfirm ? (
                  <>
                    <Check className="w-4 h-4" />
                    Copied!
                  </>
                ) : (
                  'Copy summary'
                )}
              </button>

              {(() => {
                const transfers = calculateTransfers();
                if (transfers.length === 0) return null;

                if (!showPaynowSection) {
                  return (
                    <button
                      onClick={() => setShowPaynowSection(true)}
                      className="w-full px-6 py-4 bg-emerald-50 border-2 border-emerald-500 text-emerald-700 rounded-lg hover:bg-emerald-100 transition flex items-center justify-center gap-2 font-semibold"
                    >
                      <QrCode className="w-5 h-5" />
                      Send PayNow QR codes to settle up easily
                    </button>
                  );
                }

                const creditorNames = Array.from(new Set(transfers.map(t => t.to)));
                const readyCount = transfers.filter(t => isValidSgMobile(creditorPhones[t.to] || '')).length;

                return (
                  <div className="border-t pt-6 space-y-4">
                    <button
                      onClick={() => setShowPaynowSection(false)}
                      className="w-full flex items-start justify-between gap-2 text-left"
                    >
                      <div>
                        <h3 className="text-lg font-semibold">Send PayNow QR codes to settle up easily</h3>
                        <p className="text-sm text-gray-500 mt-1">
                          Generate a PayNow QR for each transfer above, pre-filled with the exact amount. Phone numbers stay in your browser - nothing is sent anywhere.
                        </p>
                      </div>
                      <ChevronDown className="w-5 h-5 text-gray-400 flex-shrink-0 mt-1 rotate-180 transition-transform" />
                    </button>

                    <button
                      onClick={() => saveAllPayNowQr(transfers)}
                      disabled={readyCount === 0 || savingAllQr}
                      className="w-full px-4 py-2.5 border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 text-sm font-medium text-gray-700"
                    >
                      <Download className="w-4 h-4" />
                      {savingAllQr
                        ? 'Preparing...'
                        : readyCount > 0
                          ? `Save all ${readyCount} QR${readyCount === 1 ? '' : 's'} to Camera Roll`
                          : 'Enter a phone number below to save all'}
                    </button>

                    {creditorNames.map(creditorName => {
                      const creditorTransfers = transfers.filter(t => t.to === creditorName);
                      const phone = creditorPhones[creditorName] || '';
                      const phoneValid = isValidSgMobile(phone);

                      return (
                        <div key={creditorName} className="border rounded-lg p-4 space-y-3">
                          <div className="flex items-center gap-2">
                            <QrCode className="w-4 h-4 text-gray-500 flex-shrink-0" />
                            <span className="font-medium">{creditorName}'s PayNow number</span>
                          </div>
                          <input
                            type="tel"
                            value={phone}
                            onChange={(e) => setCreditorPhones(prev => ({ ...prev, [creditorName]: e.target.value }))}
                            placeholder="9XXX XXXX"
                            className={`w-full px-3 py-2 border rounded-lg focus:ring-2 focus:ring-gray-900 ${
                              phone && !phoneValid ? 'border-red-400' : ''
                            }`}
                          />
                          {phone && !phoneValid && (
                            <p className="text-xs text-red-600">Enter a valid 8-digit SG mobile number (starts with 8 or 9)</p>
                          )}

                          <div className="space-y-2">
                            {creditorTransfers.map(t => {
                              const transferKey = `${t.from}-${t.to}`;
                              return (
                                <div key={transferKey} className="flex items-center justify-between gap-3 bg-gray-50 rounded-lg px-3 py-2">
                                  <span className="text-sm">{t.from} owes <strong>${t.amount.toFixed(2)}</strong></span>
                                  <button
                                    onClick={() => sharePayNowQr(t)}
                                    disabled={!phoneValid || qrGeneratingKey === transferKey}
                                    className="px-3 py-1.5 text-sm bg-gray-900 text-white rounded-lg hover:bg-gray-800 disabled:bg-gray-300 disabled:cursor-not-allowed flex items-center gap-1.5 flex-shrink-0"
                                  >
                                    <Share2 className="w-3.5 h-3.5" />
                                    {qrGeneratingKey === transferKey ? 'Generating...' : 'Share QR'}
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })()}

              {error && (
                <div className="p-3 bg-red-50 text-red-700 rounded-lg flex items-center gap-2">
                  <AlertCircle className="w-5 h-5" />
                  <span className="text-sm">{error}</span>
                </div>
              )}

              <button
                onClick={() => setStepWithTracking(4)}
                className="px-6 py-3 border rounded-lg hover:bg-gray-50 flex items-center gap-2"
              >
                <ArrowLeft className="w-4 h-4" />
                Back
              </button>
            </div>
          )}
        </div>

        {showReconcileModal && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-xl shadow-lg max-w-md w-full p-6">
              <h3 className="text-lg font-semibold mb-2">Double-check your total</h3>
              <p className="text-gray-600 mb-6">
                Your items add up to <strong>${calculateReceiptTotal(currentReceipt).toFixed(2)}</strong>, but the
                receipt shows <strong>${(currentReceipt.ocrDetectedTotal ?? 0).toFixed(2)}</strong>. If you haven't
                turned on Service Charge or GST yet, that alone could explain the gap - otherwise an item may be
                missing or mis-priced.
              </p>
              <div className="flex gap-3">
                <button
                  onClick={() => setShowReconcileModal(false)}
                  className="flex-1 px-4 py-3 border rounded-lg hover:bg-gray-50"
                >
                  Review items
                </button>
                <button
                  onClick={() => {
                    setShowReconcileModal(false);
                    proceedToPayerStep();
                  }}
                  className="flex-1 px-4 py-3 bg-gray-900 text-white rounded-lg hover:bg-gray-800"
                >
                  Continue anyway
                </button>
              </div>
            </div>
          </div>
        )}

        {showDonationModal && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-xl shadow-lg max-w-md w-full p-6">
              <div className="flex justify-between items-center mb-4">
                <h3 className="text-xl font-semibold">Support Pay How Much Ah</h3>
                <button
                  onClick={() => setShowDonationModal(false)}
                  className="text-gray-400 hover:text-gray-600"
                >
                  ✕
                </button>
              </div>
              
              <p className="text-gray-600 mb-6">
                This tool is free to use, and is my little gift to the world. If it helped you, consider buying me a coffee! ☕
              </p>
              
              <div className="mb-6">
                <label className="block text-sm font-medium mb-2">Choose amount (SGD)</label>
                <div className="grid grid-cols-3 gap-3 mb-3">
                  {[3, 6, 12].map(amount => (
                    <button
                      key={amount}
                      onClick={() => setDonationAmount(amount)}
                      className={`py-3 rounded-lg border-2 transition ${
                        donationAmount === amount
                          ? 'border-gray-900 bg-gray-50'
                          : 'border-gray-200 hover:border-gray-400'
                      }`}
                    >
                      ${amount}
                    </button>
                  ))}
                </div>
                
                <div className="flex items-center gap-2">
                  <span className="text-gray-600">$</span>
                  <input
                    type="number"
                    value={donationAmount || ''}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === '') {
                        setDonationAmount(0);
                      } else {
                        setDonationAmount(parseFloat(val));
                      }
                    }}
                    min="1"
                    step="1"
                    placeholder="Enter amount"
                    className="flex-1 px-3 py-2 border rounded-lg focus:ring-2 focus:ring-gray-900"
                  />
                </div>
              </div>
              
              <button
                onClick={() => handleDonation(donationAmount)}
                disabled={donationLoading || donationAmount < 1}
                className="w-full py-3 bg-gray-900 text-white rounded-lg hover:bg-gray-800 transition disabled:bg-gray-400 disabled:cursor-not-allowed flex items-center justify-center gap-2"
              >
                {donationLoading ? (
                  <>
                    <div className="animate-spin w-5 h-5 border-2 border-white border-t-transparent rounded-full"></div>
                    Processing...
                  </>
                ) : (
                  <>❤️ Donate ${donationAmount.toFixed(2)}</>
                )}
              </button>
              
              <p className="text-xs text-gray-500 mt-4 text-center">
                Secured by Stripe · Card & PayNow accepted
              </p>
            </div>
          </div>
        )}

        {/* About Modal*/}
        {showAboutModal && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4 overflow-y-auto">
            <div className="bg-white rounded-xl shadow-lg max-w-2xl w-full my-8">
              <div className="sticky top-0 bg-white rounded-t-xl border-b border-gray-200 p-6 flex justify-between items-center">
                <h3 className="text-2xl font-semibold">About Pay How Much Ah</h3>
                <button
                  onClick={() => setShowAboutModal(false)}
                  className="text-gray-400 hover:text-gray-600 text-2xl leading-none"
                >
                  ×
                </button>
              </div>
              
              <div className="p-6 space-y-6 max-h-[70vh] overflow-y-auto">
                {/* Why I Built This */}
                <div>
                  <h4 className="text-lg font-semibold mb-3">Why I Built This</h4>
                  <div className="text-gray-700 leading-relaxed space-y-3">
                    <p>
                      Splitting a receipt evenly is easy. But when you want to split by exact items? The math gets messy fast—especially with GST and service charge.
                    </p>
                    <p>
                      I got tired of building spreadsheets every time my friends and I went out. So I built this app to make things easier - for myself, and anyone else who faces the same problem.
                    </p>
                  </div>
                </div>

                {/* How It Works */}
                <div>
                  <h4 className="text-lg font-semibold mb-3">How It Works</h4>
                  <div className="text-gray-700 leading-relaxed space-y-3">
                    <p>
                      This app uses <strong>Google Cloud Vision's</strong> Optical Character Recognition (OCR) to read your receipt and extract items and prices automatically.
                    </p>
                    <p>
                      OCR is great at reading text, but it doesn't always understand context—like which price belongs to which item. I wrote custom logic to match them up using their position on the receipt.
                    </p>
                    <p>
                      The results won't always be perfect. You may need to fix some items or prices, but it's still faster than typing everything manually. Hold your receipt straight and flat for the best results.
                    </p>
                    <p>
                      After checking the items, add your group members, select who paid, assign items to people, and generate a payment summary. That's about it!
                    </p>
                  </div>
                </div>

                {/* Reach Out */}
                <div>
                  <h4 className="text-lg font-semibold mb-3">Reach Out</h4>
                  <div className="text-gray-700 leading-relaxed space-y-3">
                    <p>
                      I hope this saved you time! If it did, please consider{' '}
                      <button
                        onClick={() => {
                          setShowAboutModal(false);
                          setShowDonationModal(true);
                        }}
                        className="text-blue-600 hover:text-blue-800 underline"
                      >
                        supporting this project
                      </button>
                      .
                    </p>
                    <p>
                      Want to see how it's built? Check out the code on <a href="https://github.com/isthismyniche" target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:text-blue-800 underline">GitHub</a>.
                    </p>
                    <p>
                      Connect with me on <a href="https://www.linkedin.com/in/manishnair92/" target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:text-blue-800 underline">LinkedIn</a>.
                    </p>
                  </div>
                  <div className="pt-4 mt-4 border-t border-gray-200">
                    <p className="text-sm text-gray-500">
                      — Manish<br/>
                      Last updated: November 2025
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}