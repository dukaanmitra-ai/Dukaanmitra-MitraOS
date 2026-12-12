# Archived Legacy Single-Instance PaaS Manifests

The deployment manifests in this directory (`render.yaml`, `railway.json`, `railway.toml`, `Procfile`)
have been retired in favor of the declarative single-region (`asia-south1`) Google Cloud Run,
Cloud SQL (PostgreSQL), Cloud Memorystore (Redis), and Cloud Storage infrastructure provisioned via
`infra/terraform/main.tf` and independent stateless service Dockerfiles.
