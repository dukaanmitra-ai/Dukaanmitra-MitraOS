import {
  buildCustomClaims,
  isCanonicalRole,
  isServiceAccountActor,
  mapLegacyRole,
  TIER_VERSION,
  type AccountStatus,
  type CanonicalRole,
  type FirebaseCustomClaims,
} from './index';

export interface LegacyUserRecord {
  uid: string;
  role: string;
  shopId?: string | null;
  tenantId?: string | null;
  status?: string;
}

export interface MigratedUserRecord {
  uid: string;
  previousRole: string;
  role: CanonicalRole;
  tenantId: string | null;
  status: AccountStatus;
  tierVersion: number;
  claims: FirebaseCustomClaims;
}

/**
 * Deterministically maps a legacy user record (`owner`, `staff`, `franchise_admin`,
 * `manager`, `viewer`, etc.) into the canonical 5-tier model without locking out
 * active merchants.
 */
export function migrateLegacyUserRecord(record: LegacyUserRecord): MigratedUserRecord {
  const mapped: CanonicalRole = isCanonicalRole(record.role)
    ? record.role
    : (mapLegacyRole(record.role) ?? 'client');

  // Guardrail: never grant finance or super_admin to AI/n8n/service accounts.
  const safeRole: CanonicalRole =
    isServiceAccountActor(record.uid) && (mapped === 'super_admin' || mapped === 'finance')
      ? 'client'
      : mapped;

  const status: AccountStatus =
    record.status === 'pending' || record.status === 'suspended' ? record.status : 'active';

  const tenantId =
    typeof record.tenantId === 'string' && record.tenantId.trim()
      ? record.tenantId.trim()
      : typeof record.shopId === 'string' && record.shopId.trim()
        ? record.shopId.trim()
        : null;

  const claims = buildCustomClaims({
    uid: record.uid,
    role: safeRole,
    tenantId,
    status,
    tierVersion: TIER_VERSION,
  });

  return {
    uid: record.uid,
    previousRole: record.role,
    role: safeRole,
    tenantId,
    status,
    tierVersion: TIER_VERSION,
    claims,
  };
}
