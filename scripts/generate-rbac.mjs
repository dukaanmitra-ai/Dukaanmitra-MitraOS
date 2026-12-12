#!/usr/bin/env node
/**
 * Deterministic Canonical RBAC Code Generator & Drift Verifier
 *
 * Reads `schema/rbac-policy.json` and generates:
 *   1. services/adapters/rbac.generated.ts
 *   2. apps/core-engine/src/api/middleware/rbac.generated.ts
 *   3. apps/ai-services/rbac_generated.py
 *   4. RBAC helper section in firestore.rules and apps/dukaan-in-next/firestore.rules
 *
 * Usage:
 *   node scripts/generate-rbac.mjs          # Generate/update all artifacts
 *   node scripts/generate-rbac.mjs --check  # Fail non-zero on any drift or handwritten role lists
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const SCHEMA_PATH = path.join(REPO_ROOT, "schema", "rbac-policy.json");
const TS_ADAPTERS_OUT = path.join(REPO_ROOT, "services", "adapters", "rbac.generated.ts");
const TS_CORE_ENGINE_OUT = path.join(
  REPO_ROOT,
  "apps",
  "core-engine",
  "src",
  "api",
  "middleware",
  "rbac.generated.ts",
);
const PY_AI_SERVICES_OUT = path.join(REPO_ROOT, "apps", "ai-services", "rbac_generated.py");
const FIRESTORE_RULES_FILES = [
  path.join(REPO_ROOT, "firestore.rules"),
  path.join(REPO_ROOT, "apps", "dukaan-in-next", "firestore.rules"),
];

const FIRESTORE_BEGIN_MARKER =
  "    // BEGIN GENERATED RBAC HELPERS (DO NOT EDIT — synced from schema/rbac-policy.json)";
const FIRESTORE_END_MARKER = "    // END GENERATED RBAC HELPERS";

function loadSchema() {
  const raw = fs.readFileSync(SCHEMA_PATH, "utf8");
  const schema = JSON.parse(raw);
  const sha256 = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
  validateSchema(schema);
  return { schema, sha256 };
}

function validateSchema(schema) {
  if (!Array.isArray(schema.canonicalRoles) || schema.canonicalRoles.length !== 5) {
    throw new Error("rbac-policy.json must define exactly 5 canonicalRoles.");
  }
  const canonicalSet = new Set(schema.canonicalRoles);
  if (!canonicalSet.has(schema.defaultSelfRegistrationRole)) {
    throw new Error("defaultSelfRegistrationRole must be a canonical role.");
  }
  for (const [alias, target] of Object.entries(schema.legacyRoleAliases || {})) {
    if (!canonicalSet.has(target)) {
      throw new Error(`Legacy role alias '${alias}' maps to unknown canonical role '${target}'.`);
    }
  }
  for (const [alias, target] of Object.entries(schema.sandboxLegacyRoleAliases || {})) {
    if (!canonicalSet.has(target)) {
      throw new Error(
        `Sandbox legacy role alias '${alias}' maps to unknown canonical role '${target}'.`,
      );
    }
  }
  for (const role of schema.canonicalRoles) {
    if (!Array.isArray(schema.rolePermissions?.[role])) {
      throw new Error(`Missing rolePermissions for canonical role '${role}'.`);
    }
    if (!Array.isArray(schema.sandbox?.roleAgentAllowlist?.[role])) {
      throw new Error(`Missing sandbox.roleAgentAllowlist for canonical role '${role}'.`);
    }
  }
}

function expandAllowedRoles(schema, canonicalList, excludedLegacy = [], extraLegacy = []) {
  const canonicalSet = new Set(canonicalList);
  const excludedSet = new Set(excludedLegacy);
  const result = new Set(canonicalList);

  for (const [alias, target] of Object.entries(schema.legacyRoleAliases)) {
    if (canonicalSet.has(target) && !excludedSet.has(alias)) {
      result.add(alias);
    }
  }
  for (const extra of extraLegacy) {
    result.add(extra);
  }
  return Array.from(result).sort();
}

function generateTypeScriptModule(schema, sha256) {
  const canonicalRoles = schema.canonicalRoles;
  const legacyAliases = schema.legacyRoleAliases;
  const legacyRoles = Object.keys(legacyAliases);
  const allAccepted = [...canonicalRoles, ...legacyRoles];
  const permissions = schema.platformPermissions;

  const mcpEntries = Object.entries(schema.mcpTools).map(([toolName, cfg]) => {
    const allowed = expandAllowedRoles(
      schema,
      cfg.allowedCanonicalRoles,
      cfg.excludedLegacyRoles,
      cfg.extraLegacyRoles,
    );
    return `  ${JSON.stringify(toolName)}: Object.freeze({
    access: ${JSON.stringify(cfg.access)} as const,
    allowedRoles: new Set<AcceptedRole>(${JSON.stringify(allowed)}),
    requiresHumanApproval: ${Boolean(cfg.requiresHumanApproval)},
    maxPerMinute: ${Number(cfg.maxPerMinute)},
  })`;
  });

  const rolePermEntries = canonicalRoles.map(
    (r) =>
      `  ${JSON.stringify(r)}: new Set<PlatformPermission>(${JSON.stringify(
        schema.rolePermissions[r],
      )})`,
  );

  const legacyOverrideEntries = Object.entries(schema.legacyRolePermissionOverrides || {}).map(
    ([r, perms]) =>
      `  ${JSON.stringify(r)}: new Set<PlatformPermission>(${JSON.stringify(perms)})`,
  );

  const shopOwnerRoles = expandAllowedRoles(
    schema,
    schema.shopOwnerCanonicalRoles,
    schema.shopOwnerExcludedLegacyRoles,
  );

  return `// ============================================================================
// AUTO-GENERATED FILE — DO NOT EDIT MANUALLY
// Source: schema/rbac-policy.json (v${schema.version}, sha256:${sha256})
// Regenerate via: npm run rbac:generate
// ============================================================================

export const RBAC_SCHEMA_VERSION = ${JSON.stringify(schema.version)} as const;

export const CANONICAL_ROLES = ${JSON.stringify(canonicalRoles)} as const;
export type CanonicalRole = (typeof CANONICAL_ROLES)[number];

export const LEGACY_ROLE_ALIASES: Readonly<Record<string, CanonicalRole>> = Object.freeze(${JSON.stringify(
    legacyAliases,
    null,
    2,
  )});

export type LegacyRole = ${legacyRoles.map((r) => JSON.stringify(r)).join(" | ")};
export type AcceptedRole = CanonicalRole | LegacyRole;

export const DEFAULT_SELF_REGISTRATION_ROLE: CanonicalRole = ${JSON.stringify(
    schema.defaultSelfRegistrationRole,
  )};

export const CANONICAL_ROLE_SET: ReadonlySet<string> = new Set<string>(CANONICAL_ROLES);
export const ALL_ACCEPTED_ROLES: ReadonlySet<string> = new Set<string>(${JSON.stringify(
    allAccepted,
  )});

export const PLATFORM_ADMIN_CANONICAL_ROLES: ReadonlySet<CanonicalRole> = new Set<CanonicalRole>(${JSON.stringify(
    schema.platformAdminRoles,
  )});

export const CROSS_TENANT_READ_CANONICAL_ROLES: ReadonlySet<CanonicalRole> = new Set<CanonicalRole>(${JSON.stringify(
    schema.crossTenantReadRoles,
  )});

export const SHOP_OWNER_ROLES: ReadonlySet<string> = new Set<string>(${JSON.stringify(
    shopOwnerRoles,
  )});

export const PLATFORM_PERMISSIONS = ${JSON.stringify(permissions)} as const;
export type PlatformPermission = (typeof PLATFORM_PERMISSIONS)[number];

export const CANONICAL_ROLE_PERMISSIONS: Readonly<
  Record<CanonicalRole, ReadonlySet<PlatformPermission>>
> = Object.freeze({
${rolePermEntries.join(",\n")},
});

export const LEGACY_ROLE_PERMISSION_OVERRIDES: Readonly<
  Record<string, ReadonlySet<PlatformPermission>>
> = Object.freeze({
${legacyOverrideEntries.join(",\n")},
});

export interface GeneratedMcpToolPolicy {
  readonly access: "read" | "write";
  readonly allowedRoles: ReadonlySet<AcceptedRole>;
  readonly requiresHumanApproval: boolean;
  readonly maxPerMinute: number;
}

export const MCP_TOOL_POLICIES: Readonly<Record<string, GeneratedMcpToolPolicy>> = Object.freeze({
${mcpEntries.join(",\n")},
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
`;
}

function pyStr(val) {
  return JSON.stringify(val);
}

function pyFrozenSet(items) {
  if (!items.length) return "frozenset()";
  return `frozenset({${items.map((x) => pyStr(x)).join(", ")}})`;
}

function generatePythonModule(schema, sha256) {
  const canonicalRoles = schema.canonicalRoles;
  const legacyAliases = schema.legacyRoleAliases;
  const sandboxAliases = schema.sandboxLegacyRoleAliases || {};
  const validRoles = [...canonicalRoles, ...Object.keys(legacyAliases)];

  const enumMembers = canonicalRoles
    .map((r) => `    ${r.toUpperCase()} = ${pyStr(r)}`)
    .join("\n");

  const legacyAliasLines = Object.entries(legacyAliases)
    .map(([k, v]) => `    ${pyStr(k)}: ${pyStr(v)},`)
    .join("\n");

  const sandboxAliasLines = Object.entries(sandboxAliases)
    .map(([k, v]) => `    ${pyStr(k)}: ${pyStr(v)},`)
    .join("\n");

  const toolPolicyLines = Object.entries(schema.mcpTools)
    .map(([name, cfg]) => {
      const allowed = expandAllowedRoles(
        schema,
        cfg.allowedCanonicalRoles,
        cfg.excludedLegacyRoles,
        cfg.extraLegacyRoles,
      );
      return `    ${pyStr(name)}: {
        "access": ${pyStr(cfg.access)},
        "allowed_roles": ${pyFrozenSet(allowed)},
        "requires_human_approval": ${cfg.requiresHumanApproval ? "True" : "False"},
        "max_per_minute": ${Number(cfg.maxPerMinute)},
    },`;
    })
    .join("\n");

  const sandboxAllowlistMap = {};
  for (const role of canonicalRoles) {
    sandboxAllowlistMap[role] = schema.sandbox.roleAgentAllowlist[role];
  }
  for (const [alias, target] of Object.entries(legacyAliases)) {
    const override = schema.sandbox.legacyRoleAgentOverrides?.[alias];
    sandboxAllowlistMap[alias] = override ?? schema.sandbox.roleAgentAllowlist[target];
  }
  for (const [alias, target] of Object.entries(sandboxAliases)) {
    const override = schema.sandbox.legacyRoleAgentOverrides?.[alias];
    sandboxAllowlistMap[alias] = override ?? schema.sandbox.roleAgentAllowlist[target];
  }

  const sandboxAllowlistLines = Object.entries(sandboxAllowlistMap)
    .map(([role, agents]) => `    ${pyStr(role)}: ${pyFrozenSet(agents)},`)
    .join("\n");

  const approverRoles = expandAllowedRoles(
    schema,
    schema.sandbox.approverCanonicalRoles,
    schema.sandbox.approverExcludedLegacyRoles,
  );

  return `"""
AUTO-GENERATED FILE — DO NOT EDIT MANUALLY
Source: schema/rbac-policy.json (v${schema.version}, sha256:${sha256})
Regenerate via: npm run rbac:generate
"""

from enum import Enum
from typing import Any, Dict, FrozenSet, Optional

RBAC_SCHEMA_VERSION: str = ${pyStr(schema.version)}
DEFAULT_SELF_REGISTRATION_ROLE: str = ${pyStr(schema.defaultSelfRegistrationRole)}


class CanonicalRole(str, Enum):
${enumMembers}


CANONICAL_ROLES: FrozenSet[str] = ${pyFrozenSet(canonicalRoles)}

LEGACY_ROLE_ALIASES: Dict[str, str] = {
${legacyAliasLines}
}

SANDBOX_LEGACY_ROLE_ALIASES: Dict[str, str] = {
${sandboxAliasLines}
}

VALID_ROLES: FrozenSet[str] = ${pyFrozenSet(validRoles)}


def normalize_role(raw_role: Optional[str], include_sandbox_aliases: bool = False) -> Optional[str]:
    """Deterministically normalizes a canonical or legacy role to its canonical 5-tier role."""
    if not isinstance(raw_role, str):
        return None
    cleaned = raw_role.strip().lower()
    if cleaned in CANONICAL_ROLES:
        return cleaned
    if cleaned in LEGACY_ROLE_ALIASES:
        return LEGACY_ROLE_ALIASES[cleaned]
    if include_sandbox_aliases and cleaned in SANDBOX_LEGACY_ROLE_ALIASES:
        return SANDBOX_LEGACY_ROLE_ALIASES[cleaned]
    return None


TOOL_POLICIES: Dict[str, Dict[str, Any]] = {
${toolPolicyLines}
}

ALL_SANDBOX_AGENTS: FrozenSet[str] = ${pyFrozenSet(schema.sandbox.allAgents)}

ROLE_AGENT_ALLOWLIST: Dict[str, FrozenSet[str]] = {
${sandboxAllowlistLines}
}

APPROVER_ROLES: FrozenSet[str] = ${pyFrozenSet(approverRoles)}
`;
}

function generateFirestoreHelperBlock(schema, sha256) {
  const aliases = Object.entries(schema.legacyRoleAliases);
  const ternaryChain = aliases
    .map(([alias, target]) => `        role == '${alias}' ? '${target}' :`)
    .join("\n");
  const canonicalCheck = schema.canonicalRoles.map((r) => `'${r}'`).join(", ");
  const shopMemberList = schema.firestore.shopMemberRoles.map((r) => `'${r}'`).join(", ");
  const shopOwnerList = schema.firestore.shopOwnerRoles.map((r) => `'${r}'`).join(", ");
  const platformAdminList = schema.platformAdminRoles.map((r) => `'${r}'`).join(", ");
  const defaultRole = schema.defaultSelfRegistrationRole;

  return `${FIRESTORE_BEGIN_MARKER}
    // Schema v${schema.version} (sha256:${sha256})
    function canonicalRole(role) {
      return (
${ternaryChain}
        (role in [${canonicalCheck}] ? role : '')
      );
    }

    function isSuperAdmin() {
      return userDocExists() &&
        isActiveUser(getUserProfile()) &&
        canonicalRole(getUserProfile().role) == 'super_admin';
    }

    function isFinance() {
      return userDocExists() &&
        isActiveUser(getUserProfile()) &&
        canonicalRole(getUserProfile().role) == 'finance';
    }

    function isSalesRep() {
      return userDocExists() &&
        isActiveUser(getUserProfile()) &&
        canonicalRole(getUserProfile().role) == 'sales_rep';
    }

    function isDeliveryLead() {
      return userDocExists() &&
        isActiveUser(getUserProfile()) &&
        canonicalRole(getUserProfile().role) == 'delivery_lead';
    }

    function isFranchiseAdmin() {
      return userDocExists() &&
        isActiveUser(getUserProfile()) &&
        (getUserProfile().role == 'franchise_admin' || canonicalRole(getUserProfile().role) == 'sales_rep');
    }

    function isPlatformAdmin() {
      return userDocExists() &&
        isActiveUser(getUserProfile()) &&
        canonicalRole(getUserProfile().role) in [${platformAdminList}];
    }

    function isShopMember(shopId) {
      return userDocExists() &&
        isActiveUser(getUserProfile()) &&
        getUserProfile().shopId is string &&
        getUserProfile().shopId == shopId &&
        getUserProfile().role in [${shopMemberList}];
    }

    function isShopOwner(shopId) {
      return userDocExists() &&
        isActiveUser(getUserProfile()) &&
        getUserProfile().shopId is string &&
        getUserProfile().shopId == shopId &&
        getUserProfile().role in [${shopOwnerList}] &&
        exists(/databases/$(database)/documents/shops/$(shopId)) &&
        get(/databases/$(database)/documents/shops/$(shopId)).data.owner_id == request.auth.uid;
    }

    function isValidSelfRegistrationRole(role) {
      return role == '${defaultRole}';
    }
${FIRESTORE_END_MARKER}`;
}

function updateFirestoreRulesContent(existingContent, generatedBlock) {
  const beginIdx = existingContent.indexOf(FIRESTORE_BEGIN_MARKER);
  const endIdx = existingContent.indexOf(FIRESTORE_END_MARKER);
  if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx) {
    throw new Error(
      `Missing generated RBAC marker block (${FIRESTORE_BEGIN_MARKER} ... ${FIRESTORE_END_MARKER}).`,
    );
  }
  const before = existingContent.slice(0, beginIdx);
  const after = existingContent.slice(endIdx + FIRESTORE_END_MARKER.length);
  return `${before}${generatedBlock}${after}`;
}

function verifyNoHandwrittenRoleLists() {
  const checks = [
    {
      relPath: "services/adapters/types.ts",
      mustContain: "./rbac.generated",
      mustNotMatch: /export\s+type\s+MvpRole\s*=\s*["']owner["']/,
    },
    {
      relPath: "server/security/authContext.ts",
      mustContain: "rbac.generated",
      mustNotMatch: /const\s+ALLOWED_ROLES\s*=\s*new\s+Set/,
    },
    {
      relPath: "server/security/authorization.ts",
      mustContain: "rbac.generated",
      mustNotMatch: /const\s+ROLE_PERMISSIONS\s*:/,
    },
    {
      relPath: "apps/core-engine/src/api/middleware/auth.middleware.ts",
      mustContain: "./rbac.generated",
      mustNotMatch: /const\s+VALID_ROLES\s*=\s*new\s+Set/,
    },
    {
      relPath: "apps/ai-services/mcp_server.py",
      mustContain: "from rbac_generated import",
      mustNotMatch: /^VALID_ROLES\s*=\s*frozenset/m,
    },
    {
      relPath: "apps/ai-services/sandbox/security/policy.py",
      mustContain: "from rbac_generated import",
      mustNotMatch: /^ROLE_AGENT_ALLOWLIST\s*:/m,
    },
  ];

  const failures = [];
  for (const check of checks) {
    const abs = path.join(REPO_ROOT, check.relPath);
    const content = fs.readFileSync(abs, "utf8");
    if (!content.includes(check.mustContain)) {
      failures.push(`${check.relPath}: must import from generated RBAC module (${check.mustContain})`);
    }
    if (check.mustNotMatch.test(content)) {
      failures.push(`${check.relPath}: contains forbidden handwritten role list matching ${check.mustNotMatch}`);
    }
  }

  // Ensure firestore rules do not hardcode role == 'owner' on self-registration
  for (const rulesPath of FIRESTORE_RULES_FILES) {
    const rel = path.relative(REPO_ROOT, rulesPath);
    const content = fs.readFileSync(rulesPath, "utf8");
    if (/data\.role\s*==\s*['"]owner['"]/.test(content)) {
      failures.push(`${rel}: still hardcodes data.role == 'owner' on self-registration`);
    }
    if (!content.includes("isValidSelfRegistrationRole(data.role)")) {
      failures.push(`${rel}: must enforce isValidSelfRegistrationRole(data.role) in isValidUserSelfCreate`);
    }
  }

  return failures;
}

function main() {
  const checkOnly = process.argv.includes("--check");
  const { schema, sha256 } = loadSchema();

  const tsContent = generateTypeScriptModule(schema, sha256);
  const pyContent = generatePythonModule(schema, sha256);
  const firestoreBlock = generateFirestoreHelperBlock(schema, sha256);

  const outputs = [
    { filePath: TS_ADAPTERS_OUT, content: tsContent },
    { filePath: TS_CORE_ENGINE_OUT, content: tsContent },
    { filePath: PY_AI_SERVICES_OUT, content: pyContent },
  ];

  for (const rulesPath of FIRESTORE_RULES_FILES) {
    const current = fs.readFileSync(rulesPath, "utf8");
    const updated = updateFirestoreRulesContent(current, firestoreBlock);
    outputs.push({ filePath: rulesPath, content: updated });
  }

  if (checkOnly) {
    const drifted = [];
    for (const { filePath, content } of outputs) {
      const rel = path.relative(REPO_ROOT, filePath);
      if (!fs.existsSync(filePath)) {
        drifted.push(`${rel}: missing generated file`);
        continue;
      }
      const existing = fs.readFileSync(filePath, "utf8");
      if (existing !== content) {
        drifted.push(`${rel}: out of sync with schema/rbac-policy.json`);
      }
    }
    const handwrittenFailures = verifyNoHandwrittenRoleLists();
    const allFailures = [...drifted, ...handwrittenFailures];

    if (allFailures.length > 0) {
      console.error("RBAC schema-sync verification FAILED:");
      for (const msg of allFailures) {
        console.error(`  - ${msg}`);
      }
      console.error("\nRun `npm run rbac:generate` to regenerate artifacts.");
      process.exit(1);
    }

    console.log(
      `RBAC schema-sync verification PASSED (v${schema.version}, sha256:${sha256}, ${outputs.length} artifacts checked).`,
    );
    return;
  }

  for (const { filePath, content } of outputs) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, "utf8");
    console.log(`Generated ${path.relative(REPO_ROOT, filePath)}`);
  }
}

main();
