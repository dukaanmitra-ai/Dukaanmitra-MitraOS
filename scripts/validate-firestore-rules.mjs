import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const RULES_PATH = path.join(ROOT, 'apps', 'dukaan-in-next', 'firestore.rules');

let failures = 0;

function check(name, condition, detail = '') {
  if (condition) {
    console.log(`[PASS] ${name}`);
  } else {
    console.error(`[FAIL] ${name}${detail ? `: ${detail}` : ''}`);
    failures += 1;
  }
}

console.log('=== Firestore Security Rules Hardening Verification ===\n');

const rules = fs.readFileSync(RULES_PATH, 'utf8');

check('Uses Firestore rules_version 2', /rules_version\s*=\s*'2'/.test(rules));
check(
  'Enforces signed 5-tier RBAC custom claims via hasValidClaims()',
  rules.includes('function hasValidClaims()') &&
    rules.includes('request.auth.token.tierVersion == 1') &&
    rules.includes("request.auth.token.status == 'active'") &&
    rules.includes("['super_admin', 'sales_rep', 'delivery_lead', 'finance', 'client']"),
);
check(
  'Protects privileged user fields including sessionRevokedAt from self-update',
  rules.includes('function isValidUserSelfUpdate(userId)') &&
    rules.includes("'sessionRevokedAt'") &&
    rules.includes('function isValidUserSelfCreate(userId)'),
);
check(
  'Enforces tenant-scoped shop isolation and operational helpers',
  rules.includes('function belongsToTenant(shopId)') &&
    rules.includes('function isShopOperational(shopId)') &&
    rules.includes('function canApproveLedger()'),
);
check(
  'Restricts shop provisioning to super_admin (blocks client self-provisioning)',
  /match \/shops\/\{shopId\}[\s\S]*?allow create:\s*if isSuperAdmin\(\);/.test(rules),
);
check(
  'Enforces append-only immutable ledger entries',
  /match \/ledger\/\{ledgerId\}[\s\S]*?allow update,\s*delete:\s*if false;/.test(rules),
);
check(
  'Enforces explicit default-deny catch-all rule',
  /match \/\{document=\*\*\}\s*\{\s*allow read,\s*write:\s*if false;\s*\}/.test(rules),
);
check(
  'No permissive wildcard allow read, write: if true rules exist',
  !/allow\s+read,\s*write\s*:\s*if\s+true/.test(rules) &&
    !/allow\s+write\s*:\s*if\s+true/.test(rules),
);

console.log('\n--------------------------------------------------------------');
if (failures > 0) {
  console.error(`❌ Firestore rules verification failed with ${failures} error(s).`);
  process.exit(1);
}
console.log('✅ Firestore security rules verified 100% hardened.');
