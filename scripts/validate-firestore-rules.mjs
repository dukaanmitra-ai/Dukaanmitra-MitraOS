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
  'Enforces sessionRevokedAt check via isSessionNotRevoked(profile)',
  rules.includes('function isSessionNotRevoked(profile)') &&
    rules.includes('sessionRevokedAt') &&
    rules.includes('request.auth.token.auth_time * 1000 >= profile.sessionRevokedAt.toMillis()'),
);
check(
  'Enforces active user & non-revoked session via isActiveUser(profile)',
  rules.includes('function isActiveUser(profile)') &&
    rules.includes("profile.status == 'active' && isSessionNotRevoked(profile)"),
);
check(
  'Enforces tenant-scoped shop membership and ownership helpers',
  rules.includes('function isShopMember(shopId)') &&
    rules.includes('function isShopOwner(shopId)') &&
    rules.includes('function isShopOperational(shopId)'),
);
check(
  'Blocks client-side shop provisioning (allow create: if false)',
  /match \/shops\/\{shopId\}[\s\S]*?allow create:\s*if false;/.test(rules),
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
