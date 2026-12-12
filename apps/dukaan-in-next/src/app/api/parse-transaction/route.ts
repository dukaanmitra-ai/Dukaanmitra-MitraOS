import { NextResponse } from 'next/server';
import { parseTransaction } from '@/ai/flows/transaction-parser-flow';
import { hasPermission } from '@/lib/rbac';
import { NextAuthError, verifyNextRequestAuth } from '@/lib/server-auth';

export const runtime = 'nodejs';

const INJECTION_PATTERN =
  /(<script|<\/script>|javascript:|onerror\s*=|onload\s*=|;\s*drop\s+table|\b(ignore|disregard|forget)\s+(all\s+)?(previous|prior|system)\s+(instructions?|prompts?)\b)/i;

const DEVANAGARI_DIGITS: Record<string, string> = {
  '०': '0', '१': '1', '२': '2', '३': '3', '४': '4',
  '५': '5', '६': '6', '७': '7', '८': '8', '९': '9',
};

function deterministicHinglishParse(rawQuery: string) {
  const normalized = rawQuery
    .replace(/[०-९]/g, (c) => DEVANAGARI_DIGITS[c] ?? c)
    .replace(/\s+/g, ' ')
    .trim();

  let working = normalized;
  let phone: string | undefined;
  const phoneMatch = working.match(/(?<!\d)(?:\+?91[\s-]?|0)?([6-9]\d{9}|\d{10})(?!\d)/);
  if (phoneMatch) {
    phone = phoneMatch[1].replace(/\D/g, '');
    working = working.replace(phoneMatch[0], ' ').replace(/\s+/g, ' ').trim();
  }

  const amountMatch = working.match(/(?:₹|rs\.?|inr)?\s*(\d{1,3}(?:,\d{2,3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/i);
  const amount = amountMatch ? Number(amountMatch[1].replace(/,/g, '')) : 0;
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) {
    return null;
  }
  if (amountMatch) {
    working = working.replace(amountMatch[0], ' ').replace(/\s+/g, ' ').trim();
  }

  const isPayment = /\b(jama|diya|diye|paid|payment|received|wapas|vasool|upi)\b|जमा|भुगतान|दिया/i.test(normalized);
  const isUdhaar = /\b(udhaar|udhar|udari|baaki|baki|credit|liya|likh)\b|उधार|बाकी/i.test(normalized);

  const tokens = working
    .replace(/[₹,;:!?()[\]{}"']/g, ' ')
    .split(/\s+/)
    .filter((t) => t && !/^(ne|ka|ke|ki|ko|se|rs|inr|rupaye|udhaar|udhar|baaki|baki|credit|jama|diya|paid|payment|received|liya|likh|lo|do)$/i.test(t));

  const customer_name = tokens[0] ? tokens[0].charAt(0).toUpperCase() + tokens[0].slice(1) : (phone ? `Grahak ${phone.slice(-4)}` : 'Customer');
  const items = tokens.slice(1).join(' ') || (isPayment ? 'Payment' : 'Saman');

  return {
    phone,
    customer_name,
    amount: Math.round(amount * 100) / 100,
    items,
    type: (isPayment && !isUdhaar ? 'payment' : 'credit') as 'credit' | 'payment',
    confidence_score: isPayment || isUdhaar ? 0.95 : 0.82,
    requires_confirmation: !(isPayment || isUdhaar) || !phone,
  };
}

export async function POST(req: Request) {
  try {
    // Require verified active user and enforce 5-tier RBAC
    const authCtx = await verifyNextRequestAuth(req);
    if (!hasPermission(authCtx.role, 'ledger:read')) {
      return NextResponse.json(
        { error: `Role "${authCtx.role}" is not permitted to invoke merchant khata parsing.`, code: 'PERMISSION_DENIED' },
        { status: 403 },
      );
    }

    const body = (await req.json().catch(() => null)) as { query?: unknown } | null;
    const query = typeof body?.query === 'string' ? body.query.trim() : '';

    if (!query || query.length > 1000) {
      return NextResponse.json(
        { error: 'Query is required and must be under 1000 characters.', code: 'INVALID_INPUT' },
        { status: 400 },
      );
    }

    if (INJECTION_PATTERN.test(query)) {
      return NextResponse.json(
        { error: 'Input rejected by AI safety policy.', code: 'UNSAFE_INPUT' },
        { status: 400 },
      );
    }

    // Prefer deterministic Hinglish parser for reliability & offline safety; fall back to AI flow if needed
    const deterministic = deterministicHinglishParse(query);
    if (deterministic) {
      return NextResponse.json(deterministic);
    }

    const result = await parseTransaction({ query });
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof NextAuthError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status },
      );
    }
    console.error('Parse transaction API error');
    return NextResponse.json(
      { error: 'Failed to parse transaction', code: 'PARSE_FAILED' },
      { status: 500 },
    );
  }
}
