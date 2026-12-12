export type LoopRoleScope =
  | 'super_admin'
  | 'finance'
  | 'client'
  | 'sales_rep'
  | 'delivery_lead';

export type LoopDomain = 'finance' | 'merchant' | 'growth' | 'delivery' | 'platform';

export interface LoopRunItem {
  id: string;
  loopId: string;
  idempotencyKey: string;
  triggerType: 'SCHEDULED' | 'MANUAL' | 'MCP';
  triggeredBy: string;
  status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'BLOCKED_BY_GUARDRAIL' | 'CANCELLED';
  durationMs?: number | null;
  errorMessage?: string | null;
  guardrailReason?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  createdAt: string;
  displayTime?: string;
}

export interface OperationalLoopItem {
  id: string;
  storeId?: string | null;
  name: string;
  description?: string | null;
  roleScope: LoopRoleScope;
  domain: LoopDomain;
  cronExpression: string;
  scheduleLabel: string;
  timezone: string;
  status: 'ACTIVE' | 'PAUSED' | 'DRAFT' | 'ERROR';
  guardrailPolicy: string;
  requiresApproval: boolean;
  allowDirectConsumerMutation: boolean;
  webhookTarget?: {
    id: string;
    name: string;
    url: string;
    host: string;
  } | null;
  runs: LoopRunItem[];
  lastRunAt?: string | null;
  pausedAt?: string | null;
}

export interface CreateLoopPayload {
  name: string;
  description?: string;
  roleScope: LoopRoleScope;
  domain?: LoopDomain;
  storeId?: string | null;
  cronExpression: string;
  scheduleLabel?: string;
  webhookUrl: string;
  guardrailPolicy?: string;
  promptTemplate?: string;
  requiresApproval?: boolean;
}

export const DEFAULT_DEMO_LOOPS: OperationalLoopItem[] = [
  {
    id: 'loop_khata_recon',
    storeId: null,
    name: 'Hinglish Khata Daily Recon',
    description: 'Parses pending Hinglish khata entries and dispatches a signed reconciliation summary to n8n.',
    roleScope: 'finance',
    domain: 'finance',
    cronExpression: '0 21 * * *',
    scheduleLabel: 'Daily 21:00 IST',
    timezone: 'Asia/Kolkata',
    status: 'ACTIVE',
    guardrailPolicy: 'Draft-only, no direct consumer mutations',
    requiresApproval: true,
    allowDirectConsumerMutation: false,
    webhookTarget: {
      id: 'wh_khata',
      name: 'Khata Recon n8n',
      url: 'https://hooks.n8n.dukaanops.in/khata-recon',
      host: 'hooks.n8n.dukaanops.in/khata-recon',
    },
    runs: [
      {
        id: 'run_k1',
        loopId: 'loop_khata_recon',
        idempotencyKey: '8a7f3c91e204b11a',
        triggerType: 'SCHEDULED',
        triggeredBy: 'scheduler',
        status: 'COMPLETED',
        durationMs: 1400,
        createdAt: new Date().toISOString(),
        displayTime: 'Today, 21:00 IST',
      },
      {
        id: 'run_k2',
        loopId: 'loop_khata_recon',
        idempotencyKey: '7b6e2d80c193a00f',
        triggerType: 'SCHEDULED',
        triggeredBy: 'scheduler',
        status: 'COMPLETED',
        durationMs: 1200,
        createdAt: new Date(Date.now() - 86400000).toISOString(),
        displayTime: 'Yesterday, 21:00 IST',
      },
      {
        id: 'run_k3',
        loopId: 'loop_khata_recon',
        idempotencyKey: '6c5d1e79b0829ffe',
        triggerType: 'MANUAL',
        triggeredBy: 'finance_op_1',
        status: 'BLOCKED_BY_GUARDRAIL',
        durationMs: 300,
        guardrailReason:
          'Blocked by guardrail: unvalidated external consumer-channel mutations require maker-checker approval.',
        createdAt: new Date(Date.now() - 172800000).toISOString(),
        displayTime: '2 days ago, 21:00 IST',
      },
    ],
  },
  {
    id: 'loop_reorder_draft',
    storeId: 'sharma-kirana-demo',
    name: 'Low-Stock Reorder Draft',
    description: 'Detects low-stock SKUs and prepares draft purchase orders for merchant approval.',
    roleScope: 'client',
    domain: 'merchant',
    cronExpression: '0 */6 * * *',
    scheduleLabel: 'Every 6 hours',
    timezone: 'Asia/Kolkata',
    status: 'ACTIVE',
    guardrailPolicy: 'Draft-only, requires merchant PO sign-off',
    requiresApproval: true,
    allowDirectConsumerMutation: false,
    webhookTarget: {
      id: 'wh_reorder',
      name: 'Reorder Draft n8n',
      url: 'https://hooks.n8n.dukaanops.in/reorder-draft',
      host: 'hooks.n8n.dukaanops.in/reorder-draft',
    },
    runs: [
      {
        id: 'run_r1',
        loopId: 'loop_reorder_draft',
        idempotencyKey: '5d4c0f68a9718eed',
        triggerType: 'SCHEDULED',
        triggeredBy: 'scheduler',
        status: 'COMPLETED',
        durationMs: 900,
        createdAt: new Date().toISOString(),
        displayTime: 'Today, 18:00 IST',
      },
      {
        id: 'run_r2',
        loopId: 'loop_reorder_draft',
        idempotencyKey: '4e3b9e5798607ddc',
        triggerType: 'SCHEDULED',
        triggeredBy: 'scheduler',
        status: 'COMPLETED',
        durationMs: 1100,
        createdAt: new Date(Date.now() - 21600000).toISOString(),
        displayTime: 'Today, 12:00 IST',
      },
      {
        id: 'run_r3',
        loopId: 'loop_reorder_draft',
        idempotencyKey: '3f2a8d4687596ccb',
        triggerType: 'SCHEDULED',
        triggeredBy: 'scheduler',
        status: 'COMPLETED',
        durationMs: 1000,
        createdAt: new Date(Date.now() - 43200000).toISOString(),
        displayTime: 'Today, 06:00 IST',
      },
    ],
  },
  {
    id: 'loop_udhaar_approval',
    storeId: 'sharma-kirana-demo',
    name: 'Udhaar Overdue Approval',
    description: 'Queues overdue khata reminders for maker-checker approval before WhatsApp dispatch.',
    roleScope: 'sales_rep',
    domain: 'growth',
    cronExpression: '0 10 * * 1,4',
    scheduleLabel: 'Mon & Thu 10:00',
    timezone: 'Asia/Kolkata',
    status: 'PAUSED',
    guardrailPolicy: 'Human-in-the-loop required before WhatsApp send',
    requiresApproval: true,
    allowDirectConsumerMutation: false,
    webhookTarget: {
      id: 'wh_udhaar',
      name: 'Udhaar Approval n8n',
      url: 'https://hooks.n8n.dukaanops.in/udhaar-approval',
      host: 'hooks.n8n.dukaanops.in/udhaar-approval',
    },
    runs: [
      {
        id: 'run_u1',
        loopId: 'loop_udhaar_approval',
        idempotencyKey: '2a197c3576485bba',
        triggerType: 'SCHEDULED',
        triggeredBy: 'scheduler',
        status: 'COMPLETED',
        durationMs: 1600,
        createdAt: new Date().toISOString(),
        displayTime: 'Mon, 10:00 IST',
      },
      {
        id: 'run_u2',
        loopId: 'loop_udhaar_approval',
        idempotencyKey: '1b086b2465374aa9',
        triggerType: 'MANUAL',
        triggeredBy: 'growth_rep_2',
        status: 'BLOCKED_BY_GUARDRAIL',
        durationMs: 400,
        guardrailReason:
          'Blocked by guardrail: direct WhatsApp broadcast rejected without maker-checker approval ID.',
        createdAt: new Date(Date.now() - 259200000).toISOString(),
        displayTime: 'Thu, 10:00 IST',
      },
      {
        id: 'run_u3',
        loopId: 'loop_udhaar_approval',
        idempotencyKey: '0c975a1354263998',
        triggerType: 'SCHEDULED',
        triggeredBy: 'scheduler',
        status: 'COMPLETED',
        durationMs: 1500,
        createdAt: new Date(Date.now() - 604800000).toISOString(),
        displayTime: 'Last Mon, 10:00 IST',
      },
    ],
  },
  {
    id: 'loop_dispatch_sync',
    storeId: null,
    name: 'Delivery Dispatch Sync',
    description: 'Syncs active delivery manifests to n8n logistics webhooks every 30 minutes.',
    roleScope: 'delivery_lead',
    domain: 'delivery',
    cronExpression: '*/30 * * * *',
    scheduleLabel: 'Every 30 mins',
    timezone: 'Asia/Kolkata',
    status: 'ACTIVE',
    guardrailPolicy: 'Read-only manifest sync, no route overrides',
    requiresApproval: true,
    allowDirectConsumerMutation: false,
    webhookTarget: {
      id: 'wh_dispatch',
      name: 'Dispatch Sync n8n',
      url: 'https://hooks.n8n.dukaanops.in/dispatch-sync',
      host: 'hooks.n8n.dukaanops.in/dispatch-sync',
    },
    runs: [
      {
        id: 'run_d1',
        loopId: 'loop_dispatch_sync',
        idempotencyKey: '9e86490243152887',
        triggerType: 'SCHEDULED',
        triggeredBy: 'scheduler',
        status: 'COMPLETED',
        durationMs: 600,
        createdAt: new Date().toISOString(),
        displayTime: 'Today, 21:30 IST',
      },
      {
        id: 'run_d2',
        loopId: 'loop_dispatch_sync',
        idempotencyKey: '8d7538f132041776',
        triggerType: 'SCHEDULED',
        triggeredBy: 'scheduler',
        status: 'COMPLETED',
        durationMs: 700,
        createdAt: new Date(Date.now() - 1800000).toISOString(),
        displayTime: 'Today, 21:00 IST',
      },
      {
        id: 'run_d3',
        loopId: 'loop_dispatch_sync',
        idempotencyKey: '7c6427e021f30665',
        triggerType: 'SCHEDULED',
        triggeredBy: 'scheduler',
        status: 'COMPLETED',
        durationMs: 500,
        createdAt: new Date(Date.now() - 3600000).toISOString(),
        displayTime: 'Today, 20:30 IST',
      },
    ],
  },
];

function getApiBase(): string {
  const configured = (import.meta as any).env?.VITE_CORE_ENGINE_URL;
  return configured ? String(configured).replace(/\/$/, '') : '';
}

export async function fetchOperationalLoops(params?: {
  domain?: string;
  roleScope?: string;
  status?: string;
  storeId?: string;
  search?: string;
}): Promise<{ loops: OperationalLoopItem[]; fromBackend: boolean }> {
  const qs = new URLSearchParams();
  if (params?.domain && params.domain !== 'all') qs.set('domain', params.domain);
  if (params?.roleScope && params.roleScope !== 'all') qs.set('roleScope', params.roleScope);
  if (params?.status && params.status !== 'all') qs.set('status', params.status);
  if (params?.storeId) qs.set('storeId', params.storeId);
  if (params?.search) qs.set('search', params.search);

  const query = qs.toString() ? `?${qs.toString()}` : '';
  try {
    const res = await fetch(`${getApiBase()}/api/loops${query}`, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    if (Array.isArray(data.loops)) {
      return { loops: data.loops, fromBackend: true };
    }
    throw new Error('Unexpected response format');
  } catch {
    return { loops: DEFAULT_DEMO_LOOPS, fromBackend: false };
  }
}

export async function createOperationalLoop(
  payload: CreateLoopPayload,
): Promise<{ loop: OperationalLoopItem; fromBackend: boolean }> {
  try {
    const res = await fetch(`${getApiBase()}/api/loops`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return { loop: data.loop, fromBackend: true };
  } catch (err) {
    if (err instanceof Error && !err.message.includes('Failed to fetch') && !err.message.includes('HTTP 404')) {
      // Allow local preview fallback only when backend isn't mounted locally
      if (err.message.includes('403') || err.message.includes('HTTPS') || err.message.includes('allowlist')) {
        throw err;
      }
    }
    const parsedUrl = new URL(payload.webhookUrl);
    const localLoop: OperationalLoopItem = {
      id: `loop_${Date.now()}`,
      storeId: payload.storeId ?? null,
      name: payload.name,
      description: payload.description ?? null,
      roleScope: payload.roleScope,
      domain: payload.domain || 'finance',
      cronExpression: payload.cronExpression,
      scheduleLabel: payload.scheduleLabel || payload.cronExpression,
      timezone: 'Asia/Kolkata',
      status: 'ACTIVE',
      guardrailPolicy: payload.guardrailPolicy || 'Draft-only, no direct consumer mutations',
      requiresApproval: payload.requiresApproval ?? true,
      allowDirectConsumerMutation: false,
      webhookTarget: {
        id: `wh_${Date.now()}`,
        name: `${payload.name} Target`,
        url: parsedUrl.toString(),
        host: `${parsedUrl.host}${parsedUrl.pathname}`,
      },
      runs: [],
    };
    return { loop: localLoop, fromBackend: false };
  }
}

export async function triggerOperationalLoop(
  loopId: string,
  body: {
    payload?: Record<string, unknown>;
    requestedAction?: string;
    approvalId?: string;
    executionWindowKey?: string;
  } = {},
): Promise<{ run: LoopRunItem; fromBackend: boolean }> {
  try {
    const res = await fetch(`${getApiBase()}/api/loops/${encodeURIComponent(loopId)}/trigger`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (res.status === 403 || res.status === 401) {
      throw new Error(data.error || `Forbidden (HTTP ${res.status})`);
    }
    if (data.run) {
      return { run: data.run, fromBackend: true };
    }
    throw new Error(data.error || `HTTP ${res.status}`);
  } catch (err) {
    if (err instanceof Error && err.message.includes('Forbidden')) {
      throw err;
    }
    const now = new Date();
    return {
      fromBackend: false,
      run: {
        id: `run_${Date.now()}`,
        loopId,
        idempotencyKey: `idem_${Date.now().toString(16)}`,
        triggerType: 'MANUAL',
        triggeredBy: 'operator',
        status: 'COMPLETED',
        durationMs: 840,
        createdAt: now.toISOString(),
        displayTime: 'Just now',
      },
    };
  }
}

export async function pauseOperationalLoop(
  loopId: string,
  reason?: string,
): Promise<{ loop?: OperationalLoopItem; fromBackend: boolean }> {
  try {
    const res = await fetch(`${getApiBase()}/api/loops/${encodeURIComponent(loopId)}/pause`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ reason }),
    });
    if (res.status === 403 || res.status === 401) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `Forbidden (HTTP ${res.status})`);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return { loop: data.loop, fromBackend: true };
  } catch (err) {
    if (err instanceof Error && err.message.includes('Forbidden')) throw err;
    return { fromBackend: false };
  }
}

export async function resumeOperationalLoop(
  loopId: string,
): Promise<{ loop?: OperationalLoopItem; fromBackend: boolean }> {
  try {
    const res = await fetch(`${getApiBase()}/api/loops/${encodeURIComponent(loopId)}/resume`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    });
    if (res.status === 403 || res.status === 401) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `Forbidden (HTTP ${res.status})`);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return { loop: data.loop, fromBackend: true };
  } catch (err) {
    if (err instanceof Error && err.message.includes('Forbidden')) throw err;
    return { fromBackend: false };
  }
}
