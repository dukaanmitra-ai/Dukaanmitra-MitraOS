import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
let hasErrors = false;

function check(desc, fn) {
  try {
    fn();
    console.log(`[PASS] ${desc}`);
  } catch (err) {
    console.error(`[FAIL] ${desc}: ${err.message}`);
    hasErrors = true;
  }
}

console.log("=== DukaanMitra-OS Multi-Platform Deployment & Dev Console Validator ===\n");

// 1. GitHub Actions CI/CD
check("GitHub Actions CI/CD Workflow exists and is configured", () => {
  const file = path.join(ROOT, '.github', 'workflows', 'ci-cd.yml');
  if (!fs.existsSync(file)) throw new Error("ci-cd.yml not found");
  const content = fs.readFileSync(file, 'utf8');
  if (!content.includes('actions/checkout@v4')) throw new Error("Missing checkout action");
  if (!content.includes('npm test')) throw new Error("Missing npm test execution");
});

// 2. Vercel Configuration
check("Root vercel.json is valid JSON with proxy rewrites", () => {
  const file = path.join(ROOT, 'vercel.json');
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!json.rewrites || json.rewrites.length === 0) throw new Error("Missing rewrites in root vercel.json");
});

check("apps/mitra-os-web/vercel.json is valid Vite SPA configuration", () => {
  const file = path.join(ROOT, 'apps', 'mitra-os-web', 'vercel.json');
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (json.framework !== 'vite') throw new Error("Expected vite framework");
});

check("apps/dukaan-in-next/vercel.json is valid Next.js configuration", () => {
  const file = path.join(ROOT, 'apps', 'dukaan-in-next', 'vercel.json');
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (json.framework !== 'nextjs') throw new Error("Expected nextjs framework");
});

// 3. GCP Cloud Run Terraform & Stateless Containers
check("infra/terraform/main.tf provisions Cloud SQL, Memorystore, GCS, VPC, and Cloud Run services", () => {
  const file = path.join(ROOT, 'infra', 'terraform', 'main.tf');
  if (!fs.existsSync(file)) throw new Error("infra/terraform/main.tf not found");
  const content = fs.readFileSync(file, 'utf8');
  for (const required of [
    'google_sql_database_instance',
    'google_redis_instance',
    'google_storage_bucket',
    'google_vpc_access_connector',
    'google_secret_manager_secret',
    'google_cloud_run_v2_service" "core_engine"',
    'google_cloud_run_v2_service" "ai_services"',
    'google_cloud_run_v2_service" "whatsapp_gateway"',
    'min_instance_count',
    'max_instance_count',
    'startup_probe',
    'liveness_probe',
  ]) {
    if (!content.includes(required)) throw new Error(`Missing Terraform resource/setting: ${required}`);
  }
});

check("Stateless per-service Dockerfiles exist for core-engine, ai-services, and whatsapp-gateway", () => {
  for (const rel of [
    path.join('apps', 'core-engine', 'Dockerfile'),
    path.join('apps', 'ai-services', 'Dockerfile'),
    path.join('apps', 'whatsapp-gateway', 'Dockerfile'),
  ]) {
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) throw new Error(`Missing ${rel}`);
  }
});

check("apps/dukaan-in-next/apphosting.yaml sets maxInstances > 1", () => {
  const file = path.join(ROOT, 'apps', 'dukaan-in-next', 'apphosting.yaml');
  const content = fs.readFileSync(file, 'utf8');
  const match = content.match(/maxInstances:\s*(\d+)/);
  if (!match || Number(match[1]) <= 1) throw new Error("apphosting.yaml maxInstances must be > 1");
});

// 4. Archived Legacy PaaS Manifests
check("Legacy single-instance PaaS manifests are archived under archive/legacy-paas/", () => {
  for (const name of ['render.yaml', 'railway.json', 'railway.toml', 'Procfile']) {
    if (fs.existsSync(path.join(ROOT, name))) {
      throw new Error(`Legacy manifest ${name} should be archived out of repo root`);
    }
    if (!fs.existsSync(path.join(ROOT, 'archive', 'legacy-paas', name))) {
      throw new Error(`Archived manifest archive/legacy-paas/${name} not found`);
    }
  }
});

// 5. Multi-Service Composition
check("docker-compose.yml defines stateless multi-service orchestration with Postgres, Redis, and n8n bridge", () => {
  const file = path.join(ROOT, 'docker-compose.yml');
  const content = fs.readFileSync(file, 'utf8');
  for (const svc of ['postgres:', 'redis:', 'core-engine:', 'ai-services:', 'whatsapp-gateway:', 'mitra-os-web:', 'dukaan-in-next:', 'n8n:']) {
    if (!content.includes(svc)) throw new Error(`Missing ${svc} service in docker-compose.yml`);
  }
  if (content.includes('QUEUE_MODE=memory')) {
    throw new Error("docker-compose.yml must not force QUEUE_MODE=memory");
  }
});

check("Tauri v2 Windows desktop configuration exists and targets NSIS + updater", () => {
  const file = path.join(ROOT, 'apps', 'mitra-os-web', 'src-tauri', 'tauri.conf.json');
  if (!fs.existsSync(file)) throw new Error("Missing tauri.conf.json");
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!json.bundle?.targets?.includes('nsis')) throw new Error("Missing nsis target in tauri.conf.json");
  if (!json.bundle?.createUpdaterArtifacts) throw new Error("createUpdaterArtifacts must be true");
});

// 6. WhatsApp Admin Dev Console
check("WhatsApp Admin Testing Console endpoints and HTML UI present", () => {
  const platFile = path.join(ROOT, 'apps', 'ai-services', 'dukaanmitra_platform.py');
  const platContent = fs.readFileSync(platFile, 'utf8');
  if (!platContent.includes('WhatsAppAdminDevConsoleService')) throw new Error("Missing WhatsAppAdminDevConsoleService");
  if (!platContent.includes('/api/v1/whatsapp/admin/simulate')) throw new Error("Missing admin simulation route");

  const htmlFile = path.join(ROOT, 'apps', 'ai-services', 'static', 'index.html');
  const htmlContent = fs.readFileSync(htmlFile, 'utf8');
  if (!htmlContent.includes('tab-whatsapp')) throw new Error("Missing tab-whatsapp container");
  if (!htmlContent.includes('executeWhatsAppDevMessage')) throw new Error("Missing executeWhatsAppDevMessage JS function");
});

// 7. ONDC Beckn Integration
check("ONDC Integration Beckn Protocol routes and service configured", () => {
  const ondcCoreFile = path.join(ROOT, 'apps', 'core-engine', 'src', 'core', 'integration', 'ondc.service.ts');
  if (!fs.existsSync(ondcCoreFile)) throw new Error("Missing ondc.service.ts in core-engine");
  const ondcPyFile = path.join(ROOT, 'apps', 'ai-services', 'ondc_network.py');
  if (!fs.existsSync(ondcPyFile)) throw new Error("Missing ondc_network.py in ai-services");
});

// 8. WhatsApp Munim Billing & Slip Generation
check("WhatsApp Munim Natural Language Billing & Slip Generators configured", () => {
  const munimFile = path.join(ROOT, 'apps', 'core-engine', 'src', 'core', 'agents', 'whatsapp-munim.agent.ts');
  if (!fs.existsSync(munimFile)) throw new Error("Missing whatsapp-munim.agent.ts");
  const content = fs.readFileSync(munimFile, 'utf8');
  if (!content.includes('generateInvoiceSlip')) throw new Error("Missing generateInvoiceSlip");
  if (!content.includes('generateReminderSlip')) throw new Error("Missing generateReminderSlip");
});

console.log("\n--------------------------------------------------------------");
if (hasErrors) {
  console.error("❌ Validation FAILED with errors!");
  process.exit(1);
} else {
  console.log("✅ All deployment configurations & WhatsApp Dev Console verified 100% PASSING!");
  process.exit(0);
}
