variable "gcp_project_id" {
  description = "Google Cloud Project ID"
  type        = string
  default     = "dukaanmitra-in"
}

variable "gcp_region" {
  description = "Single GCP region for all production services (Mumbai, India)"
  type        = string
  default     = "asia-south1"
}

variable "environment" {
  description = "Deployment environment label"
  type        = string
  default     = "production"
}

variable "artifact_registry_repo" {
  description = "Container image registry prefix for Cloud Run images"
  type        = string
  default     = "asia-south1-docker.pkg.dev/dukaanmitra-in/dukaanmitra"
}

variable "core_engine_image_tag" {
  description = "Container image tag for dukaanmitra-core-engine"
  type        = string
  default     = "latest"
}

variable "ai_services_image_tag" {
  description = "Container image tag for dukaanmitra-ai-services"
  type        = string
  default     = "latest"
}

variable "whatsapp_gateway_image_tag" {
  description = "Container image tag for dukaanmitra-whatsapp-gateway"
  type        = string
  default     = "latest"
}

variable "db_tier" {
  description = "Production-tier Cloud SQL PostgreSQL machine type"
  type        = string
  default     = "db-custom-2-7680"
}

variable "db_name" {
  description = "Primary PostgreSQL database name"
  type        = string
  default     = "dukaanmitra"
}

variable "db_user" {
  description = "Primary PostgreSQL application user"
  type        = string
  default     = "dukaanmitra_app"
}

variable "redis_memory_size_gb" {
  description = "Cloud Memorystore Redis capacity in GB"
  type        = number
  default     = 2
}

variable "core_engine_min_instances" {
  description = "Minimum warm instances for core-engine Cloud Run service"
  type        = number
  default     = 1
}

variable "core_engine_max_instances" {
  description = "Maximum autoscaled instances for core-engine Cloud Run service"
  type        = number
  default     = 20
}

variable "ai_services_min_instances" {
  description = "Minimum warm instances for ai-services Cloud Run service"
  type        = number
  default     = 1
}

variable "ai_services_max_instances" {
  description = "Maximum autoscaled instances for ai-services Cloud Run service"
  type        = number
  default     = 20
}

variable "whatsapp_gateway_min_instances" {
  description = "Minimum warm instances for whatsapp-gateway Cloud Run service"
  type        = number
  default     = 1
}

variable "whatsapp_gateway_max_instances" {
  description = "Maximum autoscaled instances for whatsapp-gateway Cloud Run service"
  type        = number
  default     = 10
}
