import { FieldValue } from 'firebase-admin/firestore';
import { adminAuth, adminDb } from '@/lib/firebase-admin';
import {
  buildCustomClaims,
  isCanonicalRole,
  isServiceAccountActor,
  mapLegacyRole,
  TIER_VERSION,
  type AccountStatus,
  type CanonicalRole,
  type FirebaseCustomClaims,
} from '@/lib/rbac';

export interface ClaimsSyncDeps {
  getUserDoc: (uid: string) => Promise<Record<string, unknown> | null>;
  setCustomUserClaims: (uid: string, claims: FirebaseCustomClaims) => Promise<void>;
  markClaimsSynced: (uid: string, claims: FirebaseCustomClaims) => Promise<void>;
}

function getDefaultClaimsSyncDeps(): ClaimsSyncDeps {
  return {
    getUserDoc: async (uid: string) => {
      const snap = await adminDb.collection('users').doc(uid).get();
      if (!snap.exists) return null;
      return (snap.data() ?? null) as Record<string, unknown> | null;
    },
    setCustomUserClaims: async (uid: string, claims: FirebaseCustomClaims) => {
      await adminAuth.setCustomUserClaims(uid, { ...claims });
    },
    markClaimsSynced: async (uid: string, claims: FirebaseCustomClaims) => {
      await adminDb.collection('users').doc(uid).set(
        {
          role: claims.role,
          shopId: claims.tenantId,
          tenantId: claims.tenantId,
          status: claims.status,
          tierVersion: claims.tierVersion,
          claimsSyncedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    },
  };
}

/**
 * Server-only provisioning flow that reads authoritative `users/{uid}` and
 * writes minimal signed Firebase Auth custom claims (`role`, `tenantId`,
 * `status`, `tierVersion`) strictly under the 1000-byte payload limit.
 */
export async function syncUserCustomClaims(
  uid: string,
  deps: ClaimsSyncDeps = getDefaultClaimsSyncDeps(),
): Promise<FirebaseCustomClaims> {
  if (!uid || typeof uid !== 'string' || !uid.trim()) {
    throw new Error('A valid uid is required to sync custom claims.');
  }

  const profile = await deps.getUserDoc(uid);
  if (!profile) {
    throw new Error(`Authoritative users/${uid} document not found.`);
  }

  const rawRole = profile.role;
  const canonicalRole: CanonicalRole | null = isCanonicalRole(rawRole)
    ? rawRole
    : mapLegacyRole(rawRole);

  if (!canonicalRole) {
    throw new Error(`Unrecognized user role "${String(rawRole)}" for uid "${uid}".`);
  }

  if (
    isServiceAccountActor(uid) &&
    (canonicalRole === 'super_admin' || canonicalRole === 'finance')
  ) {
    throw new Error(
      `Service account "${uid}" cannot be provisioned with "${canonicalRole}" ledger approval privileges.`,
    );
  }

  const rawStatus = profile.status;
  const status: AccountStatus =
    rawStatus === 'pending' || rawStatus === 'suspended' ? rawStatus : 'active';

  const rawTenant = profile.tenantId ?? profile.shopId;
  const tenantId =
    typeof rawTenant === 'string' && rawTenant.trim().length > 0 ? rawTenant.trim() : null;

  const claims = buildCustomClaims({
    uid,
    role: canonicalRole,
    tenantId,
    status,
    tierVersion: TIER_VERSION,
  });

  await deps.setCustomUserClaims(uid, claims);
  await deps.markClaimsSynced(uid, claims);

  return claims;
}
