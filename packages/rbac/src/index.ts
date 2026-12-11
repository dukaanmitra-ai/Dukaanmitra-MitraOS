import matrix from '../fixtures/rbac-matrix.json';

export const RBAC_CONTRACT_VERSION = matrix.version;

export const CANONICAL_ROLES = [
  'super_admin',
  'sales_rep',
  'delivery_lead',
  'finance',
  'client',
] as const;

export type CanonicalRole = (typeof CANONICAL_ROLES)[number];

export const SURFACES = [
  'studio_os',
  'desktop',
  'consumer_app',
  'copilot',
] as const;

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

export const NON_HUMAN_ACTORS: ReadonlySet<string> = new Set(matrix.nonHumanActors);

export const VALID_CANONICAL_ROLES: ReadonlySet<CanonicalRole> = new Set(CANONICAL_ROLES);

export const ROLE_MATRIX: Record<CanonicalRole, RolePolicy> =
  matrix.roleMatrix as unknown as Record<CanonicalRole, RolePolicy>;

export const LEGACY_ROLE_MAP: Readonly<Record<string, CanonicalRole>> =
  matrix.legacyRoleMap as Record<string, CanonicalRole>;

export function isCanonicalRole(role: unknown): role is CanonicalRole {
  return typeof role === 'string' && VALID_CANONICAL_ROLES.has(role as CanonicalRole);
}

export function isNonHumanActorRole(role: unknown): boolean {
  return typeof role === 'string' && NON_HUMAN_ACTORS.has(role.trim().toLowerCase());
}

export function mapLegacyRole(
  role: unknown,
  options: LegacyRoleMappingOptions = {},
): CanonicalRole | null {
  if (typeof role !== 'string') return null;
  const normalized = role.trim().toLowerCase();
  if (!normalized || NON_HUMAN_ACTORS.has(normalized)) return null;
  if (isCanonicalRole(normalized)) return normalized;
  if (normalized === 'franchise_admin' && options.franchiseAdminTarget) {
    return options.franchiseAdminTarget;
  }
  return LEGACY_ROLE_MAP[normalized] ?? null;
}

export function getRolePolicy(role: unknown): RolePolicy | null {
  if (!isCanonicalRole(role)) return null;
  return ROLE_MATRIX[role];
}

export function getRolePermissions(role: unknown): readonly RbacPermission[] {
  return getRolePolicy(role)?.permissions ?? [];
}

export function hasPermission(role: unknown, permission: RbacPermission): boolean {
  const policy = getRolePolicy(role);
  if (!policy) return false;
  return policy.permissions.includes(permission);
}

export function hasAllPermissions(
  role: unknown,
  requiredPermissions: readonly RbacPermission[],
): boolean {
  const policy = getRolePolicy(role);
  if (!policy) return false;
  return requiredPermissions.every((perm) => policy.permissions.includes(perm));
}

export function hasSurfaceAccess(role: unknown, surface: SurfaceScope): boolean {
  const policy = getRolePolicy(role);
  if (!policy) return false;
  return policy.surfaces.includes(surface);
}

export function canExecuteCopilotIntent(role: unknown, intent: CopilotIntent): boolean {
  const policy = getRolePolicy(role);
  if (!policy) return false;
  return policy.copilotIntents.includes(intent);
}

export function canRunSandboxAgent(role: unknown, agentId: SandboxAgentId | string): boolean {
  const policy = getRolePolicy(role);
  if (!policy) return false;
  return policy.sandboxAgents.includes(agentId as SandboxAgentId);
}

export function canApproveProposals(role: unknown): boolean {
  if (isNonHumanActorRole(role)) return false;
  const policy = getRolePolicy(role);
  return Boolean(policy?.canApproveProposals);
}

export function buildDenialAuditRecord(params: {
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
}): RbacDenialAuditRecord {
  return Object.freeze({
    event: 'rbac.denied',
    contractVersion: RBAC_CONTRACT_VERSION,
    timestamp: new Date().toISOString(),
    service: params.service,
    surface: params.surface,
    actorId: params.actorId ?? null,
    role: params.role ?? null,
    action: params.action,
    resource: params.resource,
    tenantId: params.tenantId ?? null,
    reason: params.reason,
    requiredPermissions: params.requiredPermissions,
    statusCode: params.statusCode ?? 403,
  });
}
