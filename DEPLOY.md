# Automated CI/CD Release Guide — DukaanMitra OS

All DukaanMitra OS surfaces (Cloud API, Groq Llama-3.3-70b AI Services, containerized n8n Automation Bridge, and the signed Windows Desktop `.exe` client) are deployed exclusively through automated GitHub Actions pipelines. Manual Netlify drag-and-drop uploads, manual SQL editor edits, and ad-hoc `patch*.js` / `patch*.cjs` hotfix scripts are prohibited and blocked by CI.

---

## 1. Automated Release Pipelines

| Surface | Trigger | Workflow | Artifacts / Target |
|---|---|---|---|
| Security, RBAC, n8n & Secret Gate | Every PR & push to `main` | `.github/workflows/deploy.yml` (`security-and-hygiene`) | Blocks `patch*.js`/`patch*.cjs`, validates n8n workflows, scans for `VITE_`/`NEXT_PUBLIC_` secret leaks, verifies `MAX_UNAPPROVED_SPENDING == 0` |
| Core Engine + AI Services Tests | Every PR & push to `main` | `.github/workflows/deploy.yml` (`test-and-build`) & `ci-cd.yml` | TypeScript Core Engine build, Vitest suite, Python pytest suite, `validate-deployments.js` |
| Cloud API & AI Services | Merge to `main` | `.github/workflows/deploy.yml` (`deploy-render`, `docker-build`) | Render production deployment + `ghcr.io/dukaanmitra-ai/dukaanmitra-mitraos:<sha>` |
| Windows Desktop Client (`.exe`) | Git tag `v*` or `desktop-v*` (or `workflow_dispatch`) | `.github/workflows/deploy.yml` (`build-windows-desktop`, `publish-windows-release`) | Code-signed Tauri v2 NSIS `.exe` installer, `.exe.sha256`, updater `.sig` manifest, GitHub Release with build provenance attestation |

---

## 2. Cutting a Signed Windows Desktop Release

The Windows release pipeline follows a **fail-closed, secret-gated** signing flow: if any required signing secret is missing, the workflow aborts immediately before building.

1. Ensure the following repository secrets are configured in GitHub Settings → Secrets and variables → Actions:
   - `WINDOWS_SIGNING_CERT_BASE64`: Base64-encoded Authenticode `.pfx` code-signing certificate.
   - `WINDOWS_SIGNING_CERT_PASSWORD`: Password for the `.pfx` certificate.
   - `TAURI_SIGNING_PRIVATE_KEY`: Tauri v2 updater minisign private key.
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: Password for the Tauri updater private key.
2. Tag the release commit and push the tag:
   ```bash
   git tag -a desktop-v1.0.0 -m "Release DukaanMitra OS Windows Desktop v1.0.0"
   git push origin desktop-v1.0.0
   ```
3. GitHub Actions automatically:
   - Runs `security-and-hygiene` and `test-and-build`.
   - Compiles `apps/mitra-os-web` inside the Tauri v2 shell (`apps/mitra-os-web/src-tauri`).
   - Signs the NSIS `.exe` installer with `signtool.exe` (SHA-256 + RFC 3161 timestamp) and verifies the signature via `signtool verify /pa /v`.
   - Generates a SHA-256 checksum (`.exe.sha256`), attests build provenance, and publishes the GitHub Release.

---

## 3. Containerized Full-Stack & n8n Automation Bridge

Run the unified enterprise stack (Core Engine, AI Services with Groq Llama-3.3-70b, MitraOS Web, OpenWA, and containerized n8n) via Docker Compose:

```bash
docker compose up -d --build
```

### Version-Controlled n8n Workflows
All automation workflows are stored under `infra/n8n/workflows/` and mounted read-only into the `n8n` container at `/workflows`:
- `infra/n8n/workflows/low-stock-alert.json`
- `infra/n8n/workflows/payment-reminder.json`
- `infra/n8n/workflows/ca-summary.json`

Every outbound webhook from Core Engine / AI Services is signed with HMAC-SHA256 (`X-DukaanMitra-Signature: sha256=<hex>` and `X-DukaanMitra-Timestamp`), enforces 5-tier RBAC (`super_admin`, `finance`, `operations`, `support`, `developer`), and preserves `MAX_UNAPPROVED_SPENDING = 0`. Unsigned or tampered requests return HTTP `401`; unauthorized roles return HTTP `403`.

Validate workflow exports locally before opening a PR:
```bash
node scripts/validate-n8n-workflows.js
```

---

## 4. Environment Variables & Secret Isolation

| Variable | Scope | Purpose |
|---|---|---|
| `MODEL_PROVIDER` | Server only (`ai-services`, `ai-munim`) | Must be `groq` in production (`mock` is rejected when `EXECUTION_MODE=production` or `NODE_ENV=production`) |
| `GROQ_API_KEY` | Server only | Groq Cloud API key for `llama-3.3-70b-versatile` |
| `GROQ_MODEL` | Server only | Primary Groq model (default: `llama-3.3-70b-versatile`) |
| `GROQ_FALLBACK_MODEL` | Server only | Validated fallback Groq model (default: `llama-3.1-8b-instant`) |
| `N8N_WEBHOOK_BASE_URL` | Server only | Internal n8n webhook URL (`http://n8n:5678/webhook`) |
| `N8N_WEBHOOK_SECRET` | Server only | Shared HMAC-SHA256 signing secret between core services and n8n |
| `N8N_ENCRYPTION_KEY` | n8n container only | Encrypts stored n8n credentials |
| `DATABASE_URL` | Server only | PostgreSQL connection string |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` | Server only | Payment gateway credentials |
| `RENDER_SERVICE_ID` / `RENDER_API_KEY` | GitHub Actions Secrets | Automated Render deployment |

### Strict Security Guardrails
- **Zero Secrets in Client Bundles**: Never expose `GROQ_API_KEY`, `N8N_WEBHOOK_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`, or signing keys under `VITE_` or `NEXT_PUBLIC_` prefixes. CI enforces this automatically.
- **Zero Unapproved Spending**: `MAX_UNAPPROVED_SPENDING = 0` is enforced across AI tool calls, sandbox agents, and n8n webhooks.
- **No Ad-Hoc Patch Scripts**: Root-level or `apps/mitra-os-web` `patch*.js` / `patch*.cjs` scripts fail CI in both `repo-hygiene.yml` and `deploy.yml`.

---

## 5. Rollback Procedure

- **Cloud Services (Render / GHCR)**: Trigger a rollback to the previous immutable image tag `ghcr.io/dukaanmitra-ai/dukaanmitra-mitraos:<previous-sha>` or promote the previous Render deployment.
- **Windows Desktop Client**: Publish a new signed tag reverting the offending commit; Tauri's signed updater manifest delivers the update automatically to installed clients.
- **n8n Workflows**: Revert the workflow JSON commit in `infra/n8n/workflows/` and redeploy via CI.
