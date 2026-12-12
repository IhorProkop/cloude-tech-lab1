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
