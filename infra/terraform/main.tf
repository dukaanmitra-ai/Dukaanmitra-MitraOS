# ==============================================================================
# DukaanMitra Infrastructure as Code (IaC) — Google Cloud Platform (asia-south1)
# ==============================================================================
# Provisions:
# 1. Required GCP APIs & VPC Private Networking + Serverless VPC Access Connector
# 2. Production-tier Cloud SQL PostgreSQL 15 (REGIONAL HA, private IP, backups)
# 3. Cloud Memorystore Redis 7 (STANDARD_HA) for Bull queues, WhatsApp sessions, rate limits
# 4. Private Google Cloud Storage bucket for per-tenant uploads
# 5. Dedicated Service Accounts, IAM bindings, and Secret Manager secrets
# 6. Three independent stateless Cloud Run v2 services with scaling bounds & HTTP health probes

terraform {
  required_version = ">= 1.5.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 5.0"
    }
  }
}

provider "google" {
  project = var.gcp_project_id
  region  = var.gcp_region
}

locals {
  common_labels = {
    app         = "dukaanmitra"
    environment = var.environment
    managed_by  = "terraform"
  }

  required_apis = toset([
    "compute.googleapis.com",
    "run.googleapis.com",
    "sqladmin.googleapis.com",
    "redis.googleapis.com",
    "vpcaccess.googleapis.com",
    "secretmanager.googleapis.com",
    "servicenetworking.googleapis.com",
    "storage.googleapis.com",
  ])

  secret_names = toset([
    "dukaanmitra-database-url",
    "dukaanmitra-redis-url",
    "dukaanmitra-app-secret",
    "dukaanmitra-mcp-gateway-secret",
    "dukaanmitra-gateway-api-secret",
    "dukaanmitra-whatsapp-app-secret",
    "dukaanmitra-whatsapp-verify-token",
  ])
}

# ------------------------------------------------------------------------------
# 0. Enable Required GCP APIs
# ------------------------------------------------------------------------------
resource "google_project_service" "apis" {
  for_each           = local.required_apis
  project            = var.gcp_project_id
  service            = each.value
  disable_on_destroy = false
}

# ------------------------------------------------------------------------------
# 1. VPC Networking & Serverless VPC Access (Single Region: asia-south1)
# ------------------------------------------------------------------------------
resource "google_compute_network" "vpc" {
  name                    = "dukaanmitra-vpc"
  auto_create_subnetworks = false
  depends_on              = [google_project_service.apis]
}

resource "google_compute_subnetwork" "private_subnet" {
  name                     = "dukaanmitra-private-subnet"
  ip_cidr_range            = "10.10.0.0/20"
  region                   = var.gcp_region
  network                  = google_compute_network.vpc.id
  private_ip_google_access = true
}

resource "google_compute_global_address" "private_service_range" {
  name          = "dukaanmitra-private-service-range"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = 16
  network       = google_compute_network.vpc.id
}

resource "google_service_networking_connection" "private_vpc_connection" {
  network                 = google_compute_network.vpc.id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.private_service_range.name]
  depends_on              = [google_project_service.apis]
}

resource "google_vpc_access_connector" "serverless_connector" {
  name          = "dukaanmitra-vpc-conn"
  region        = var.gcp_region
  network       = google_compute_network.vpc.name
  ip_cidr_range = "10.8.0.0/28"
  min_instances = 2
  max_instances = 10
  depends_on    = [google_project_service.apis]
}

# ------------------------------------------------------------------------------
# 2. Production-Tier Cloud SQL PostgreSQL 15 (REGIONAL HA, Private IP)
# ------------------------------------------------------------------------------
resource "google_sql_database_instance" "dukaanmitra_postgres" {
  name                = "dukaanmitra-prod-db"
  database_version    = "POSTGRES_15"
  region              = var.gcp_region
  deletion_protection = true

  depends_on = [google_service_networking_connection.private_vpc_connection]

  settings {
    tier              = var.db_tier
    availability_type = "REGIONAL"
    disk_type         = "PD_SSD"
    disk_autoresize   = true
    disk_size         = 50
    user_labels       = local.common_labels

    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
      start_time                     = "20:30" # 02:00 IST
      transaction_log_retention_days = 7
      backup_retention_settings {
        retained_backups = 14
      }
    }

    ip_configuration {
      ipv4_enabled                                  = false
      private_network                               = google_compute_network.vpc.id
      enable_private_path_for_google_cloud_services = true
      require_ssl                                   = true
    }

    insights_config {
      query_insights_enabled  = true
      record_application_tags = true
    }
  }
}

resource "google_sql_database" "dukaanmitra_db" {
  name     = var.db_name
  instance = google_sql_database_instance.dukaanmitra_postgres.name
}

# ------------------------------------------------------------------------------
# 3. Cloud Memorystore Redis 7 (STANDARD_HA)
# ------------------------------------------------------------------------------
resource "google_redis_instance" "dukaanmitra_redis" {
  name               = "dukaanmitra-prod-redis"
  tier               = "STANDARD_HA"
  memory_size_gb     = var.redis_memory_size_gb
  region             = var.gcp_region
  redis_version      = "REDIS_7_0"
  authorized_network = google_compute_network.vpc.id
  connect_mode       = "PRIVATE_SERVICE_ACCESS"
  auth_enabled       = true
  labels             = local.common_labels

  depends_on = [google_service_networking_connection.private_vpc_connection]
}

# ------------------------------------------------------------------------------
# 4. Private Cloud Storage Bucket for Per-Tenant Merchant Uploads
# ------------------------------------------------------------------------------
resource "google_storage_bucket" "merchant_uploads" {
  name                        = "${var.gcp_project_id}-merchant-uploads-${var.gcp_region}"
  location                    = var.gcp_region
  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false
  labels                      = local.common_labels

  versioning {
    enabled = true
  }

  lifecycle_rule {
    condition {
      num_newer_versions = 5
    }
    action {
      type = "Delete"
    }
  }

  depends_on = [google_project_service.apis]
}

# ------------------------------------------------------------------------------
# 5. Service Accounts, Secret Manager Secrets & Least-Privilege IAM
# ------------------------------------------------------------------------------
resource "google_service_account" "core_engine_sa" {
  account_id   = "dukaanmitra-core-engine-sa"
  display_name = "DukaanMitra Core Engine Cloud Run SA"
}

resource "google_service_account" "ai_services_sa" {
  account_id   = "dukaanmitra-ai-services-sa"
  display_name = "DukaanMitra AI Services Cloud Run SA"
}

resource "google_service_account" "whatsapp_gateway_sa" {
  account_id   = "dukaanmitra-wa-gateway-sa"
  display_name = "DukaanMitra WhatsApp Gateway Cloud Run SA"
}

resource "google_secret_manager_secret" "secrets" {
  for_each  = local.secret_names
  secret_id = each.value
  labels    = local.common_labels

  replication {
    user_managed {
      replicas {
        location = var.gcp_region
      }
    }
  }

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_member" "core_engine_sql" {
  project = var.gcp_project_id
  role    = "roles/cloudsql.client"
  member  = "serviceAccount:${google_service_account.core_engine_sa.email}"
}

resource "google_project_iam_member" "ai_services_sql" {
  project = var.gcp_project_id
  role    = "roles/cloudsql.client"
  member  = "serviceAccount:${google_service_account.ai_services_sa.email}"
}

resource "google_storage_bucket_iam_member" "ai_services_uploads_writer" {
  bucket = google_storage_bucket.merchant_uploads.name
  role   = "roles/storage.objectUser"
  member = "serviceAccount:${google_service_account.ai_services_sa.email}"
}

resource "google_secret_manager_secret_iam_member" "core_engine_secrets" {
  for_each = toset([
    "dukaanmitra-database-url",
    "dukaanmitra-redis-url",
    "dukaanmitra-whatsapp-app-secret",
    "dukaanmitra-whatsapp-verify-token",
  ])
  secret_id = google_secret_manager_secret.secrets[each.value].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.core_engine_sa.email}"
}

resource "google_secret_manager_secret_iam_member" "ai_services_secrets" {
  for_each = toset([
    "dukaanmitra-database-url",
    "dukaanmitra-redis-url",
    "dukaanmitra-app-secret",
    "dukaanmitra-mcp-gateway-secret",
    "dukaanmitra-whatsapp-app-secret",
    "dukaanmitra-whatsapp-verify-token",
  ])
  secret_id = google_secret_manager_secret.secrets[each.value].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.ai_services_sa.email}"
}

resource "google_secret_manager_secret_iam_member" "whatsapp_gateway_secrets" {
  for_each = toset([
    "dukaanmitra-redis-url",
    "dukaanmitra-gateway-api-secret",
  ])
  secret_id = google_secret_manager_secret.secrets[each.value].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.whatsapp_gateway_sa.email}"
}

# ------------------------------------------------------------------------------
# 6a. Cloud Run v2 Service: Core Engine (Node.js + Prisma + Bull Redis)
# ------------------------------------------------------------------------------
resource "google_cloud_run_v2_service" "core_engine" {
  name     = "dukaanmitra-core-engine"
  location = var.gcp_region
  ingress  = "INGRESS_TRAFFIC_ALL"
  labels   = local.common_labels

  template {
    service_account = google_service_account.core_engine_sa.email

    scaling {
      min_instance_count = var.core_engine_min_instances
      max_instance_count = var.core_engine_max_instances
    }

    vpc_access {
      connector = google_vpc_access_connector.serverless_connector.id
      egress    = "PRIVATE_RANGES_ONLY"
    }

    containers {
      image = "${var.artifact_registry_repo}/core-engine:${var.core_engine_image_tag}"

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = "2"
          memory = "1Gi"
        }
      }

      env {
        name  = "NODE_ENV"
        value = "production"
      }

      env {
        name = "DATABASE_URL"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.secrets["dukaanmitra-database-url"].secret_id
            version = "latest"
          }
        }
      }

      env {
        name = "REDIS_URL"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.secrets["dukaanmitra-redis-url"].secret_id
            version = "latest"
          }
        }
      }

      env {
        name = "WHATSAPP_APP_SECRET"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.secrets["dukaanmitra-whatsapp-app-secret"].secret_id
            version = "latest"
          }
        }
      }

      env {
        name = "WHATSAPP_VERIFY_TOKEN"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.secrets["dukaanmitra-whatsapp-verify-token"].secret_id
            version = "latest"
          }
        }
      }

      startup_probe {
        http_get {
          path = "/health"
          port = 8080
        }
        initial_delay_seconds = 5
        timeout_seconds       = 5
        period_seconds        = 10
        failure_threshold     = 5
      }

      liveness_probe {
        http_get {
          path = "/health"
          port = 8080
        }
        timeout_seconds   = 5
        period_seconds    = 30
        failure_threshold = 3
      }
    }
  }

  depends_on = [
    google_project_service.apis,
    google_secret_manager_secret_iam_member.core_engine_secrets,
  ]
}

# ------------------------------------------------------------------------------
# 6b. Cloud Run v2 Service: AI Services & MCP Gateway (FastAPI)
# ------------------------------------------------------------------------------
resource "google_cloud_run_v2_service" "ai_services" {
  name     = "dukaanmitra-ai-services"
  location = var.gcp_region
  ingress  = "INGRESS_TRAFFIC_ALL"
  labels   = local.common_labels

  template {
    service_account = google_service_account.ai_services_sa.email

    scaling {
      min_instance_count = var.ai_services_min_instances
      max_instance_count = var.ai_services_max_instances
    }

    vpc_access {
      connector = google_vpc_access_connector.serverless_connector.id
      egress    = "PRIVATE_RANGES_ONLY"
    }

    containers {
      image = "${var.artifact_registry_repo}/ai-services:${var.ai_services_image_tag}"

      ports {
        container_port = 8000
      }

      resources {
        limits = {
          cpu    = "2"
          memory = "2Gi"
        }
      }

      env {
        name  = "NODE_ENV"
        value = "production"
      }

      env {
        name  = "DUKAANMITRA_ENV"
        value = "production"
      }

      env {
        name  = "GCS_UPLOAD_BUCKET"
        value = google_storage_bucket.merchant_uploads.name
      }

      env {
        name = "DATABASE_URL"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.secrets["dukaanmitra-database-url"].secret_id
            version = "latest"
          }
        }
      }

      env {
        name = "REDIS_URL"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.secrets["dukaanmitra-redis-url"].secret_id
            version = "latest"
          }
        }
      }

      env {
        name = "APP_SECRET"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.secrets["dukaanmitra-app-secret"].secret_id
            version = "latest"
          }
        }
      }

      env {
        name = "MCP_GATEWAY_SECRET"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.secrets["dukaanmitra-mcp-gateway-secret"].secret_id
            version = "latest"
          }
        }
      }

      startup_probe {
        http_get {
          path = "/api/health"
          port = 8000
        }
        initial_delay_seconds = 5
        timeout_seconds       = 5
        period_seconds        = 10
        failure_threshold     = 5
      }

      liveness_probe {
        http_get {
          path = "/api/health"
          port = 8000
        }
        timeout_seconds   = 5
        period_seconds    = 30
        failure_threshold = 3
      }
    }
  }

  depends_on = [
    google_project_service.apis,
    google_secret_manager_secret_iam_member.ai_services_secrets,
  ]
}

# ------------------------------------------------------------------------------
# 6c. Cloud Run v2 Service: WhatsApp Gateway (Express + Redis Sessions)
# ------------------------------------------------------------------------------
resource "google_cloud_run_v2_service" "whatsapp_gateway" {
  name     = "dukaanmitra-whatsapp-gateway"
  location = var.gcp_region
  ingress  = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
  labels   = local.common_labels

  template {
    service_account = google_service_account.whatsapp_gateway_sa.email

    scaling {
      min_instance_count = var.whatsapp_gateway_min_instances
      max_instance_count = var.whatsapp_gateway_max_instances
    }

    vpc_access {
      connector = google_vpc_access_connector.serverless_connector.id
      egress    = "PRIVATE_RANGES_ONLY"
    }

    containers {
      image = "${var.artifact_registry_repo}/whatsapp-gateway:${var.whatsapp_gateway_image_tag}"

      ports {
        container_port = 2785
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
      }

      env {
        name  = "NODE_ENV"
        value = "production"
      }

      env {
        name  = "CORE_WEBHOOK_URL"
        value = "${google_cloud_run_v2_service.core_engine.uri}/whatsapp/openwa/webhook"
      }

      env {
        name = "REDIS_URL"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.secrets["dukaanmitra-redis-url"].secret_id
            version = "latest"
          }
        }
      }

      env {
        name = "GATEWAY_API_SECRET"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.secrets["dukaanmitra-gateway-api-secret"].secret_id
            version = "latest"
          }
        }
      }

      startup_probe {
        http_get {
          path = "/health"
          port = 2785
        }
        initial_delay_seconds = 5
        timeout_seconds       = 5
        period_seconds        = 10
        failure_threshold     = 5
      }

      liveness_probe {
        http_get {
          path = "/health"
          port = 2785
        }
        timeout_seconds   = 5
        period_seconds    = 30
        failure_threshold = 3
      }
    }
  }

  depends_on = [
    google_project_service.apis,
    google_secret_manager_secret_iam_member.whatsapp_gateway_secrets,
  ]
}
