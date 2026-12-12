# Changelog: DukaanMitra Platform

> **Status:** ACTIVE
> **Classification:** PUBLIC (Google Indexable)

All notable changes to the DukaanMitra Platform will be documented in this file. This project adheres to Semantic Versioning (`vMAJOR.MINOR.PATCH`).

---

## [3.1.0](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/compare/mitra-os-web-v3.0.0...mitra-os-web-v3.1.0) (2026-12-12)


### Features

* add core engine loop orchestrator with signed n8n bridge and /loops console ([#27](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/27)) ([df5ecc1](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/df5ecc19c89f1e965323bfc42d601e3edcf11039))
* **core:** initialize unified DukaanMitra OS enterprise monorepo with Gemini MCP & free WhatsApp gateway ([41a9991](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/41a9991b50ca760a4077c32da8950da642a3355d))
* **desktop-ai:** add Tauri v2 Windows client, Groq Llama-3.3-70b, MRR forecast, and n8n CI/CD ([#43](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/43)) ([69835be](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/69835be9767f9521a3f1095ec9682e154d976013))
* replace local approval timer with durable core-engine approval API ([#5](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/5)) ([16cf163](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/16cf16397dbc32706587e6060f279d39dde7e3e0))
* **security:** Firebase Auth custom claims & shared 5-tier RBAC SDK ([#6](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/6)) ([062eb68](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/062eb68314ae294cbb60f914d1df55dd3a827666))

## [3.0.0] - 2026-07-25

### Added
- **Three-Layer Documentation System:** Classified the DukaanMitra Engineering Bible into Public, Developer, and Internal levels.
- **Access Gating & Handshake Simulation:** Added interactive bypass simulations and passcode vaults (`DM-INTERNAL-99`) for Developer and Internal specifications.
- **Enterprise Security Section:** Documented RBAC, ABAC, Single Sign-On (SSO), and dual-control approval mechanisms.

### Changed
- **Header Structure:** Replaced direct model/class labels in public sections with generalized conceptual structures (e.g., "AI Agent Overview", "Prompt Management (Conceptual)").
- **Accessibility Enhancements:** Upgraded color contrast ratios and responsive spacing metrics across all documentation viewports.

---

## [2.0.0] - 2026-06-15

### Added
- **Full-Stack Architecture:** Shifted from client-only architecture to Express + Vite full-stack server configuration.
- **Vite Bundler Optimization:** Implemented `esbuild` server-side compilation outputting to static CommonJS CJS bundles.
- **Multilingual SEO Support:** Automated XML Sitemap generation integrating Hindi, Tamil, Hinglish, and custom FAQ schemas.

---

## [1.0.0] - 2026-01-10

### Added
- **Initial MVP Release:** Core WhatsApp-first billing mechanics, local ledgers, and inventory catalog configurations.
- **Secure payment triggers** using pre-configured Razorpay checkout webhooks.
