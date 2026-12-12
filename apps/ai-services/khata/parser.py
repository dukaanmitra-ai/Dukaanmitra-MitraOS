"""
Deterministic Hinglish Khata Parser for Python FastAPI AI Services.
Mirrors the canonical TypeScript parser in `server/khata/hinglishParser.ts`.
"""

import hashlib
import re
from typing import Dict, List, Optional, Tuple

MAX_KHATA_TEXT_LENGTH = 1000
MAX_KHATA_AMOUNT_INR = 10_000_000.0

DEVANAGARI_DIGITS = str.maketrans("०१२३४५६७८९", "0123456789")

DANGEROUS_INPUT_PATTERNS = [
    re.compile(r"<script\b", re.IGNORECASE),
    re.compile(r"</script>", re.IGNORECASE),
    re.compile(r"javascript\s*:", re.IGNORECASE),
    re.compile(r"\bon(?:error|load|click)\s*=", re.IGNORECASE),
    re.compile(r";\s*(?:drop|delete|truncate|alter)\s+table\b", re.IGNORECASE),
    re.compile(
        r"\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:(?:previous|prior|system)\s+)+(?:instructions?|prompts?)\b",
        re.IGNORECASE,
    ),
]

PAYMENT_KEYWORDS = [
    re.compile(r"\b(?:jama|diya|diye|paid|payment|received|recv|wapas|vasooli?|chukaya?|upi|gpay|phonepe|paytm)\b", re.IGNORECASE),
    re.compile(r"\bde\s+gay[ae]\b", re.IGNORECASE),
    re.compile(r"जमा|भुगतान|दिया|दिए|नकद"),
]

UDHAAR_KEYWORDS = [
    re.compile(r"\b(?:udhaari?|udhar|udari|baaki|baki|credit|liya|liye|likh(?:lo|lena|do|na)?)\b", re.IGNORECASE),
    re.compile(r"\b(?:le\s+gay[ae]|khate?\s+me)\b", re.IGNORECASE),
    re.compile(r"उधार|उधारी|बाकी|लिया|लिख"),
]

HINDI_NUMBER_PHRASES: List[Tuple[re.Pattern, int]] = [
    (re.compile(r"\bdedh\s+sau\b", re.IGNORECASE), 150),
    (re.compile(r"\bdhai\s+sau\b", re.IGNORECASE), 250),
    (re.compile(r"\bpaanch\s+sau\b|\bpanch\s+sau\b", re.IGNORECASE), 500),
    (re.compile(r"\bek\s+haza?ar\b", re.IGNORECASE), 1000),
    (re.compile(r"\bdo\s+haza?ar\b", re.IGNORECASE), 2000),
]

STOP_WORDS = {
    "ne", "ka", "ke", "ki", "ko", "se", "me", "mein", "par", "pe",
    "rs", "inr", "rupaye", "rupee", "rupees", "rupaya", "for", "of", "to", "from",
    "udhaar", "udhar", "udhaari", "udari", "baaki", "baki", "credit",
    "jama", "diya", "diye", "paid", "payment", "received", "recv", "wapas",
    "vasool", "vasooli", "chuka", "chukaya", "liya", "liye", "likh", "likhlo",
    "likhlena", "likhdo", "khata", "khate", "gaya", "gaye", "de", "le", "lo", "do",
    "upi", "gpay", "phonepe", "paytm", "cash",
    "उधार", "उधारी", "बाकी", "जमा", "भुगतान", "दिया", "दिए", "लिया", "लिख",
    "का", "के", "की", "ने", "को", "से", "रुपये", "रुपए",
}

KNOWN_ITEM_HINTS = {
    "dudh", "doodh", "milk", "tel", "oil", "aata", "atta", "flour", "chini",
    "cheeni", "sugar", "chawal", "rice", "dal", "daal", "sabji", "sabzi",
    "chai", "tea", "namak", "salt", "soap", "sabun", "biscuit", "bread",
    "ration", "kirana", "saman", "दूध", "तेल", "आटा", "चीनी", "चावल", "दाल", "सब्जी",
}


class KhataParseException(Exception):
    def __init__(self, status_code: int, code: str, message: str, field_errors: Optional[Dict[str, str]] = None):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.field_errors = field_errors or {}


def normalize_indian_phone(raw: Optional[str]) -> Optional[str]:
    if not raw or not isinstance(raw, str):
        return None
    digits = re.sub(r"\D", "", raw.translate(DEVANAGARI_DIGITS))
    if len(digits) == 12 and digits.startswith("91"):
        return digits[2:]
    if len(digits) == 11 and digits.startswith("0"):
        return digits[1:]
    if len(digits) == 10 and digits.isdigit():
        return digits
    return None


def _title_token(tok: str) -> str:
    if not tok:
        return tok
    if any(ord(ch) > 127 for ch in tok):
        return tok
    return tok[0].upper() + tok[1:].lower()


def parse_hinglish_khata_text(
    *,
    shop_id: str,
    raw_text: str,
    surface: str = "studio_web",
    default_customer_phone: Optional[str] = None,
    default_customer_name: Optional[str] = None,
) -> Dict[str, object]:
    clean_shop_id = (shop_id or "").strip()
    if len(clean_shop_id) < 2:
        raise KhataParseException(400, "INVALID_SHOP_ID", "A valid shopId is required.")

    if not isinstance(raw_text, str) or not raw_text.strip():
        raise KhataParseException(400, "INVALID_INPUT", "Khata text cannot be empty.")

    text = raw_text.strip()
    if len(text) > MAX_KHATA_TEXT_LENGTH:
        raise KhataParseException(400, "INPUT_TOO_LONG", f"Khata text cannot exceed {MAX_KHATA_TEXT_LENGTH} characters.")

    for rx in DANGEROUS_INPUT_PATTERNS:
        if rx.search(text):
            raise KhataParseException(400, "UNSAFE_INPUT", "Input rejected by security policy.")

    working = re.sub(r"\s+", " ", text.translate(DEVANAGARI_DIGITS)).strip()
    normalized_text = working
    warnings: List[str] = []

    # 1. Extract 10-digit Indian phone
    extracted_phone: Optional[str] = None
    phone_match = re.search(r"(?<!\d)(?:\+?91[\s-]?|0)?([6-9]\d{4}[\s-]?\d{5}|\d{10})(?!\d)", working)
    if phone_match:
        cand = re.sub(r"\D", "", phone_match.group(1))
        if len(cand) == 10:
            extracted_phone = cand
            working = re.sub(r"\s+", " ", working.replace(phone_match.group(0), " ", 1)).strip()
    if not extracted_phone and default_customer_phone:
        extracted_phone = normalize_indian_phone(default_customer_phone)

    # 2. Spoken Hindi number phrases
    for rx, val in HINDI_NUMBER_PHRASES:
        working = rx.sub(f" {val} ", working)
    working = re.sub(r"\s+", " ", working).strip()

    # 3. Reject explicit negative numbers
    if re.search(r"(?:^|\s|₹|rs\.?\s*)-\s*\d+", working, re.IGNORECASE):
        raise KhataParseException(400, "INVALID_AMOUNT", "Transaction amount must be a positive number.")

    # 4. Extract amount
    amount: Optional[float] = None
    amount_span = ""
    currency_rx = re.compile(
        r"(?:(?:₹|rs\.?|inr)\s*(\d{1,3}(?:,\d{2,3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)|"
        r"(\d{1,3}(?:,\d{2,3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s*(?:/-|rupaye|rupees?|rupaya|rs\.?|₹))",
        re.IGNORECASE,
    )
    m = currency_rx.search(working)
    if m:
        num_str = (m.group(1) or m.group(2) or "").replace(",", "")
        amount = float(num_str)
        amount_span = m.group(0)
    else:
        num_matches = list(re.finditer(r"(?<!\d)(\d{1,3}(?:,\d{2,3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)(?!\d)", working))
        if num_matches:
            chosen = num_matches[0]
            amount = float(chosen.group(1).replace(",", ""))
            amount_span = chosen.group(0)

    if amount is None:
        raise KhataParseException(422, "AMOUNT_NOT_FOUND", "Could not detect a valid transaction amount.")
    if amount <= 0 or amount > MAX_KHATA_AMOUNT_INR:
        raise KhataParseException(400, "INVALID_AMOUNT", "Transaction amount is out of valid bounds.")
    amount = round(amount, 2)
    if amount_span:
        working = re.sub(r"\s+", " ", working.replace(amount_span, " ", 1)).strip()

    # 5. Classify type
    has_payment = any(rx.search(normalized_text) for rx in PAYMENT_KEYWORDS)
    has_udhaar = any(rx.search(normalized_text) for rx in UDHAAR_KEYWORDS)
    requires_confirmation = False
    if has_payment and has_udhaar:
        tx_type = "payment"
        confidence = 0.58
        requires_confirmation = True
        warnings.append("Both udhaar and payment keywords were detected; please confirm.")
    elif has_payment:
        tx_type = "payment"
        confidence = 0.96
    elif has_udhaar:
        tx_type = "udhaar"
        confidence = 0.96
    else:
        tx_type = "udhaar"
        confidence = 0.82
        requires_confirmation = True
        warnings.append("Inferred 'udhaar' (credit) because no explicit payment keyword was found; please confirm.")

    # 6. Extract customer name & items
    raw_tokens = [t.strip() for t in re.sub(r'[₹,;:!?()\[\]{}"\']', " ", working).split() if t.strip()]
    meaningful = [t for t in raw_tokens if t.lower() not in STOP_WORDS and not re.match(r"^[-/.]+$", t)]

    customer_name = (default_customer_name or "").strip()
    item_tokens: List[str] = []
    if not meaningful:
        if not customer_name:
            customer_name = f"Grahak {extracted_phone[-4:]}" if extracted_phone else "Customer"
            requires_confirmation = True
    elif len(meaningful) == 1:
        if meaningful[0].lower() in KNOWN_ITEM_HINTS:
            item_tokens = [meaningful[0]]
            if not customer_name:
                customer_name = f"Grahak {extracted_phone[-4:]}" if extracted_phone else "Customer"
                requires_confirmation = True
        else:
            customer_name = _title_token(meaningful[0])
    else:
        if meaningful[0].lower() in KNOWN_ITEM_HINTS:
            item_tokens = [meaningful[0]]
            customer_name = _title_token(meaningful[1])
            item_tokens.extend(meaningful[2:])
        else:
            customer_name = _title_token(meaningful[0])
            item_tokens = meaningful[1:]

    items = " ".join(_title_token(t) for t in item_tokens) if item_tokens else ("Payment" if tx_type == "payment" else "Saman")
    if not extracted_phone:
        requires_confirmation = True
        warnings.append("No 10-digit phone number found; add customer phone to persist.")

    key_seed = f"{clean_shop_id}|{extracted_phone or customer_name.lower()}|{tx_type}|{amount}|{items.lower()}|{normalized_text.lower()}"
    suggested_idem = f"khata_{hashlib.sha256(key_seed.encode('utf-8')).hexdigest()[:20]}"

    return {
        "shopId": clean_shop_id,
        "surface": surface,
        "rawText": text,
        "normalizedText": normalized_text,
        "customerName": customer_name,
        "customerPhone": extracted_phone,
        "amount": amount,
        "items": items,
        "type": tx_type,
        "wireType": "credit" if tx_type == "udhaar" else "payment",
        "confidence": confidence,
        "requiresConfirmation": requires_confirmation,
        "warnings": warnings,
        "suggestedIdempotencyKey": suggested_idem,
    }
