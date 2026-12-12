#!/usr/bin/env node
/**
 * CI verifier for the canonical five-tier RBAC contract.
 * Ensures packages/rbac-contract/contract.json SHA-256 matches all TypeScript
 * and Python bindings across the monorepo.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const contractPath = path.join(repoRoot, 'packages', 'rbac-contract', 'contract.json');
const contractBytes = fs.readFileSync(contractPath);
const actualSha256 = crypto.createHash('sha256').update(contractBytes).digest('hex');
const contract = JSON.parse(contractBytes.toString('utf8'));

const bindingFiles = [
  'packages/rbac-contract/index.ts',
  'packages/rbac-contract/index.cjs',
  'packages/rbac-contract/index.d.ts',
  'apps/ai-services/rbac_contract.py',
];

const failures = [];

for (const relPath of bindingFiles) {
  const fullPath = path.join(repoRoot, relPath);
  if (!fs.existsSync(fullPath)) {
    failures.push(`Missing RBAC binding file: ${relPath}`);
    continue;
  }
  const text = fs.readFileSync(fullPath, 'utf8');
  if (!text.includes(actualSha256)) {
    failures.push(
      `Checksum mismatch in ${relPath}: expected CONTRACT_SHA256 = ${actualSha256}`,
    );
  }
  for (const role of contract.canonicalRoles) {
    if (!text.includes(`'${role}'`) && !text.includes(`"${role}"`)) {
      failures.push(`Canonical role '${role}' missing from ${relPath}`);
    }
  }
}

if (failures.length > 0) {
  console.error('RBAC contract verification FAILED:');
  for (const msg of failures) {
    console.error(`  - ${msg}`);
  }
  process.exit(1);
}

console.log(
  `RBAC contract verification PASSED (v${contract.version}, sha256=${actualSha256})`,
);
