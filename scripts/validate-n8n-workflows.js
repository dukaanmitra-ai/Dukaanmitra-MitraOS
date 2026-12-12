import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WORKFLOWS_DIR = path.join(ROOT, 'infra', 'n8n', 'workflows');

const SECRET_PATTERNS = [
  /gsk_[A-Za-z0-9]{20,}/,
  /AIza[0-9A-Za-z_-]{35}/,
  /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/,
  /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/,
];

let failed = false;

if (!fs.existsSync(WORKFLOWS_DIR)) {
  console.error(`[FAIL] Workflows directory not found: ${WORKFLOWS_DIR}`);
  process.exit(1);
}

const files = fs
  .readdirSync(WORKFLOWS_DIR)
  .filter((f) => f.endsWith('.json'))
  .sort();

if (files.length === 0) {
  console.error('[FAIL] No n8n workflow JSON exports found in infra/n8n/workflows/');
  process.exit(1);
}

for (const file of files) {
  const fullPath = path.join(WORKFLOWS_DIR, file);
  const raw = fs.readFileSync(fullPath, 'utf8');

  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(raw)) {
      console.error(`[FAIL] ${file}: Potential hardcoded secret detected`);
      failed = true;
    }
  }

  let wf;
  try {
    wf = JSON.parse(raw);
  } catch (err) {
    console.error(`[FAIL] ${file}: Invalid JSON — ${err.message}`);
    failed = true;
    continue;
  }

  if (!wf.id || !wf.name || !Array.isArray(wf.nodes) || !wf.connections) {
    console.error(`[FAIL] ${file}: Missing required n8n fields (id, name, nodes, connections)`);
    failed = true;
    continue;
  }

  const hasWebhook = wf.nodes.some((n) => n.type === 'n8n-nodes-base.webhook');
  const hasHmacCheck = wf.nodes.some(
    (n) =>
      n.type === 'n8n-nodes-base.code' &&
      typeof n.parameters?.jsCode === 'string' &&
      n.parameters.jsCode.includes('createHmac') &&
      n.parameters.jsCode.includes('timingSafeEqual'),
  );
  const hasRbacCheck = wf.nodes.some(
    (n) =>
      n.type === 'n8n-nodes-base.code' &&
      typeof n.parameters?.jsCode === 'string' &&
      n.parameters.jsCode.includes('allowedRoles'),
  );

  if (!hasWebhook) {
    console.error(`[FAIL] ${file}: Missing n8n-nodes-base.webhook trigger node`);
    failed = true;
  }
  if (!hasHmacCheck) {
    console.error(`[FAIL] ${file}: Missing HMAC-SHA256 signature verification node`);
    failed = true;
  }
  if (!hasRbacCheck) {
    console.error(`[FAIL] ${file}: Missing 5-tier RBAC authorization check`);
    failed = true;
  }

  if (!failed) {
    console.log(`[PASS] ${file}: valid n8n workflow (${wf.nodes.length} nodes, HMAC + RBAC verified)`);
  }
}

if (failed) {
  console.error('\n❌ n8n workflow validation FAILED.');
  process.exit(1);
}

console.log(`\n✅ Validated ${files.length} n8n workflow export(s) successfully.`);
