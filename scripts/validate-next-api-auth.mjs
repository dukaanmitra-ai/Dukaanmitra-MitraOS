import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const API_DIR = path.join(ROOT, 'apps', 'dukaan-in-next', 'src', 'app', 'api');

// User-session authenticated API routes that MUST import & invoke verifyNextRequestAuth
const REQUIRED_USER_AUTH_ROUTES = new Set([
  'execute-action/route.ts',
  'create-order/route.ts',
  'parse-transaction/route.ts',
]);

// Machine-to-machine / webhook / cron routes that MUST import cryptographic secret/HMAC verification from server-auth
const REQUIRED_SECRET_OR_HMAC_ROUTES = new Set([
  'cron/self-healing/route.ts',
  'supabase/ingest/route.ts',
  'verify-payment/route.ts',
  'whatsapp/route.ts',
]);

// Explicitly allowlisted unauthenticated public endpoints
const PUBLIC_ALLOWLIST_ROUTES = new Set([
  'contact/route.ts',
  'interactive-demo/route.ts',
  'warmup/route.ts',
]);

function walkRoutes(dir, base = dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkRoutes(full, base));
    } else if (entry.name === 'route.ts' || entry.name === 'route.tsx') {
      results.push(path.relative(base, full).replace(/\\/g, '/'));
    }
  }
  return results.sort();
}

let errors = 0;
function fail(msg) {
  console.error(`[FAIL] ${msg}`);
  errors += 1;
}
function pass(msg) {
  console.log(`[PASS] ${msg}`);
}

console.log('=== Next.js API Route Authentication & Security Guardrail Check ===\n');

const routes = walkRoutes(API_DIR);
if (routes.length === 0) {
  fail('No Next.js API routes found under apps/dukaan-in-next/src/app/api');
}

for (const rel of routes) {
  const fullPath = path.join(API_DIR, rel);
  const content = fs.readFileSync(fullPath, 'utf8');
  const codeWithoutComments = content
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');

  // Guardrail: never trust client-supplied body.actor
  if (/\b(?:body|req\.body|request\.body)\s*\.\s*actor\b/.test(codeWithoutComments)) {
    fail(`${rel} references client-supplied body.actor`);
  }

  const importsVerifyNextAuth =
    /import\s*\{[^}]*\bverifyNextRequestAuth\b[^}]*\}\s*from\s*['"]@\/lib\/server-auth['"]/.test(content);
  const callsVerifyNextAuth = /\bverifyNextRequestAuth\s*\(/.test(content);
  const importsServerAuthHelper =
    /import\s*\{[^}]*\b(?:verifySharedSecretHeader|timingSafeEqualText)\b[^}]*\}\s*from\s*['"]@\/lib\/server-auth['"]/.test(content);

  if (REQUIRED_USER_AUTH_ROUTES.has(rel)) {
    if (!importsVerifyNextAuth || !callsVerifyNextAuth) {
      fail(`${rel} must import and invoke verifyNextRequestAuth from @/lib/server-auth`);
    } else {
      pass(`${rel} imports & invokes verifyNextRequestAuth from server-auth.ts`);
    }
  } else if (REQUIRED_SECRET_OR_HMAC_ROUTES.has(rel)) {
    if (!importsServerAuthHelper) {
      fail(`${rel} must import verifySharedSecretHeader or timingSafeEqualText from @/lib/server-auth`);
    } else {
      pass(`${rel} imports cryptographic secret verification from server-auth.ts`);
    }
  } else if (PUBLIC_ALLOWLIST_ROUTES.has(rel)) {
    pass(`${rel} is explicitly allowlisted as a public route`);
  } else {
    // Any newly added route MUST import verifyNextRequestAuth by default (fail-closed)
    if (!importsVerifyNextAuth || !callsVerifyNextAuth) {
      fail(
        `Unclassified route ${rel} must import and call verifyNextRequestAuth from @/lib/server-auth (or be explicitly reviewed & classified)`,
      );
    } else {
      pass(`${rel} imports & invokes verifyNextRequestAuth from server-auth.ts`);
    }
  }
}

// Global production guardrails: no `"auth": {"type": "none"}` or wildcard `cors()` in production services
const gatewayPath = path.join(ROOT, 'apps', 'whatsapp-gateway', 'src', 'gateway.ts');
const gatewaySrc = fs.readFileSync(gatewayPath, 'utf8');
if (/\bcors\(\s*\)/.test(gatewaySrc)) {
  fail('apps/whatsapp-gateway/src/gateway.ts contains wildcard cors()');
} else {
  pass('apps/whatsapp-gateway/src/gateway.ts uses strict CORS allowlist (no wildcard cors())');
}

const mcpPath = path.join(ROOT, 'apps', 'ai-services', 'mcp_server.py');
const mcpSrc = fs.readFileSync(mcpPath, 'utf8');
if (/"auth"\s*:\s*\{\s*"type"\s*:\s*"none"\s*\}/.test(mcpSrc)) {
  fail('apps/ai-services/mcp_server.py contains "auth": {"type": "none"}');
} else {
  pass('apps/ai-services/mcp_server.py does not expose "auth": {"type": "none"}');
}

console.log('\n--------------------------------------------------------------');
if (errors > 0) {
  console.error(`❌ Next.js API auth & security guardrail check failed with ${errors} error(s).`);
  process.exit(1);
}
console.log('✅ All Next.js API routes and global security guardrails verified 100% PASSING.');
