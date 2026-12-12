output "cloud_sql_private_ip" {
  description = "Private IP address of the Cloud SQL PostgreSQL instance"
  value       = google_sql_database_instance.dukaanmitra_postgres.private_ip_address
}

output "cloud_sql_connection_name" {
  description = "Cloud SQL connection name for asia-south1"
  value       = google_sql_database_instance.dukaanmitra_postgres.connection_name
}

output "memorystore_redis_host" {
  description = "Private IP host of Cloud Memorystore Redis instance"
  value       = google_redis_instance.dukaanmitra_redis.host
}

output "memorystore_redis_port" {
  description = "Port of Cloud Memorystore Redis instance"
  value       = google_redis_instance.dukaanmitra_redis.port
}

output "merchant_uploads_bucket" {
  description = "Private Cloud Storage bucket for per-tenant merchant uploads"
  value       = google_storage_bucket.merchant_uploads.name
}

output "core_engine_url" {
  description = "Cloud Run URL for dukaanmitra-core-engine"
  value       = google_cloud_run_v2_service.core_engine.uri
}

output "ai_services_url" {
  description = "Cloud Run URL for dukaanmitra-ai-services"
  value       = google_cloud_run_v2_service.ai_services.uri
}

output "whatsapp_gateway_url" {
  description = "Cloud Run URL for dukaanmitra-whatsapp-gateway"
  value       = google_cloud_run_v2_service.whatsapp_gateway.uri
}
