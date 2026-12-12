// ============================================================================
// AUTO-GENERATED FILE — DO NOT EDIT MANUALLY
// Source: schema/rbac-policy.json (v1.0.0, sha256:193612508d3381e0)
// Regenerate via: npm run rbac:generate
// ============================================================================

export const RBAC_SCHEMA_VERSION = "1.0.0" as const;

export const CANONICAL_ROLES = ["super_admin","sales_rep","delivery_lead","finance","client"] as const;
export type CanonicalRole = (typeof CANONICAL_ROLES)[number];

export const LEGACY_ROLE_ALIASES: Readonly<Record<string, CanonicalRole>> = Object.freeze({
  "owner": "client",
  "staff": "client",
  "manager": "delivery_lead",
  "franchise_admin": "sales_rep",
  "operator": "delivery_lead",
  "merchant": "client",
  "superadmin": "super_admin"
});

export type LegacyRole = "owner" | "staff" | "manager" | "franchise_admin" | "operator" | "merchant" | "superadmin";
export type AcceptedRole = CanonicalRole | LegacyRole;

export const DEFAULT_SELF_REGISTRATION_ROLE: CanonicalRole = "client";

export const CANONICAL_ROLE_SET: ReadonlySet<string> = new Set<string>(CANONICAL_ROLES);
export const ALL_ACCEPTED_ROLES: ReadonlySet<string> = new Set<string>(["super_admin","sales_rep","delivery_lead","finance","client","owner","staff","manager","franchise_admin","operator","merchant","superadmin"]);

export const PLATFORM_ADMIN_CANONICAL_ROLES: ReadonlySet<CanonicalRole> = new Set<CanonicalRole>(["super_admin","finance","sales_rep","delivery_lead"]);

export const CROSS_TENANT_READ_CANONICAL_ROLES: ReadonlySet<CanonicalRole> = new Set<CanonicalRole>(["super_admin","finance","sales_rep","delivery_lead"]);

export const SHOP_OWNER_ROLES: ReadonlySet<string> = new Set<string>(["client","merchant","owner","super_admin","superadmin"]);

export const PLATFORM_PERMISSIONS = ["shop:read","shop:update","shop:delete","ledger:read","ledger:propose","ledger:write","ledger:approve","customer:read","customer:write","insights:read","insights:delete","ai:invoke","ai:approve_action","whatsapp:send","billing:manage","billing:invoice_read","billing:invoice_write","mrr:read","mrr:write","sales:metrics","fulfillment:manage","admin:metrics","admin:shops","claims:sync"] as const;
export type PlatformPermission = (typeof PLATFORM_PERMISSIONS)[number];

export const CANONICAL_ROLE_PERMISSIONS: Readonly<
  Record<CanonicalRole, ReadonlySet<PlatformPermission>>
> = Object.freeze({
  "super_admin": new Set<PlatformPermission>(["shop:read","shop:update","shop:delete","ledger:read","ledger:propose","ledger:write","ledger:approve","customer:read","customer:write","insights:read","insights:delete","ai:invoke","ai:approve_action","whatsapp:send","billing:manage","billing:invoice_read","billing:invoice_write","mrr:read","mrr:write","sales:metrics","fulfillment:manage","admin:metrics","admin:shops","claims:sync"]),
  "sales_rep": new Set<PlatformPermission>(["shop:read","customer:read","insights:read","ai:invoke","mrr:read","sales:metrics","admin:metrics","admin:shops"]),
  "delivery_lead": new Set<PlatformPermission>(["shop:read","customer:read","insights:read","ai:invoke","fulfillment:manage","admin:shops"]),
  "finance": new Set<PlatformPermission>(["shop:read","ledger:read","ledger:propose","ledger:approve","customer:read","insights:read","ai:invoke","ai:approve_action","billing:manage","billing:invoice_read","billing:invoice_write","mrr:read","mrr:write","admin:metrics","admin:shops"]),
  "client": new Set<PlatformPermission>(["shop:read","shop:update","ledger:read","ledger:propose","ledger:write","customer:read","customer:write","insights:read","insights:delete","ai:invoke","ai:approve_action","whatsapp:send","billing:manage"]),
});

export const LEGACY_ROLE_PERMISSION_OVERRIDES: Readonly<
  Record<string, ReadonlySet<PlatformPermission>>
> = Object.freeze({
  "staff": new Set<PlatformPermission>(["shop:read","ledger:read","ledger:write","customer:read","customer:write","insights:read","ai:invoke"]),
});

export interface GeneratedMcpToolPolicy {
  readonly access: "read" | "write";
  readonly allowedRoles: ReadonlySet<AcceptedRole>;
  readonly requiresHumanApproval: boolean;
  readonly maxPerMinute: number;
}

export const MCP_TOOL_POLICIES: Readonly<Record<string, GeneratedMcpToolPolicy>> = Object.freeze({
  "get_inventory_summary": Object.freeze({
    access: "read" as const,
    allowedRoles: new Set<AcceptedRole>(["client","delivery_lead","finance","franchise_admin","manager","merchant","operator","owner","sales_rep","staff","super_admin","superadmin"]),
    requiresHumanApproval: false,
    maxPerMinute: 30,
  }),
  "detect_stockout_risk": Object.freeze({
    access: "read" as const,
    allowedRoles: new Set<AcceptedRole>(["client","delivery_lead","finance","franchise_admin","manager","merchant","operator","owner","sales_rep","staff","super_admin","superadmin"]),
    requiresHumanApproval: false,
    maxPerMinute: 20,
  }),
  "create_purchase_order_draft": Object.freeze({
    access: "write" as const,
    allowedRoles: new Set<AcceptedRole>(["client","delivery_lead","manager","merchant","operator","owner","staff","super_admin","superadmin"]),
    requiresHumanApproval: false,
    maxPerMinute: 10,
  }),
  "approve_purchase_order": Object.freeze({
    access: "write" as const,
    allowedRoles: new Set<AcceptedRole>(["finance","manager","owner","super_admin","superadmin"]),
    requiresHumanApproval: true,
    maxPerMinute: 10,
  }),
  "validate_gst_invoice": Object.freeze({
    access: "read" as const,
    allowedRoles: new Set<AcceptedRole>(["client","delivery_lead","finance","franchise_admin","manager","merchant","operator","owner","sales_rep","staff","super_admin","superadmin"]),
    requiresHumanApproval: false,
    maxPerMinute: 30,
  }),
  "reconcile_gstr2b": Object.freeze({
    access: "read" as const,
    allowedRoles: new Set<AcceptedRole>(["client","finance","manager","merchant","owner","super_admin","superadmin"]),
    requiresHumanApproval: false,
    maxPerMinute: 15,
  }),
  "get_compliance_deadlines": Object.freeze({
    access: "read" as const,
    allowedRoles: new Set<AcceptedRole>(["client","delivery_lead","finance","franchise_admin","manager","merchant","operator","owner","sales_rep","staff","super_admin","superadmin"]),
    requiresHumanApproval: false,
    maxPerMinute: 30,
  }),
  "get_magic_insights": Object.freeze({
    access: "read" as const,
    allowedRoles: new Set<AcceptedRole>(["client","delivery_lead","finance","franchise_admin","manager","merchant","operator","owner","sales_rep","staff","super_admin","superadmin"]),
    requiresHumanApproval: false,
    maxPerMinute: 15,
  }),
  "record_voice_transaction": Object.freeze({
    access: "write" as const,
    allowedRoles: new Set<AcceptedRole>(["client","manager","merchant","owner","staff","super_admin","superadmin"]),
    requiresHumanApproval: true,
    maxPerMinute: 20,
  }),
  "get_supplier_mandi_arbitrage": Object.freeze({
    access: "read" as const,
    allowedRoles: new Set<AcceptedRole>(["client","delivery_lead","finance","manager","merchant","operator","owner","super_admin","superadmin"]),
    requiresHumanApproval: false,
    maxPerMinute: 15,
  }),
  "add_ledger_entry_proposal": Object.freeze({
    access: "write" as const,
    allowedRoles: new Set<AcceptedRole>(["client","merchant","owner","staff","super_admin","superadmin"]),
    requiresHumanApproval: true,
    maxPerMinute: 20,
  }),
});

export function isCanonicalRole(raw: unknown): raw is CanonicalRole {
  return typeof raw === "string" && CANONICAL_ROLE_SET.has(raw.trim().toLowerCase());
}

export function isAcceptedRole(raw: unknown): raw is AcceptedRole {
  return typeof raw === "string" && ALL_ACCEPTED_ROLES.has(raw.trim().toLowerCase());
}

export function normalizeRoleToCanonical(raw: unknown): CanonicalRole | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase();
  if (CANONICAL_ROLE_SET.has(cleaned)) {
    return cleaned as CanonicalRole;
  }
  if (Object.prototype.hasOwnProperty.call(LEGACY_ROLE_ALIASES, cleaned)) {
    return LEGACY_ROLE_ALIASES[cleaned];
  }
  return null;
}

export function getPermissionsForRole(role: string): ReadonlySet<PlatformPermission> {
  const cleaned = role.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(LEGACY_ROLE_PERMISSION_OVERRIDES, cleaned)) {
    return LEGACY_ROLE_PERMISSION_OVERRIDES[cleaned];
  }
  const canonical = normalizeRoleToCanonical(cleaned);
  if (!canonical) {
    return new Set<PlatformPermission>();
  }
  return CANONICAL_ROLE_PERMISSIONS[canonical];
}

export function isPlatformAdminRole(role: string): boolean {
  const canonical = normalizeRoleToCanonical(role);
  return canonical !== null && PLATFORM_ADMIN_CANONICAL_ROLES.has(canonical);
}

export function isCrossTenantReadRole(role: string): boolean {
  const canonical = normalizeRoleToCanonical(role);
  return canonical !== null && CROSS_TENANT_READ_CANONICAL_ROLES.has(canonical);
}

export function isShopOwnerRole(role: string): boolean {
  return SHOP_OWNER_ROLES.has(role.trim().toLowerCase());
}

export function getMcpToolAllowedRoles(toolName: string): ReadonlySet<AcceptedRole> {
  return MCP_TOOL_POLICIES[toolName]?.allowedRoles ?? new Set<AcceptedRole>();
}
