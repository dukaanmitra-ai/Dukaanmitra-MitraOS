import { auth } from '../firebase';

const CORE_ENGINE_BASE_URL =
  ((import.meta as any)?.env?.VITE_CORE_ENGINE_URL as string | undefined) ||
  'http://localhost:3000';

function createIdempotencyKey(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

async function getAuthHeaders(idempotencyKey?: string): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const token = auth?.currentUser ? await auth.currentUser.getIdToken() : null;
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }
  return headers;
}

export interface CoreApprovalRequest {
  actionType: 'ALERT_ACTION' | 'BLAST_CAMPAIGN' | 'LEDGER_MUTATION' | 'KHATA_CORRECTION';
  targetId?: string;
  title: string;
  description?: string;
  outcome: 'APPROVED' | 'REJECTED' | 'EXECUTED';
  payload?: Record<string, unknown>;
}

export interface CoreApprovalResponse {
  success: boolean;
  deduplicated?: boolean;
  approval?: {
    id: string;
    reviewerId: string;
    reviewerRole: string;
    reviewedAt: string;
    outcome: string;
  };
  error?: string;
}

export async function submitCanonicalApproval(
  storeId: string,
  payload: CoreApprovalRequest,
  idempotencyKey: string = createIdempotencyKey('mitraos_approval')
): Promise<CoreApprovalResponse> {
  const headers = await getAuthHeaders(idempotencyKey);
  const res = await fetch(
    `${CORE_ENGINE_BASE_URL}/api/ledger/${encodeURIComponent(storeId)}/approvals`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...payload, idempotencyKey }),
    }
  );
  const data = (await res.json().catch(() => ({}))) as CoreApprovalResponse;
  if (!res.ok) {
    throw new Error(data.error || `Approval failed (${res.status})`);
  }
  return data;
}
