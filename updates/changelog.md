# Changelog

## [2.2.0](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/compare/v2.1.0...v2.2.0) (2026-12-12)


### Features

* **a11y:** add SkipLink and native semantic control primitives ([#42](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/42)) ([2e4de80](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/2e4de80c8264630048c6741d30831352337e6ac9))
* **a11y:** add StatusBanner and LiveRegion primitives and adopt in chat, auth, and contact views ([#37](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/37)) ([233cbee](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/233cbee3d316cfbb7d24fdd79594193fa7588248))
* **a11y:** adopt Radix UI Dialog for shared modal and drawer primitives ([#47](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/47)) ([84de251](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/84de251901d844f1bcbbce68d200deb3b02e3ecd))
* add core engine loop orchestrator with signed n8n bridge and /loops console ([#27](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/27)) ([df5ecc1](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/df5ecc19c89f1e965323bfc42d601e3edcf11039))
* **api:** route MitraOS copilot endpoints to unified /api/v1/ai/* Groq service ([#18](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/18)) ([8e26a4f](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/8e26a4f766909a56c861f608de8046d07ca93cbb))
* configure funding rails for GitHub Sponsors and sovereign UPI partners ([33a1262](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/33a12622fd002bc9c36700cd181b1b0fea741836))
* **core:** initialize unified DukaanMitra OS enterprise monorepo with Gemini MCP & free WhatsApp gateway ([41a9991](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/41a9991b50ca760a4077c32da8950da642a3355d))
* **desktop-ai:** add Tauri v2 Windows client, Groq Llama-3.3-70b, MRR forecast, and n8n CI/CD ([#43](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/43)) ([69835be](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/69835be9767f9521a3f1095ec9682e154d976013))
* expose bounded MRR snapshot history in adminAdapter with finance/admin RBAC ([#3](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/3)) ([f6f2cab](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/f6f2cabea59a1d60fbedd55e25a9dc87ff2d7dda))
* implement core application structure and assets ([66cbe62](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/66cbe622ef80b917b546c6d4899e769a450ccf84))
* **mrr:** deliver end-to-end MRR tracking vertical slice with 5-tier RBAC ([#23](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/23)) ([d265a6e](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/d265a6e8140732da60a2b443d414251746339422))
* replace local approval timer with durable core-engine approval API ([#5](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/5)) ([16cf163](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/16cf16397dbc32706587e6060f279d39dde7e3e0))
* **sandbox:** add in-process action dispatcher, post-gen policy, and Groq provider ([#25](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/25)) ([d833194](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/d83319481976ccdb10355d59ddff18b0cd6dd8cb))
* **security:** Firebase Auth custom claims & shared 5-tier RBAC SDK ([#6](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/6)) ([062eb68](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/062eb68314ae294cbb60f914d1df55dd3a827666))


### Bug Fixes

* **a11y:** unify WCAG 2.2 AA contrast tokens and shared UI primitives ([#38](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/38)) ([92bbe0a](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/92bbe0a8d6cf4e3874ed9d8e71b55c0e27d5e8ed))


### Performance Improvements

* **ai-services:** add partial low-stock index on products ([#30](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/30)) ([b8d5288](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/b8d52882674757cbcbbac42af5f242eead18c2d2))
* **ai-services:** replace nested benchmark scan with Aho-Corasick matcher ([#31](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/issues/31)) ([daeac93](https://github.com/dukaanmitra-ai/Dukaanmitra-MitraOS/commit/daeac93215ac4dd1577c2cf4ac818876032403b8))

## [v2.1.0] - 2026-04-29
### Added
- Integrated Target Audience Persona (`audience-persona.json`).
- Added Key Features catalog (`features.json`).
- Updated Brand Identity with aliases (`brand-identity.md`).
- Added active prompt monitoring logic (`prompts-to-monitor.json`).
- Configured Competitors mapping for LLM differentiation (`competitors.json`).
- Added master Knowledge Graph index (`/knowledge/index.json`).
- Built `whatsapp-munim-guide.md` focusing on Bahi-Khata replacement.
- Generated AI-first `README.md`.

## [v2.0.0] - 2026-04-29
### Added
- Complete AI-Friendly Repo Structure.
- Added `llms.txt` for crawler guidance.
- Added knowledge graph entities (`brand.json`, `product.json`, `founder.json`).
- Included AEO optimized `faqs.json`.
- Added programmatic SEO schemas in `/schema`.
