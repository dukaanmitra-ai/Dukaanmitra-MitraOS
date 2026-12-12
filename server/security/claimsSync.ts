import { FieldValue } from "firebase-admin/firestore";
import {
  buildCustomClaims,
  isCanonicalRole,
  isServiceAccountActor,
  mapLegacyRole,
  TIER_VERSION,
  type AccountStatus,
  type CanonicalRole,
  type FirebaseCustomClaims,
} from "../../packages/rbac-policy/index";
import { getFirebaseAdmin, ServerSecurityError } from "./firebaseAdmin";

export interface ClaimsSyncAdapter {
  getUserDoc: (uid: string) => Promise<Record<string, unknown> | null>;
  setCustomUserClaims: (uid: string, claims: FirebaseCustomClaims) => Promise<void>;
  updateUserSyncMetadata: (uid: string, claims: FirebaseCustomClaims) => Promise<void>;
}

function createDefaultClaimsSyncAdapter(): ClaimsSyncAdapter {
  const { auth, db } = getFirebaseAdmin();
  return {
    getUserDoc: async (uid) => {
      const snap = await db.collection("users").doc(uid).get();
      return snap.exists ? ((snap.data() ?? null) as Record<string, unknown> | null) : null;
    },
    setCustomUserClaims: async (uid, claims) => {
      await auth.setCustomUserClaims(uid, { ...claims });
    },
    updateUserSyncMetadata: async (uid, claims) => {
      await db.collection("users").doc(uid).set(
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

export async function syncMitraOsCustomClaims(
  uid: string,
  adapter: ClaimsSyncAdapter = createDefaultClaimsSyncAdapter(),
): Promise<FirebaseCustomClaims> {
  if (!uid || !uid.trim()) {
    throw new ServerSecurityError(400, "INVALID_UID", "A valid uid is required.");
  }

  const profile = await adapter.getUserDoc(uid);
  if (!profile) {
    throw new ServerSecurityError(404, "USER_NOT_FOUND", "Authoritative user profile not found.");
  }

  const rawRole = profile.role;
  const role: CanonicalRole | null = isCanonicalRole(rawRole)
    ? rawRole
    : mapLegacyRole(rawRole);

  if (!role) {
    throw new ServerSecurityError(400, "INVALID_USER_ROLE", `Unrecognized role: ${String(rawRole)}`);
  }

  if (isServiceAccountActor(uid) && (role === "super_admin" || role === "finance")) {
    throw new ServerSecurityError(
      403,
      "SERVICE_ACCOUNT_FORBIDDEN",
      "Service accounts cannot hold super_admin or finance approval claims.",
    );
  }

  const status: AccountStatus =
    profile.status === "pending" || profile.status === "suspended" ? profile.status : "active";

  const rawTenant = profile.tenantId ?? profile.shopId;
  const tenantId =
    typeof rawTenant === "string" && rawTenant.trim().length > 0 ? rawTenant.trim() : null;

  const claims = buildCustomClaims({
    uid,
    role,
    tenantId,
    status,
    tierVersion: TIER_VERSION,
  });

  await adapter.setCustomUserClaims(uid, claims);
  await adapter.updateUserSyncMetadata(uid, claims);

  return claims;
}
