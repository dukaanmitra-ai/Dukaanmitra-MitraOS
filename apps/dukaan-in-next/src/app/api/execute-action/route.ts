import { NextRequest, NextResponse } from 'next/server';
import { executeAction } from '@/lib/services/action-engine';
import {
  NextAuthError,
  verifyNextRequestAuth,
  type NextAuthVerifierDeps,
} from '@/lib/server-auth';
import { hasPermission } from '@/lib/rbac';

type ExecuteActionBody = {
  action?: {
    type?: string;
    payload?: {
      shopId?: string;
      customerPhone?: string;
      transaction?: {
        customer_name?: string;
        amount?: number;
        items?: string;
        type?: 'credit' | 'payment';
      };
    };
  };
  approvalToken?: string;
  actor?: Record<string, unknown>;
};

const MAX_STRING_LENGTH = 500;
const ALLOWED_ACTION_TYPES = new Set(['ADD_LEDGER_ENTRY', 'SEND_REMINDER']);
const DANGEROUS_INPUT_PATTERN = /(<script|<\/script>|javascript:|onerror\s*=|onload\s*=|--|;\s*drop\s+table)/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, MAX_STRING_LENGTH);
  if (!trimmed || DANGEROUS_INPUT_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function validateAndNormalizeBody(
  body: unknown,
): { valid: true; data: ExecuteActionBody } | { valid: false; status: number; message: string } {
  if (!isPlainObject(body)) {
    return { valid: false, status: 400, message: 'Payload must be a JSON object.' };
  }

  const parsed = body as ExecuteActionBody;

  // Explicitly reject client-supplied actor.role or actor spoofing attempts.
  if (isPlainObject(parsed.actor) && parsed.actor.role !== undefined) {
    return {
      valid: false,
      status: 400,
      message: 'Client-supplied actor.role is forbidden; role is derived strictly from the verified Firebase ID token.',
    };
  }

  if (!isPlainObject(parsed.action)) {
    return { valid: false, status: 400, message: 'Missing action object.' };
  }

  const actionType = sanitizeText(parsed.action.type);
  const payload = parsed.action.payload;

  if (!actionType || !ALLOWED_ACTION_TYPES.has(actionType) || !isPlainObject(payload)) {
    return { valid: false, status: 400, message: 'Invalid or unsupported action type.' };
  }

  const payloadShopId = sanitizeText(payload.shopId);
  const customerPhone = sanitizeText(payload.customerPhone);
  const transaction = payload.transaction;
  const transactionType = sanitizeText(transaction?.type);
  const customerName = sanitizeText(transaction?.customer_name);
  const items = sanitizeText(transaction?.items);
  const amount = transaction?.amount;

  if (
    !payloadShopId ||
    !customerPhone ||
    !/^\+?[0-9]{10,15}$/.test(customerPhone) ||
    !transactionType ||
    (transactionType !== 'credit' && transactionType !== 'payment') ||
    typeof amount !== 'number' ||
    !Number.isFinite(amount) ||
    amount <= 0 ||
    amount > 10_000_000
  ) {
    return { valid: false, status: 400, message: 'Invalid action payload fields.' };
  }

  const approvalToken =
    typeof parsed.approvalToken === 'string' && parsed.approvalToken.trim().length > 0
      ? parsed.approvalToken.trim()
      : undefined;

  return {
    valid: true,
    data: {
      action: {
        type: actionType,
        payload: {
          shopId: payloadShopId,
          customerPhone,
          transaction: {
            customer_name: customerName ?? undefined,
            amount,
            items: items ?? undefined,
            type: transactionType as 'credit' | 'payment',
          },
        },
      },
      approvalToken,
    },
  };
}

export async function handleExecuteActionPost(
  request: Request,
  deps?: { authVerifier?: NextAuthVerifierDeps; execute?: typeof executeAction },
): Promise<NextResponse> {
  try {
    // 1. Verify Firebase ID token & 5-tier custom claims. Default deny on failure.
    const authCtx = await verifyNextRequestAuth(request, deps?.authVerifier);

    const body = await request.json().catch(() => null);
    const validated = validateAndNormalizeBody(body);
    if (!validated.valid) {
      return NextResponse.json(
        { success: false, message: validated.message },
        { status: validated.status },
      );
    }

    const action = validated.data.action!;
    const targetShopId = action.payload!.shopId!;

    // 2. Enforce 5-tier RBAC permissions
    if (action.type === 'ADD_LEDGER_ENTRY' && !hasPermission(authCtx.role, 'ledger:propose')) {
      return NextResponse.json(
        {
          success: false,
          code: 'FORBIDDEN',
          message: `Role "${authCtx.role}" is not authorized to propose or mutate financial ledgers.`,
        },
        { status: 403 },
      );
    }

    if (action.type === 'SEND_REMINDER' && !hasPermission(authCtx.role, 'whatsapp:send')) {
      return NextResponse.json(
        {
          success: false,
          code: 'FORBIDDEN',
          message: `Role "${authCtx.role}" is not authorized to send reminders.`,
        },
        { status: 403 },
      );
    }

    // 3. Enforce strict tenant isolation
    if (authCtx.role !== 'super_admin' && authCtx.tenantId !== targetShopId) {
      return NextResponse.json(
        {
          success: false,
          code: 'CROSS_TENANT_DENIED',
          message: 'Forbidden: cross-tenant action denied.',
        },
        { status: 403 },
      );
    }

    const verifiedActor = {
      id: authCtx.uid,
      role: authCtx.role,
      tenantId: authCtx.tenantId ?? undefined,
      shopId: authCtx.tenantId ?? undefined,
    };

    const runner = deps?.execute ?? executeAction;
    const result = await runner(
      action,
      verifiedActor,
      undefined,
      { approvalToken: validated.data.approvalToken },
    );

    const statusCode = result.success
      ? 200
      : result.code === 'FORBIDDEN' || result.code === 'APPROVAL_REQUIRED'
        ? 403
        : 400;

    return NextResponse.json(result, { status: statusCode });
  } catch (error) {
    if (error instanceof NextAuthError) {
      return NextResponse.json(
        { success: false, message: error.message, code: error.code },
        { status: error.status },
      );
    }
    console.error('[API_ERROR] /api/execute-action failed');
    return NextResponse.json(
      { success: false, message: 'Failed to execute action.' },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  return handleExecuteActionPost(request);
}
