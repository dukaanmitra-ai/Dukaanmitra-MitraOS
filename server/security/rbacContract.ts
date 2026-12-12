import fs from "fs";
import path from "path";

export type CanonicalRole =
  | "super_admin"
  | "sales_rep"
  | "delivery_lead"
  | "finance"
  | "client";

export type LegacyRole =
  | "admin"
  | "superadmin"
  | "developer"
  | "franchise_admin"
  | "owner"
  | "manager"
  | "operations"
  | "operator"
  | "staff"
  | "support"
  | "customer"
  | "merchant";

export type AcceptedRole = CanonicalRole | LegacyRole;

export interface RbacContract {
  version: string;
  schema: string;
  defaultPolicy: "deny";
  canonicalRoles: CanonicalRole[];
  legacyRoleMigrationMap: Record<string, CanonicalRole>;
  services: {
    mitraOsExpress: Record<CanonicalRole, string[]>;
    mitraOsSandbox: {
      agents: Record<CanonicalRole, string[]>;
      approverRoles: CanonicalRole[];
    };
    dukaanmitraMcp: {
      tools: Record<CanonicalRole, string[]>;
      approverRoles: CanonicalRole[];
    };
    aiQr: Record<CanonicalRole, string[]>;
    whatsappGateway: Record<CanonicalRole, string[]>;
  };
}

const CONTRACT_PATH = path.resolve(
  __dirname,
  "../../contracts/rbac-contract.v1.json",
);

export const RBAC_CONTRACT: Readonly<RbacContract> = Object.freeze(
  JSON.parse(fs.readFileSync(CONTRACT_PATH, "utf-8")) as RbacContract,
);

export const CANONICAL_ROLES: ReadonlySet<CanonicalRole> = new Set<CanonicalRole>(
  RBAC_CONTRACT.canonicalRoles,
);

export const LEGACY_ROLE_MIGRATION_MAP: Readonly<Record<string, CanonicalRole>> =
  Object.freeze({ ...RBAC_CONTRACT.legacyRoleMigrationMap });

/**
 * Resolves any canonical or legacy role string to one of the five canonical tiers.
 * Returns null for unknown, empty, or non-string roles (deny-by-default).
 */
export function resolveCanonicalRole(rawRole: unknown): CanonicalRole | null {
  if (typeof rawRole !== "string") {
    return null;
  }
  const normalized = rawRole.trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (CANONICAL_ROLES.has(normalized as CanonicalRole)) {
    return normalized as CanonicalRole;
  }
  const mapped = LEGACY_ROLE_MIGRATION_MAP[normalized];
  if (mapped && CANONICAL_ROLES.has(mapped)) {
    return mapped;
  }
  return null;
}

/**
 * Returns true if the raw role is either a canonical five-tier role or an
 * explicitly mapped legacy role in the versioned RBAC contract.
 */
export function isAcceptedRole(rawRole: unknown): rawRole is AcceptedRole {
  return resolveCanonicalRole(rawRole) !== null;
}

export function getExpressPermissionsForRole(rawRole: unknown): ReadonlySet<string> {
  const canonical = resolveCanonicalRole(rawRole);
  if (!canonical) {
    return new Set<string>();
  }
  return new Set<string>(RBAC_CONTRACT.services.mitraOsExpress[canonical] ?? []);
}
