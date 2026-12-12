import crypto from "crypto";
import {
  mapKhataTypeToWire,
  MAX_KHATA_AMOUNT_INR,
  MAX_KHATA_TEXT_LENGTH,
  type KhataParsePreview,
  type KhataSurface,
  type KhataTransactionType,
} from "../../services/khata/khataContract";

export class KhataParseError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly fieldErrors?: Record<string, string>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    fieldErrors?: Record<string, string>,
  ) {
    super(message);
    this.name = "KhataParseError";
    this.statusCode = statusCode;
    this.code = code;
    this.fieldErrors = fieldErrors;
  }
}

const DEVANAGARI_DIGITS: Record<string, string> = {
  "०": "0",
  "१": "1",
  "२": "2",
  "३": "3",
  "४": "4",
  "५": "5",
  "६": "6",
  "७": "7",
  "८": "8",
  "९": "9",
};

const DANGEROUS_INPUT_PATTERNS: RegExp[] = [
  /<script\b/i,
  /<\/script>/i,
  /javascript\s*:/i,
  /\bon(?:error|load|click)\s*=/i,
  /;\s*(?:drop|delete|truncate|alter)\s+table\b/i,
  /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:(?:previous|prior|system)\s+)+(?:instructions?|prompts?)\b/i,
];

const PAYMENT_KEYWORDS: RegExp[] = [
  /\bjama\b/i,
  /\bdiya\b/i,
  /\bdiye\b/i,
  /\bde\s+gaya\b/i,
  /\bde\s+gaye\b/i,
  /\bpaid\b/i,
  /\bpayment\b/i,
  /\breceived\b/i,
  /\brecv\b/i,
  /\bwapas\b/i,
  /\bvasool(?:i)?\b/i,
  /\bchuka(?:ya)?\b/i,
  /\bupi\b/i,
  /\bgpay\b/i,
  /\bphonepe\b/i,
  /\bpaytm\b/i,
  /\bcash\s+(?:diya|received|paid)\b/i,
  /जमा/,
  /भुगतान/,
  /दिया/,
  /दिए/,
  /नकद/,
];

const UDHAAR_KEYWORDS: RegExp[] = [
  /\budhaar\b/i,
  /\budhar\b/i,
  /\budhaari\b/i,
  /\budari\b/i,
  /\bbaaki\b/i,
  /\bbaki\b/i,
  /\blikh(?:lo|lena|do|na)?\b/i,
  /\bcredit\b/i,
  /\bliya\b/i,
  /\bliye\b/i,
  /\ble\s+gaya\b/i,
  /\ble\s+gaye\b/i,
  /\bkhata\s+me\b/i,
  /\bkhate\s+me\b/i,
  /उधार/,
  /उधारी/,
  /बाकी/,
  /लिया/,
  /लिख/,
];

const HINDI_NUMBER_PHRASES: Array<{ pattern: RegExp; value: number }> = [
  { pattern: /\bdedh\s+sau\b/gi, value: 150 },
  { pattern: /\bdhai\s+sau\b/gi, value: 250 },
  { pattern: /\bsaadhe\s+teen\s+sau\b/gi, value: 350 },
  { pattern: /\bpaanch\s+sau\b/gi, value: 500 },
  { pattern: /\bpanch\s+sau\b/gi, value: 500 },
  { pattern: /\bek\s+haza?ar\b/gi, value: 1000 },
  { pattern: /\bdo\s+haza?ar\b/gi, value: 2000 },
  { pattern: /\bpaanch\s+haza?ar\b/gi, value: 5000 },
];

const STOP_WORDS = new Set([
  "ne",
  "ka",
  "ke",
  "ki",
  "ko",
  "se",
  "me",
  "mein",
  "par",
  "pe",
  "rs",
  "inr",
  "rupaye",
  "rupee",
  "rupees",
  "rupiya",
  "rupaya",
  "for",
  "of",
  "to",
  "from",
  "in",
  "on",
  "the",
  "and",
  "udhaar",
  "udhar",
  "udhaari",
  "udari",
  "baaki",
  "baki",
  "credit",
  "jama",
  "diya",
  "diye",
  "paid",
  "payment",
  "received",
  "recv",
  "wapas",
  "vasool",
  "vasooli",
  "chuka",
  "chukaya",
  "liya",
  "liye",
  "likh",
  "likhlo",
  "likhlena",
  "likhdo",
  "khata",
  "khate",
  "gaya",
  "gaye",
  "de",
  "le",
  "lo",
  "do",
  "upi",
  "gpay",
  "phonepe",
  "paytm",
  "cash",
  "उधार",
  "उधारी",
  "बाकी",
  "जमा",
  "भुगतान",
  "दिया",
  "दिए",
  "लिया",
  "लिख",
  "का",
  "के",
  "की",
  "ने",
  "को",
  "से",
  "रुपये",
  "रुपए",
]);

const KNOWN_ITEM_HINTS = new Set([
  "dudh",
  "doodh",
  "milk",
  "tel",
  "oil",
  "aata",
  "atta",
  "flour",
  "chini",
  "cheeni",
  "sugar",
  "chawal",
  "rice",
  "dal",
  "daal",
  "sabji",
  "sabzi",
  "chai",
  "tea",
  "namak",
  "salt",
  "soap",
  "sabun",
  "biscuit",
  "bread",
  "anda",
  "egg",
  "eggs",
  "paneer",
  "ghee",
  "butter",
  "masala",
  "ration",
  "kirana",
  "saman",
  "dawai",
  "medicine",
  "maggi",
  "noodles",
  "cold",
  "drink",
  "paani",
  "water",
  "दूध",
  "तेल",
  "आटा",
  "चीनी",
  "चावल",
  "दाल",
  "सब्जी",
  "चाय",
  "नमक",
  "सामान",
  "राशन",
]);

const HONORIFICS = new Set(["ji", "bhai", "bhaiya", "bhaiyya", "sir", "mam", "maam", "didi", "aunty", "uncle", "sharma", "verma", "gupta", "singh", "kumar", "patel", "yadav"]);

export function normalizeDevanagariDigits(text: string): string {
  return text.replace(/[०-९]/g, (ch) => DEVANAGARI_DIGITS[ch] ?? ch);
}

export function normalizeIndianPhone(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  const digits = normalizeDevanagariDigits(raw).replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith("0")) {
    return digits.slice(1);
  }
  if (/^\d{10}$/.test(digits)) {
    return digits;
  }
  return null;
}

function titleCaseToken(token: string): string {
  if (!token) return token;
  // Preserve Devanagari / non-ASCII scripts as-is
  if (/[^\x00-\x7F]/.test(token)) return token;
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

function formatName(tokens: string[]): string {
  return tokens
    .map((t) => titleCaseToken(t))
    .join(" ")
    .trim();
}

export function parseHinglishKhataText(params: {
  shopId: string;
  rawText: string;
  surface?: KhataSurface;
  defaultCustomerPhone?: string;
  defaultCustomerName?: string;
}): KhataParsePreview {
  const shopId = (params.shopId ?? "").trim();
  if (!shopId || shopId.length < 2) {
    throw new KhataParseError(400, "INVALID_SHOP_ID", "A valid shopId is required.", {
      shopId: "shopId must be at least 2 characters.",
    });
  }

  if (typeof params.rawText !== "string") {
    throw new KhataParseError(400, "INVALID_INPUT", "Khata text must be a non-empty string.", {
      rawText: "Expected a string.",
    });
  }

  const rawText = params.rawText.trim();
  if (!rawText) {
    throw new KhataParseError(400, "INVALID_INPUT", "Please enter a khata transaction in Hinglish, Hindi, or English.", {
      rawText: "Khata text cannot be empty.",
    });
  }

  if (rawText.length > MAX_KHATA_TEXT_LENGTH) {
    throw new KhataParseError(
      400,
      "INPUT_TOO_LONG",
      `Khata text cannot exceed ${MAX_KHATA_TEXT_LENGTH} characters.`,
      { rawText: `Maximum length is ${MAX_KHATA_TEXT_LENGTH} characters.` },
    );
  }

  for (const pattern of DANGEROUS_INPUT_PATTERNS) {
    if (pattern.test(rawText)) {
      throw new KhataParseError(
        400,
        "UNSAFE_INPUT",
        "Input rejected by security policy. Please enter a plain khata transaction.",
        { rawText: "Contains disallowed script, SQL, or prompt-injection patterns." },
      );
    }
  }

  const surface: KhataSurface = params.surface ?? "studio_web";
  let working = normalizeDevanagariDigits(rawText).replace(/\s+/g, " ").trim();
  const normalizedText = working;
  const warnings: string[] = [];

  // 1. Extract 10-digit Indian phone number (optional +91 / 91 / 0 prefix, spaces or hyphens)
  let extractedPhone: string | null = null;
  const phoneRegex = /(?<!\d)(?:\+?91[\s-]?|0)?([6-9]\d{4}[\s-]?\d{5}|\d{10})(?!\d)/;
  const phoneMatch = working.match(phoneRegex);
  if (phoneMatch) {
    const candidateDigits = phoneMatch[1].replace(/\D/g, "");
    if (candidateDigits.length === 10) {
      extractedPhone = candidateDigits;
      working = working.replace(phoneMatch[0], " ").replace(/\s+/g, " ").trim();
    }
  }
  if (!extractedPhone && params.defaultCustomerPhone) {
    extractedPhone = normalizeIndianPhone(params.defaultCustomerPhone);
  }

  // 2. Replace common spoken Hindi number phrases with numeric values
  for (const phrase of HINDI_NUMBER_PHRASES) {
    working = working.replace(phrase.pattern, ` ${phrase.value} `);
  }
  working = working.replace(/\s+/g, " ").trim();

  // 3. Reject explicit negative amounts (e.g. "-500" or "₹-200")
  const negativeAmountMatch = working.match(/(?:^|\s|₹|rs\.?\s*)(-\s*\d+(?:,\d+)*(?:\.\d+)?)/i);
  if (negativeAmountMatch) {
    throw new KhataParseError(
      400,
      "INVALID_AMOUNT",
      "Transaction amount must be a positive number.",
      { amount: "Negative amounts are not allowed." },
    );
  }

  // 4. Extract amount (currency-prefixed or standalone number, supporting Indian commas & decimals)
  let amount: number | null = null;
  let amountMatchStr = "";

  // Prefer currency-anchored amounts first (₹500, Rs 1,250.50, 300/-, 200 rupaye)
  const currencyAmountRegex =
    /(?:(?:₹|rs\.?|inr)\s*(\d{1,3}(?:,\d{2,3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)|(\d{1,3}(?:,\d{2,3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s*(?:\/-|rupaye|rupees?|rupaya|rs\.?|₹))/i;
  const currencyMatch = working.match(currencyAmountRegex);
  if (currencyMatch) {
    const numStr = (currencyMatch[1] ?? currencyMatch[2] ?? "").replace(/,/g, "");
    const parsedNum = Number(numStr);
    if (Number.isFinite(parsedNum)) {
      amount = parsedNum;
      amountMatchStr = currencyMatch[0];
    }
  } else {
    // Fallback to standalone number (not attached to quantity units like 2kg/5l/3pcs unless it's the only number)
    const allNumbers = Array.from(
      working.matchAll(/(?<!\d)(\d{1,3}(?:,\d{2,3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)(?!\d)/g),
    );
    const nonUnitNumbers = allNumbers.filter((m) => {
      const after = working.slice((m.index ?? 0) + m[0].length);
      return !/^\s*(?:kg|g|gm|gram|l|ltr|litre|ml|pcs?|packet|pkt|box|dozen)\b/i.test(after);
    });
    const chosen = nonUnitNumbers[0] ?? allNumbers[0];
    if (chosen) {
      const parsedNum = Number(chosen[1].replace(/,/g, ""));
      if (Number.isFinite(parsedNum)) {
        amount = parsedNum;
        amountMatchStr = chosen[0];
      }
    }
  }

  if (amount === null || !Number.isFinite(amount)) {
    throw new KhataParseError(
      422,
      "AMOUNT_NOT_FOUND",
      "Could not detect a valid transaction amount. Example: '9876543210 Ramesh 300 oil udhaar'.",
      { amount: "No numeric amount found in khata text." },
    );
  }

  if (amount <= 0) {
    throw new KhataParseError(
      400,
      "INVALID_AMOUNT",
      "Transaction amount must be greater than zero.",
      { amount: "Amount must be positive." },
    );
  }

  if (amount > MAX_KHATA_AMOUNT_INR) {
    throw new KhataParseError(
      400,
      "INVALID_AMOUNT",
      `Transaction amount exceeds maximum single-entry limit of ₹${MAX_KHATA_AMOUNT_INR.toLocaleString("en-IN")}.`,
      { amount: `Maximum allowed amount is ₹${MAX_KHATA_AMOUNT_INR}.` },
    );
  }

  // Round to 2 decimal places cleanly
  amount = Math.round(amount * 100) / 100;

  if (amountMatchStr) {
    working = working.replace(amountMatchStr, " ").replace(/\s+/g, " ").trim();
  }

  // 5. Classify transaction type: udhaar vs payment
  const hasPaymentCue = PAYMENT_KEYWORDS.some((rx) => rx.test(normalizedText));
  const hasUdhaarCue = UDHAAR_KEYWORDS.some((rx) => rx.test(normalizedText));

  let type: KhataTransactionType = "udhaar";
  let confidence = 0.94;
  let requiresConfirmation = false;

  if (hasPaymentCue && hasUdhaarCue) {
    // Ambiguous conflicting cues (e.g. "Ramesh 500 udhaar jama")
    type = "payment";
    confidence = 0.58;
    requiresConfirmation = true;
    warnings.push(
      "Both udhaar and payment keywords were detected; please confirm the transaction type before saving.",
    );
  } else if (hasPaymentCue) {
    type = "payment";
    confidence = 0.96;
  } else if (hasUdhaarCue) {
    type = "udhaar";
    confidence = 0.96;
  } else {
    // Implicit udhaar (e.g. "Ramesh 300 oil" or "Dudh 50")
    type = "udhaar";
    confidence = 0.82;
    requiresConfirmation = true;
    warnings.push("Inferred 'udhaar' (credit) because no explicit payment keyword was found; please confirm.");
  }

  // 6. Extract customer name and items from remaining tokens
  const rawTokens = working
    .replace(/[₹,;:!?()[\]{}"']/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const meaningfulTokens = rawTokens.filter(
    (t) => !STOP_WORDS.has(t.toLowerCase()) && !/^[-/.]+$/.test(t),
  );

  let customerName = (params.defaultCustomerName ?? "").trim();
  let itemTokens: string[] = [];

  if (meaningfulTokens.length === 0) {
    if (!customerName) {
      customerName = extractedPhone ? `Grahak ${extractedPhone.slice(-4)}` : "Customer";
      confidence = Math.min(confidence, 0.72);
      requiresConfirmation = true;
      warnings.push("Customer name was not detected; please verify before saving.");
    }
  } else if (meaningfulTokens.length === 1) {
    const single = meaningfulTokens[0];
    if (KNOWN_ITEM_HINTS.has(single.toLowerCase())) {
      itemTokens = [single];
      if (!customerName) {
        customerName = extractedPhone ? `Grahak ${extractedPhone.slice(-4)}` : "Customer";
        confidence = Math.min(confidence, 0.78);
        requiresConfirmation = true;
        warnings.push("Only item and amount were detected; please specify customer name or phone.");
      }
    } else {
      customerName = formatName([single]);
    }
  } else {
    // Check if first token is an item hint (e.g. "Dudh 50 Ramesh") vs customer name first (standard Hinglish)
    const firstLower = meaningfulTokens[0].toLowerCase();
    if (KNOWN_ITEM_HINTS.has(firstLower)) {
      itemTokens = [meaningfulTokens[0]];
      const rest = meaningfulTokens.slice(1);
      if (rest.length > 0 && !KNOWN_ITEM_HINTS.has(rest[0].toLowerCase())) {
        customerName = formatName(rest.slice(0, 2));
        itemTokens.push(...rest.slice(2));
      } else {
        itemTokens.push(...rest);
        if (!customerName) {
          customerName = extractedPhone ? `Grahak ${extractedPhone.slice(-4)}` : "Customer";
          requiresConfirmation = true;
        }
      }
    } else {
      // Standard order: Customer Name (1 or 2 words if second word is honorific/surname and not an item) + remaining tokens as items
      const nameTokens = [meaningfulTokens[0]];
      let idx = 1;
      if (
        idx < meaningfulTokens.length &&
        HONORIFICS.has(meaningfulTokens[idx].toLowerCase()) &&
        !KNOWN_ITEM_HINTS.has(meaningfulTokens[idx].toLowerCase())
      ) {
        nameTokens.push(meaningfulTokens[idx]);
        idx += 1;
      }
      customerName = formatName(nameTokens);
      itemTokens = meaningfulTokens.slice(idx);
    }
  }

  const items =
    itemTokens.length > 0
      ? itemTokens.map((t) => titleCaseToken(t)).join(" ")
      : type === "payment"
        ? "Payment"
        : "Saman";

  if (!extractedPhone) {
    requiresConfirmation = true;
    warnings.push("No 10-digit phone number found; add customer phone to persist to historical ledger.");
  }

  // Deterministic idempotency key derived from normalized canonical parse tuple
  const keySeed = `${shopId}|${extractedPhone ?? customerName.toLowerCase()}|${type}|${amount}|${items.toLowerCase()}|${normalizedText.toLowerCase()}`;
  const suggestedIdempotencyKey = `khata_${crypto
    .createHash("sha256")
    .update(keySeed)
    .digest("hex")
    .slice(0, 20)}`;

  const hindiSummary =
    type === "udhaar"
      ? `${customerName} ke khate mein ₹${amount.toLocaleString("en-IN")} (${items}) ka udhaar darj karne ke liye taiyaar hai.`
      : `${customerName} se ₹${amount.toLocaleString("en-IN")} (${items}) ka jama/payment darj karne ke liye taiyaar hai.`;

  return {
    shopId,
    surface,
    rawText,
    normalizedText,
    customerName,
    customerPhone: extractedPhone,
    amount,
    items,
    type,
    wireType: mapKhataTypeToWire(type),
    confidence: Math.round(confidence * 100) / 100,
    requiresConfirmation,
    warnings,
    suggestedIdempotencyKey,
    hindiSummary,
  };
}
