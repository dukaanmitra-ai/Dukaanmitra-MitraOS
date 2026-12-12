import crypto from 'crypto';
import policySpec from './policy-spec.json';

export const TIER_VERSION = policySpec.tierVersion;
export const MAX_CLAIMS_BYTES = policySpec.maxClaimsBytes;

export const CANONICAL_ROLES = [
  'super_admin',
  'sales_rep',
  'delivery_lead',
  'finance',
  'client',
] as const;

export type CanonicalRole = (typeof CANONICAL_ROLES)[number];
export type AccountStatus = 'active' | 'pending' | 'suspended';

export type RbacPermission =
  | 'shop:read'
  | 'shop:update'
  | 'shop:delete'
  | 'ledger:read'
  | 'ledger:propose'
  | 'ledger:write'
  | 'ledger:approve'
  | 'customer:read'
  | 'customer:write'
  | 'inventory:read'
  | 'inventory:write'
  | 'knowledge:read'
  | 'knowledge:write'
  | 'insights:read'
  | 'insights:delete'
  | 'ai:invoke'
  | 'ai:approve_action'
  | 'whatsapp:send'
  | 'billing:manage'
  | 'sales:metrics'
  | 'fulfillment:manage'
  | 'admin:metrics'
  | 'admin:shops'
  | 'audit:read'
  | 'claims:sync';

export interface FirebaseCustomClaims {
  readonly role: CanonicalRole;
  readonly tenantId: string | null;
  readonly status: AccountStatus;
  readonly tierVersion: number;
}

export interface LedgerApprovalPayload {
  readonly approvalId: string;
  readonly approverUid: string;
  readonly approverRole: 'super_admin' | 'finance';
  readonly tenantId: string;
  readonly actionId?: string;
  readonly amount?: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

const CANONICAL_ROLE_SET = new Set<string>(CANONICAL_ROLES);
const LEDGER_APPROVAL_ROLE_SET = new Set<string>(policySpec.ledgerApprovalRoles);
const ALLOWED_CLAIM_KEYS = new Set<string>(policySpec.allowedClaimKeys);
const SERVICE_ACCOUNT_PREFIXES: readonly string[] = policySpec.serviceAccountPrefixes;
const LEGACY_ROLE_MAP: Readonly<Record<string, CanonicalRole>> =
  policySpec.legacyRoleMap as Record<string, CanonicalRole>;

export const ROLE_PERMISSIONS: Readonly<Record<CanonicalRole, ReadonlySet<RbacPermission>>> = {
  super_admin: new Set<RbacPermission>(policySpec.permissionMatrix.super_admin as RbacPermission[]),
  finance: new Set<RbacPermission>(policySpec.permissionMatrix.finance as RbacPermission[]),
  sales_rep: new Set<RbacPermission>(policySpec.permissionMatrix.sales_rep as RbacPermission[]),
  delivery_lead: new Set<RbacPermission>(policySpec.permissionMatrix.delivery_lead as RbacPermission[]),
  client: new Set<RbacPermission>(policySpec.permissionMatrix.client as RbacPermission[]),
};

export function isCanonicalRole(value: unknown): value is CanonicalRole {
  return typeof value === 'string' && CANONICAL_ROLE_SET.has(value);
}

export function isValidAccountStatus(value: unknown): value is AccountStatus {
  return value === 'active' || value === 'pending' || value === 'suspended';
}

export function isServiceAccountActor(actorId: string | undefined | null): boolean {
  if (!actorId || typeof actorId !== 'string') return false;
  const normalized = actorId.trim().toLowerCase();
  if (!normalized) return false;
  return SERVICE_ACCOUNT_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(prefix),
  );
}

export function mapLegacyRole(rawRole: unknown): CanonicalRole | null {
  if (typeof rawRole !== 'string') return null;
  const key = rawRole.trim().toLowerCase();
  if (!key || key === 'ai_agent' || key === 'system') return null;
  return LEGACY_ROLE_MAP[key] ?? null;
}

export function hasPermission(role: CanonicalRole, permission: RbacPermission): boolean {
  const perms = ROLE_PERMISSIONS[role];
  return Boolean(perms && perms.has(permission));
}

export function canApproveLedger(
  role: unknown,
  actorId?: string | null,
): role is 'super_admin' | 'finance' {
  if (isServiceAccountActor(actorId)) return false;
  return typeof role === 'string' && LEDGER_APPROVAL_ROLE_SET.has(role);
}

/**
 * Builds a minimal Firebase custom claims payload strictly limited to
 * `{ role, tenantId, status, tierVersion }` and verified under 1000 bytes.
 */
export function buildCustomClaims(input: {
  uid?: string;
  role: CanonicalRole;
  tenantId?: string | null;
  status?: AccountStatus;
  tierVersion?: number;
}): FirebaseCustomClaims {
  if (!isCanonicalRole(input.role)) {
    throw new Error(`Invalid canonical role: ${String(input.role)}`);
  }
  if (input.uid && isServiceAccountActor(input.uid) && LEDGER_APPROVAL_ROLE_SET.has(input.role)) {
    throw new Error(
      `Service account "${input.uid}" cannot be assigned "${input.role}" approval privileges.`,
    );
  }
  const status: AccountStatus = input.status ?? 'active';
  if (!isValidAccountStatus(status)) {
    throw new Error(`Invalid account status: ${String(status)}`);
  }
  const tenantId =
    typeof input.tenantId === 'string' && input.tenantId.trim().length > 0
      ? input.tenantId.trim()
      : null;

  const claims: FirebaseCustomClaims = Object.freeze({
    role: input.role,
    tenantId,
    status,
    tierVersion: input.tierVersion ?? TIER_VERSION,
  });

  const serializedBytes = Buffer.byteLength(JSON.stringify(claims), 'utf8');
  if (serializedBytes > MAX_CLAIMS_BYTES) {
    throw new Error(
      `Firebase custom claims payload (${serializedBytes} bytes) exceeds ${MAX_CLAIMS_BYTES}-byte limit.`,
    );
  }

  return claims;
}

export function verifyClaimsPayload(
  rawClaims: Record<string, unknown> | null | undefined,
): { valid: true; claims: FirebaseCustomClaims } | { valid: false; reason: string } {
  if (!rawClaims || typeof rawClaims !== 'object') {
    return { valid: false, reason: 'Missing custom claims payload.' };
  }

  const role = rawClaims.role;
  const status = rawClaims.status;
  const tierVersion = rawClaims.tierVersion;
  const tenantIdRaw = rawClaims.tenantId;

  if (!isCanonicalRole(role)) {
    return { valid: false, reason: `Invalid or missing 5-tier role claim: ${String(role)}` };
  }
  if (!isValidAccountStatus(status)) {
    return { valid: false, reason: `Invalid or missing status claim: ${String(status)}` };
  }
  if (typeof tierVersion !== 'number' || tierVersion < TIER_VERSION) {
    return { valid: false, reason: `Unsupported tierVersion claim: ${String(tierVersion)}` };
  }
  if (tenantIdRaw !== null && tenantIdRaw !== undefined && typeof tenantIdRaw !== 'string') {
    return { valid: false, reason: 'tenantId claim must be a string or null.' };
  }

  const tenantId =
    typeof tenantIdRaw === 'string' && tenantIdRaw.trim().length > 0 ? tenantIdRaw.trim() : null;

  const claims: FirebaseCustomClaims = Object.freeze({
    role,
    tenantId,
    status,
    tierVersion,
  });

  for (const key of Object.keys(claims)) {
    if (!ALLOWED_CLAIM_KEYS.has(key)) {
      return { valid: false, reason: `Unexpected claim key: ${key}` };
    }
  }

  const bytes = Buffer.byteLength(JSON.stringify(claims), 'utf8');
  if (bytes > MAX_CLAIMS_BYTES) {
    return { valid: false, reason: `Claims payload exceeds ${MAX_CLAIMS_BYTES} bytes.` };
  }

  return { valid: true, claims };
}

function getApprovalSecret(overrideSecret?: string): string {
  const secret =
    overrideSecret ??
    process.env.LEDGER_APPROVAL_SECRET ??
    process.env.APP_SECRET ??
    '';
  if (!secret) {
    throw new Error('LEDGER_APPROVAL_SECRET must be configured for ledger sign-off verification.');
  }
  return secret;
}

export function createLedgerApprovalToken(
  payload: Omit<LedgerApprovalPayload, 'issuedAt' | 'expiresAt'> & {
    ttlMs?: number;
    nowMs?: number;
  },
  secret?: string,
): string {
  if (!canApproveLedger(payload.approverRole, payload.approverUid)) {
    throw new Error('Only human super_admin or finance users can issue ledger approval tokens.');
  }
  const nowMs = payload.nowMs ?? Date.now();
  const ttlMs = payload.ttlMs ?? 15 * 60 * 1000;
  const fullPayload: LedgerApprovalPayload = {
    approvalId: payload.approvalId,
    approverUid: payload.approverUid,
    approverRole: payload.approverRole,
    tenantId: payload.tenantId,
    actionId: payload.actionId,
    amount: payload.amount,
    issuedAt: nowMs,
    expiresAt: nowMs + ttlMs,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getApprovalSecret(secret))
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyLedgerApprovalToken(
  token: string | undefined | null,
  expectedTenantId: string,
  options?: { secret?: string; nowMs?: number },
): { valid: true; payload: LedgerApprovalPayload } | { valid: false; reason: string } {
  if (!token || typeof token !== 'string') {
    return { valid: false, reason: 'Missing ledger approval token.' };
  }
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: 'Malformed ledger approval token.' };
  }
  const [encoded, providedSig] = parts;
  let expectedSig: string;
  try {
    expectedSig = crypto
      .createHmac('sha256', getApprovalSecret(options?.secret))
      .update(encoded)
      .digest('base64url');
  } catch (err) {
    return { valid: false, reason: err instanceof Error ? err.message : 'Approval secret unavailable.' };
  }

  const bufA = Buffer.from(providedSig, 'utf8');
  const bufB = Buffer.from(expectedSig, 'utf8');
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    return { valid: false, reason: 'Invalid ledger approval signature.' };
  }

  let parsed: LedgerApprovalPayload;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as LedgerApprovalPayload;
  } catch {
    return { valid: false, reason: 'Corrupted ledger approval payload.' };
  }

  if (!canApproveLedger(parsed.approverRole, parsed.approverUid)) {
    return {
      valid: false,
      reason: 'Ledger approval must be signed by a non-service super_admin or finance user.',
    };
  }
  const nowMs = options?.nowMs ?? Date.now();
  if (typeof parsed.expiresAt !== 'number' || parsed.expiresAt <= nowMs) {
    return { valid: false, reason: 'Ledger approval token has expired.' };
  }
  if (parsed.approverRole !== 'super_admin' && parsed.tenantId !== expectedTenantId) {
    return { valid: false, reason: 'Ledger approval tenant mismatch.' };
  }

  return { valid: true, payload: parsed };
}
