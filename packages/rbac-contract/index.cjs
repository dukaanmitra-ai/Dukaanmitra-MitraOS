'use strict';

const contractJson = require('./contract.json');

const CONTRACT_VERSION = '1.0.0';
const CONTRACT_SHA256 =
  'dbbc301313e4cb59ff041515bf009c6f7b0659d9e749a5aa5a07a4da00a903b5';

const CANONICAL_ROLES = Object.freeze([
  'super_admin',
  'sales_rep',
  'delivery_lead',
  'finance',
  'client',
]);

const LEGACY_ROLE_ALIASES = Object.freeze({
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

const SANDBOX_AGENT_ALLOWLIST = Object.freeze({
  super_admin: Object.freeze([
    'inventory',
    'procurement',
    'pricing',
    'marketing',
    'shopping',
    'credit_recovery',
  ]),
  finance: Object.freeze([
    'inventory',
    'procurement',
    'pricing',
    'marketing',
    'shopping',
    'credit_recovery',
  ]),
  client: Object.freeze([
    'inventory',
    'procurement',
    'pricing',
    'marketing',
    'shopping',
    'credit_recovery',
  ]),
  delivery_lead: Object.freeze([
    'inventory',
    'procurement',
    'pricing',
    'marketing',
    'shopping',
  ]),
  sales_rep: Object.freeze(['inventory', 'marketing', 'shopping']),
});

const APPROVER_ROLES = new Set(['super_admin', 'finance', 'client']);
const OPERATIONAL_WRITE_ROLES = new Set([
  'super_admin',
  'finance',
  'delivery_lead',
  'sales_rep',
  'client',
]);
const MANAGEMENT_ROLES = new Set([
  'super_admin',
  'finance',
  'delivery_lead',
  'client',
]);
const STORE_OWNER_ROLES = new Set(['super_admin', 'client']);
const ADMIN_ONLY_ROLES = new Set(['super_admin']);
const CROSS_TENANT_READ_ROLES = new Set(['super_admin', 'delivery_lead']);
const BLOCKED_ACTOR_ROLES = new Set(['bot', 'ai', 'system']);

const CANONICAL_ROLE_SET = new Set(CANONICAL_ROLES);

function isCanonicalRole(value) {
  return typeof value === 'string' && CANONICAL_ROLE_SET.has(value);
}

function isLegacyAliasesEnabled(override) {
  if (typeof override === 'boolean') return override;
  if (typeof process !== 'undefined' && process.env) {
    const raw = process.env.RBAC_ALLOW_LEGACY_ALIASES;
    if (typeof raw === 'string') {
      return raw.trim().toLowerCase() !== 'false' && raw.trim() !== '0';
    }
  }
  return true;
}

function resolveRole(rawRole, options) {
  if (typeof rawRole !== 'string') return null;
  const normalized = rawRole.trim().toLowerCase();
  if (!normalized || BLOCKED_ACTOR_ROLES.has(normalized)) return null;
  if (CANONICAL_ROLE_SET.has(normalized)) {
    return normalized;
  }
  if (isLegacyAliasesEnabled(options && options.allowLegacyAliases)) {
    const mapped = LEGACY_ROLE_ALIASES[normalized];
    if (mapped) return mapped;
  }
  return null;
}

function canApprove(role) {
  return APPROVER_ROLES.has(role);
}

function isStoreOwnerRole(role) {
  return STORE_OWNER_ROLES.has(role);
}

function isAdminOnlyRole(role) {
  return ADMIN_ONLY_ROLES.has(role);
}

function isCrossTenantReadRole(role) {
  return CROSS_TENANT_READ_ROLES.has(role);
}

function getAllowedSandboxAgents(role) {
  return SANDBOX_AGENT_ALLOWLIST[role] || [];
}

module.exports = {
  CONTRACT_VERSION,
  CONTRACT_SHA256,
  CANONICAL_ROLES,
  LEGACY_ROLE_ALIASES,
  SANDBOX_AGENT_ALLOWLIST,
  APPROVER_ROLES,
  OPERATIONAL_WRITE_ROLES,
  MANAGEMENT_ROLES,
  STORE_OWNER_ROLES,
  ADMIN_ONLY_ROLES,
  CROSS_TENANT_READ_ROLES,
  BLOCKED_ACTOR_ROLES,
  RBAC_CONTRACT: contractJson,
  isCanonicalRole,
  isLegacyAliasesEnabled,
  resolveRole,
  canApprove,
  isStoreOwnerRole,
  isAdminOnlyRole,
  isCrossTenantReadRole,
  getAllowedSandboxAgents,
};
