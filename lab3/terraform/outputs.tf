output "ingest_url" {
  description = "Адреса для POST вимірювань"
  value       = "${aws_api_gateway_stage.v1.invoke_url}/measurements"
}

output "history_url_example" {
  description = "Приклад запиту історії датчика"
  value       = "${aws_api_gateway_stage.v1.invoke_url}/sensors/temp-lviv-01/history?limit=10"
}

output "api_key" {
  description = "API key для заголовка x-api-key"
  value       = aws_api_gateway_api_key.emulator.value
  sensitive   = true
}

output "queue_url" {
  description = "URL основної черги вимірювань"
  value       = aws_sqs_queue.measurements.url
}

output "db_cluster_arn" {
  description = "ARN кластера Aurora для aws rds-data"
  value       = aws_rds_cluster.main.arn
}

output "db_secret_arn" {
  description = "ARN секрету головного користувача Aurora в Secrets Manager"
  value       = local.db_secret_arn
}

output "db_name" {
  description = "Назва бази даних"
  value       = var.db_name
}

output "dlq_url" {
  description = "URL черги недоставлених повідомлень"
  value       = aws_sqs_queue.measurements_dlq.url
}
