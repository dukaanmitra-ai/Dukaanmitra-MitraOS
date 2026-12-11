'use strict';

const matrix = require('./fixtures/rbac-matrix.json');

const RBAC_CONTRACT_VERSION = matrix.version;
const CANONICAL_ROLES = Object.freeze([...matrix.roles]);
const SURFACES = Object.freeze([...matrix.surfaces]);
const NON_HUMAN_ACTORS = new Set(matrix.nonHumanActors);
const VALID_CANONICAL_ROLES = new Set(CANONICAL_ROLES);
const ROLE_MATRIX = matrix.roleMatrix;
const LEGACY_ROLE_MAP = Object.freeze({ ...matrix.legacyRoleMap });

function isCanonicalRole(role) {
  return typeof role === 'string' && VALID_CANONICAL_ROLES.has(role);
}

function isNonHumanActorRole(role) {
  return typeof role === 'string' && NON_HUMAN_ACTORS.has(role.trim().toLowerCase());
}

function mapLegacyRole(role, options = {}) {
  if (typeof role !== 'string') return null;
  const normalized = role.trim().toLowerCase();
  if (!normalized || NON_HUMAN_ACTORS.has(normalized)) return null;
  if (isCanonicalRole(normalized)) return normalized;
  if (normalized === 'franchise_admin' && options.franchiseAdminTarget) {
    return options.franchiseAdminTarget;
  }
  return LEGACY_ROLE_MAP[normalized] || null;
}

function getRolePolicy(role) {
  if (!isCanonicalRole(role)) return null;
  return ROLE_MATRIX[role] || null;
}

function getRolePermissions(role) {
  const policy = getRolePolicy(role);
  return policy ? policy.permissions : [];
}

function hasPermission(role, permission) {
  const policy = getRolePolicy(role);
  if (!policy) return false;
  return policy.permissions.includes(permission);
}

function hasAllPermissions(role, requiredPermissions) {
  const policy = getRolePolicy(role);
  if (!policy) return false;
  return requiredPermissions.every((perm) => policy.permissions.includes(perm));
}

function hasSurfaceAccess(role, surface) {
  const policy = getRolePolicy(role);
  if (!policy) return false;
  return policy.surfaces.includes(surface);
}

function canExecuteCopilotIntent(role, intent) {
  const policy = getRolePolicy(role);
  if (!policy) return false;
  return policy.copilotIntents.includes(intent);
}

function canRunSandboxAgent(role, agentId) {
  const policy = getRolePolicy(role);
  if (!policy) return false;
  return policy.sandboxAgents.includes(agentId);
}

function canApproveProposals(role) {
  if (isNonHumanActorRole(role)) return false;
  const policy = getRolePolicy(role);
  return Boolean(policy && policy.canApproveProposals);
}

function buildDenialAuditRecord(params) {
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

module.exports = {
  RBAC_CONTRACT_VERSION,
  CANONICAL_ROLES,
  SURFACES,
  NON_HUMAN_ACTORS,
  VALID_CANONICAL_ROLES,
  ROLE_MATRIX,
  LEGACY_ROLE_MAP,
  isCanonicalRole,
  isNonHumanActorRole,
  mapLegacyRole,
  getRolePolicy,
  getRolePermissions,
  hasPermission,
  hasAllPermissions,
  hasSurfaceAccess,
  canExecuteCopilotIntent,
  canRunSandboxAgent,
  canApproveProposals,
  buildDenialAuditRecord,
};
