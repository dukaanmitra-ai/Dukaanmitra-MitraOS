export declare const RBAC_CONTRACT_VERSION: string;

export declare const CANONICAL_ROLES: readonly [
  'super_admin',
  'sales_rep',
  'delivery_lead',
  'finance',
  'client',
];

export type CanonicalRole = (typeof CANONICAL_ROLES)[number];

export declare const SURFACES: readonly [
  'studio_os',
  'desktop',
  'consumer_app',
  'copilot',
];

export type SurfaceScope = (typeof SURFACES)[number];

export type RbacPermission =
  | 'read:growth'
  | 'write:growth'
  | 'read:leads'
  | 'write:leads'
  | 'read:onboarding'
  | 'write:onboarding'
  | 'read:sales'
  | 'write:sales'
  | 'delete:sales'
  | 'read:inventory'
  | 'write:inventory'
  | 'delete:inventory'
  | 'read:delivery'
  | 'write:delivery'
  | 'read:procurement'
  | 'write:procurement'
  | 'read:customers'
  | 'write:customers'
  | 'read:khata'
  | 'write:khata'
  | 'read:finance'
  | 'write:finance'
  | 'read:proposals'
  | 'approve:proposals'
  | 'reject:proposals'
  | 'read:audit'
  | 'manage:staff'
  | 'manage:settings'
  | 'manage:roles'
  | 'approve:discounts'
  | 'approve:returns'
  | 'export:data';

export type CopilotIntent =
  | 'sales_summary'
  | 'khata_balance'
  | 'khata_debit_proposal'
  | 'inventory_read'
  | 'inventory_write'
  | 'growth_metrics'
  | 'finance_summary'
  | 'proposal_list'
  | 'proposal_approve';

export type SandboxAgentId =
  | 'inventory'
  | 'procurement'
  | 'pricing'
  | 'marketing'
  | 'shopping'
  | 'credit_recovery';

export interface RolePolicy {
  readonly tenantScoped: boolean;
  readonly canApproveProposals: boolean;
  readonly surfaces: readonly SurfaceScope[];
  readonly permissions: readonly RbacPermission[];
  readonly copilotIntents: readonly CopilotIntent[];
  readonly sandboxAgents: readonly SandboxAgentId[];
}

export interface LegacyRoleMappingOptions {
  franchiseAdminTarget?: 'delivery_lead' | 'super_admin';
}

export interface RbacDenialAuditRecord {
  readonly event: 'rbac.denied';
  readonly contractVersion: string;
  readonly timestamp: string;
  readonly service: string;
  readonly surface: SurfaceScope | string;
  readonly actorId: string | null;
  readonly role: string | null;
  readonly action: string;
  readonly resource: string;
  readonly tenantId: string | null;
  readonly reason: string;
  readonly requiredPermissions?: readonly string[];
  readonly statusCode: 401 | 403;
}

export declare const NON_HUMAN_ACTORS: ReadonlySet<string>;
export declare const VALID_CANONICAL_ROLES: ReadonlySet<CanonicalRole>;
export declare const ROLE_MATRIX: Record<CanonicalRole, RolePolicy>;
export declare const LEGACY_ROLE_MAP: Readonly<Record<string, CanonicalRole>>;

export declare function isCanonicalRole(role: unknown): role is CanonicalRole;
export declare function isNonHumanActorRole(role: unknown): boolean;
export declare function mapLegacyRole(
  role: unknown,
  options?: LegacyRoleMappingOptions,
): CanonicalRole | null;
export declare function getRolePolicy(role: unknown): RolePolicy | null;
export declare function getRolePermissions(role: unknown): readonly RbacPermission[];
export declare function hasPermission(role: unknown, permission: RbacPermission): boolean;
export declare function hasAllPermissions(
  role: unknown,
  requiredPermissions: readonly RbacPermission[],
): boolean;
export declare function hasSurfaceAccess(role: unknown, surface: SurfaceScope): boolean;
export declare function canExecuteCopilotIntent(role: unknown, intent: CopilotIntent): boolean;
export declare function canRunSandboxAgent(role: unknown, agentId: SandboxAgentId | string): boolean;
export declare function canApproveProposals(role: unknown): boolean;
export declare function buildDenialAuditRecord(params: {
  service: string;
  surface: SurfaceScope | string;
  actorId?: string | null;
  role?: string | null;
  action: string;
  resource: string;
  tenantId?: string | null;
  reason: string;
  requiredPermissions?: readonly string[];
  statusCode?: 401 | 403;
}): RbacDenialAuditRecord;
