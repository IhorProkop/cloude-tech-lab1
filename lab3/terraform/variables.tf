variable "region" {
  description = "AWS-регіон"
  type        = string
  default     = "eu-central-1"
}

variable "project" {
  description = "Назва проєкту, використовується в іменах ресурсів"
  type        = string
  default     = "cloude-tech-lab3"
}

variable "alert_email" {
  description = "Email для сповіщень CloudWatch alarm (задається в terraform.tfvars, не в git)"
  type        = string
}

variable "az_a" {
  description = "Перша зона доступності"
  type        = string
  default     = "eu-central-1a"
}

variable "az_b" {
  description = "Друга зона доступності"
  type        = string
  default     = "eu-central-1b"
}

variable "db_name" {
  description = "Назва бази даних в Aurora"
  type        = string
  default     = "telemetry"
}

variable "db_master_username" {
  description = "Ім'я головного користувача Aurora (пароль генерує і зберігає в Secrets Manager AWS)"
  type        = string
  default     = "telemetry_admin"
}

variable "db_engine_version" {
  description = "Версія aurora-postgresql з підтримкою 0 ACU і Data API"
  type        = string
  default     = "17.11"
}

variable "db_min_capacity" {
  description = "Мінімальна потужність Aurora Serverless v2 в ACU, 0 - автоматична пауза"
  type        = number
  default     = 0
}

variable "db_max_capacity" {
  description = "Максимальна потужність Aurora Serverless v2 в ACU"
  type        = number
  default     = 2
}

variable "db_seconds_until_auto_pause" {
  description = "Через скільки секунд без з'єднань база стає на паузу"
  type        = number
  default     = 3600
}

variable "camera_frame_retention_days" {
  description = "Через скільки днів lifecycle видаляє кадри камери з S3"
  type        = number
  default     = 7
}

variable "log_retention_days" {
  description = "Скільки днів зберігати журнали функцій"
  type        = number
  default     = 7
}

variable "queue_max_receive_count" {
  description = "Скільки разів повідомлення можна отримати з черги, перш ніж воно перейде в DLQ"
  type        = number
  default     = 3
}

variable "ingest_rate_limit" {
  description = "Usage plan: стала кількість запитів за секунду на один API key"
  type        = number
  default     = 200
}

variable "ingest_burst_limit" {
  description = "Usage plan: пікова кількість запитів (розмір bucket) на один API key"
  type        = number
  default     = 400
}

variable "ingest_daily_quota" {
  description = "Usage plan: максимум запитів на добу на один API key"
  type        = number
  default     = 500000
}
