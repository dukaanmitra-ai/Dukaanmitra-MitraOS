import { describe, it, expect, afterEach } from 'vitest';
import {
  CANONICAL_ROLES,
  CONTRACT_SHA256,
  LEGACY_ROLE_ALIASES,
  APPROVER_ROLES,
  resolveRole,
  canApprove,
  isStoreOwnerRole,
  isAdminOnlyRole,
  getAllowedSandboxAgents,
} from '../../../../packages/rbac-contract/index.ts';

describe('Shared canonical RBAC contract (TypeScript bindings)', () => {
  afterEach(() => {
    delete process.env.RBAC_ALLOW_LEGACY_ALIASES;
  });

  it('exposes the five canonical roles and checksum', () => {
    expect(CANONICAL_ROLES).toEqual([
      'super_admin',
      'sales_rep',
      'delivery_lead',
      'finance',
      'client',
    ]);
    expect(CONTRACT_SHA256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('resolves phase-1 legacy aliases when enabled and rejects them when disabled', () => {
    process.env.RBAC_ALLOW_LEGACY_ALIASES = 'true';
    for (const [legacy, canonical] of Object.entries(LEGACY_ROLE_ALIASES)) {
      expect(resolveRole(legacy)).toBe(canonical);
    }

    process.env.RBAC_ALLOW_LEGACY_ALIASES = 'false';
    for (const legacy of Object.keys(LEGACY_ROLE_ALIASES)) {
      expect(resolveRole(legacy)).toBeNull();
    }
    for (const canonical of CANONICAL_ROLES) {
      expect(resolveRole(canonical)).toBe(canonical);
    }
  });

  it('fails closed for unknown and blocked actor roles', () => {
    for (const bad of ['bot', 'ai', 'system', 'guest', 'developer', '', null, undefined, 42]) {
      expect(resolveRole(bad)).toBeNull();
    }
  });

  it('enforces capability matrix for approvers, store owners, admin routes, and sandbox agents', () => {
    expect(canApprove('super_admin')).toBe(true);
    expect(canApprove('finance')).toBe(true);
    expect(canApprove('client')).toBe(true);
    expect(canApprove('sales_rep')).toBe(false);
    expect(canApprove('delivery_lead')).toBe(false);
    expect(APPROVER_ROLES.has('sales_rep')).toBe(false);

    expect(isStoreOwnerRole('client')).toBe(true);
    expect(isStoreOwnerRole('super_admin')).toBe(true);
    expect(isStoreOwnerRole('sales_rep')).toBe(false);

    expect(isAdminOnlyRole('super_admin')).toBe(true);
    expect(isAdminOnlyRole('finance')).toBe(false);
    expect(isAdminOnlyRole('client')).toBe(false);

    expect(getAllowedSandboxAgents('sales_rep')).toEqual(['inventory', 'marketing', 'shopping']);
    expect(getAllowedSandboxAgents('delivery_lead')).not.toContain('credit_recovery');
    expect(getAllowedSandboxAgents('client')).toContain('procurement');
    expect(getAllowedSandboxAgents('finance')).toContain('credit_recovery');
  });
});
