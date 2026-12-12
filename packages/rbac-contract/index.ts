import contractJson from './contract.json';

export const CONTRACT_VERSION = '1.0.0' as const;
export const CONTRACT_SHA256 =
  'dbbc301313e4cb59ff041515bf009c6f7b0659d9e749a5aa5a07a4da00a903b5' as const;

export const CANONICAL_ROLES = [
  'super_admin',
  'sales_rep',
  'delivery_lead',
  'finance',
  'client',
] as const;

export type CanonicalRole = (typeof CANONICAL_ROLES)[number];

export type SandboxAgent =
  | 'inventory'
  | 'procurement'
  | 'pricing'
  | 'marketing'
  | 'shopping'
  | 'credit_recovery';

export const LEGACY_ROLE_ALIASES: Readonly<Record<string, CanonicalRole>> =
  Object.freeze({
    owner: 'client',
    merchant: 'client',
    superadmin: 'super_admin',
    manager: 'delivery_lead',
    franchise_admin: 'delivery_lead',
    operations: 'delivery_lead',
    staff: 'sales_rep',
    support: 'sales_rep',
    viewer: 'sales_rep',
  });

export const SANDBOX_AGENT_ALLOWLIST: Readonly<
  Record<CanonicalRole, readonly SandboxAgent[]>
> = Object.freeze({
  super_admin: [
    'inventory',
    'procurement',
    'pricing',
    'marketing',
    'shopping',
    'credit_recovery',
  ],
  finance: [
    'inventory',
    'procurement',
    'pricing',
    'marketing',
    'shopping',
    'credit_recovery',
  ],
  client: [
    'inventory',
    'procurement',
    'pricing',
    'marketing',
    'shopping',
    'credit_recovery',
  ],
  delivery_lead: [
    'inventory',
    'procurement',
    'pricing',
    'marketing',
    'shopping',
  ],
  sales_rep: ['inventory', 'marketing', 'shopping'],
});

export const APPROVER_ROLES: ReadonlySet<CanonicalRole> = new Set<CanonicalRole>([
  'super_admin',
  'finance',
  'client',
]);

export const OPERATIONAL_WRITE_ROLES: ReadonlySet<CanonicalRole> =
  new Set<CanonicalRole>([
    'super_admin',
    'finance',
    'delivery_lead',
    'sales_rep',
    'client',
  ]);

export const MANAGEMENT_ROLES: ReadonlySet<CanonicalRole> =
  new Set<CanonicalRole>(['super_admin', 'finance', 'delivery_lead', 'client']);

export const STORE_OWNER_ROLES: ReadonlySet<CanonicalRole> =
  new Set<CanonicalRole>(['super_admin', 'client']);

export const ADMIN_ONLY_ROLES: ReadonlySet<CanonicalRole> =
  new Set<CanonicalRole>(['super_admin']);

export const CROSS_TENANT_READ_ROLES: ReadonlySet<CanonicalRole> =
  new Set<CanonicalRole>(['super_admin', 'delivery_lead']);

export const BLOCKED_ACTOR_ROLES: ReadonlySet<string> = new Set<string>([
  'bot',
  'ai',
  'system',
]);

export const RBAC_CONTRACT = contractJson;

const CANONICAL_ROLE_SET = new Set<string>(CANONICAL_ROLES);

export function isCanonicalRole(value: unknown): value is CanonicalRole {
  return typeof value === 'string' && CANONICAL_ROLE_SET.has(value);
}

/**
 * Phase-two feature flag: set RBAC_ALLOW_LEGACY_ALIASES=false (or VITE_RBAC_ALLOW_LEGACY_ALIASES=false)
 * once all SQLite and Firestore records use canonical five-tier roles.
 */
export function isLegacyAliasesEnabled(override?: boolean): boolean {
  if (typeof override === 'boolean') return override;
  if (typeof process !== 'undefined' && process.env) {
    const raw = process.env.RBAC_ALLOW_LEGACY_ALIASES;
    if (typeof raw === 'string') {
      return raw.trim().toLowerCase() !== 'false' && raw.trim() !== '0';
    }
  }
  return true;
}

/**
 * Resolves a raw role string into a canonical five-tier role.
 * Fails closed (returns null) for unknown roles, blocked system/bot roles,
 * or legacy aliases when phase-two alias cutoff is active.
 */
export function resolveRole(
  rawRole: unknown,
  options?: { allowLegacyAliases?: boolean },
): CanonicalRole | null {
  if (typeof rawRole !== 'string') return null;
  const normalized = rawRole.trim().toLowerCase();
  if (!normalized || BLOCKED_ACTOR_ROLES.has(normalized)) return null;
  if (CANONICAL_ROLE_SET.has(normalized)) {
    return normalized as CanonicalRole;
  }
  if (isLegacyAliasesEnabled(options?.allowLegacyAliases)) {
    const mapped = LEGACY_ROLE_ALIASES[normalized];
    if (mapped) return mapped;
  }
  return null;
}

export function canApprove(role: CanonicalRole): boolean {
  return APPROVER_ROLES.has(role);
}

export function isStoreOwnerRole(role: CanonicalRole): boolean {
  return STORE_OWNER_ROLES.has(role);
}

export function isAdminOnlyRole(role: CanonicalRole): boolean {
  return ADMIN_ONLY_ROLES.has(role);
}

export function isCrossTenantReadRole(role: CanonicalRole): boolean {
  return CROSS_TENANT_READ_ROLES.has(role);
}

export function getAllowedSandboxAgents(
  role: CanonicalRole,
): readonly SandboxAgent[] {
  return SANDBOX_AGENT_ALLOWLIST[role] ?? [];
}
