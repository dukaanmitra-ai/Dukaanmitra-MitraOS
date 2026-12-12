export declare const CONTRACT_VERSION = '1.0.0';
export declare const CONTRACT_SHA256 = 'dbbc301313e4cb59ff041515bf009c6f7b0659d9e749a5aa5a07a4da00a903b5';

export declare const CANONICAL_ROLES: readonly [
  'super_admin',
  'sales_rep',
  'delivery_lead',
  'finance',
  'client',
];

export type CanonicalRole = (typeof CANONICAL_ROLES)[number];

export type SandboxAgent =
  | 'inventory'
  | 'procurement'
  | 'pricing'
  | 'marketing'
  | 'shopping'
  | 'credit_recovery';

export declare const LEGACY_ROLE_ALIASES: Readonly<Record<string, CanonicalRole>>;
export declare const SANDBOX_AGENT_ALLOWLIST: Readonly<
  Record<CanonicalRole, readonly SandboxAgent[]>
>;
export declare const APPROVER_ROLES: ReadonlySet<CanonicalRole>;
export declare const OPERATIONAL_WRITE_ROLES: ReadonlySet<CanonicalRole>;
export declare const MANAGEMENT_ROLES: ReadonlySet<CanonicalRole>;
export declare const STORE_OWNER_ROLES: ReadonlySet<CanonicalRole>;
export declare const ADMIN_ONLY_ROLES: ReadonlySet<CanonicalRole>;
export declare const CROSS_TENANT_READ_ROLES: ReadonlySet<CanonicalRole>;
export declare const BLOCKED_ACTOR_ROLES: ReadonlySet<string>;
export declare const RBAC_CONTRACT: Record<string, unknown>;

export declare function isCanonicalRole(value: unknown): value is CanonicalRole;
export declare function isLegacyAliasesEnabled(override?: boolean): boolean;
export declare function resolveRole(
  rawRole: unknown,
  options?: { allowLegacyAliases?: boolean },
): CanonicalRole | null;
export declare function canApprove(role: CanonicalRole): boolean;
export declare function isStoreOwnerRole(role: CanonicalRole): boolean;
export declare function isAdminOnlyRole(role: CanonicalRole): boolean;
export declare function isCrossTenantReadRole(role: CanonicalRole): boolean;
export declare function getAllowedSandboxAgents(
  role: CanonicalRole,
): readonly SandboxAgent[];
