locals {
  functions_source_dir = "${path.module}/../functions/src"
  schema_sha256        = filesha256("${local.functions_source_dir}/migrate/schema.sql")
  lambda_runtime       = "nodejs24.x"
  lambda_architectures = ["arm64"]

  database_environment = {
    DB_CLUSTER_ARN = aws_rds_cluster.main.arn
    DB_SECRET_ARN  = local.db_secret_arn
    DB_NAME        = var.db_name
  }

  storage_environment = merge(local.database_environment, {
    RAW_TABLE_NAME = aws_dynamodb_table.raw_measurements.name
    CAMERA_BUCKET  = aws_s3_bucket.camera.id
  })

  function_names = {
    migrate   = "${var.project}-migrate"
    processor = "${var.project}-processor"
    history   = "${var.project}-history"
    uploads   = "${var.project}-upload-url"
  }
}

data "archive_file" "functions" {
  type        = "zip"
  source_dir  = local.functions_source_dir
  output_path = "${path.module}/build/functions.zip"
}

data "aws_iam_policy_document" "lambda_assume_role" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_cloudwatch_log_group" "functions" {
  for_each = local.function_names

  name              = "/aws/lambda/${each.value}"
  retention_in_days = var.log_retention_days
}

locals {
  data_api_actions_by_function = {
    migrate = ["rds-data:ExecuteStatement"]
    history = ["rds-data:ExecuteStatement"]
    processor = [
      "rds-data:BeginTransaction",
      "rds-data:BatchExecuteStatement",
      "rds-data:ExecuteStatement",
      "rds-data:CommitTransaction",
      "rds-data:RollbackTransaction",
    ]
  }
}

data "aws_iam_policy_document" "function_base" {
  for_each = local.data_api_actions_by_function

  statement {
    sid       = "DataApi"
    actions   = each.value
    resources = [aws_rds_cluster.main.arn]
  }

  statement {
    sid       = "DatabaseSecret"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [local.db_secret_arn]
  }

  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.functions[each.key].arn}:*"]
  }
}

resource "aws_iam_role" "migrate" {
  name               = "${local.function_names.migrate}-function"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume_role.json
}

resource "aws_iam_role_policy" "migrate" {
  name   = "migrate"
  role   = aws_iam_role.migrate.id
  policy = data.aws_iam_policy_document.function_base["migrate"].json
}

resource "aws_lambda_function" "migrate" {
  function_name    = local.function_names.migrate
  description      = "Створює схему measurements з schema.sql через Data API"
  role             = aws_iam_role.migrate.arn
  runtime          = local.lambda_runtime
  architectures    = local.lambda_architectures
  handler          = "migrate/index.handler"
  filename         = data.archive_file.functions.output_path
  source_code_hash = data.archive_file.functions.output_base64sha256
  timeout          = 60
  memory_size      = 256

  environment {
    variables = local.database_environment
  }

  depends_on = [aws_cloudwatch_log_group.functions, aws_iam_role_policy.migrate]
}

resource "aws_lambda_invocation" "migrate" {
  function_name = aws_lambda_function.migrate.function_name
  input         = jsonencode({ schema_sha256 = local.schema_sha256 })

  triggers = {
    schema_sha256 = local.schema_sha256
  }

  depends_on = [aws_rds_cluster_instance.main]
}

data "aws_iam_policy_document" "processor" {
  source_policy_documents = [data.aws_iam_policy_document.function_base["processor"].json]

  statement {
    sid       = "ConsumeMeasurements"
    actions   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
    resources = [aws_sqs_queue.measurements.arn]
  }

  statement {
    sid       = "WriteRawMeasurements"
    actions   = ["dynamodb:PutItem"]
    resources = [aws_dynamodb_table.raw_measurements.arn]
  }

  statement {
    sid       = "InspectCameraFrames"
    actions   = ["s3:GetObject"]
    resources = [local.camera_objects_arn]
  }

  statement {
    sid       = "DistinguishMissingCameraFrames"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.camera.arn]

    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["camera/*"]
    }
  }
}

resource "aws_iam_role" "processor" {
  name               = "${local.function_names.processor}-function"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume_role.json
}

resource "aws_iam_role_policy" "processor" {
  name   = "processor"
  role   = aws_iam_role.processor.id
  policy = data.aws_iam_policy_document.processor.json
}

resource "aws_lambda_function" "processor" {
  function_name    = local.function_names.processor
  description      = "Розбирає пачку з SQS, обробляє за sensor_type і записує в Aurora та DynamoDB"
  role             = aws_iam_role.processor.arn
  runtime          = local.lambda_runtime
  architectures    = local.lambda_architectures
  handler          = "processor/index.handler"
  filename         = data.archive_file.functions.output_path
  source_code_hash = data.archive_file.functions.output_base64sha256
  timeout          = 30
  memory_size      = 256

  environment {
    variables = local.storage_environment
  }

  depends_on = [aws_cloudwatch_log_group.functions, aws_iam_role_policy.processor]
}

resource "aws_lambda_event_source_mapping" "processor" {
  event_source_arn                   = aws_sqs_queue.measurements.arn
  function_name                      = aws_lambda_function.processor.arn
  batch_size                         = 10
  maximum_batching_window_in_seconds = 1
  function_response_types            = ["ReportBatchItemFailures"]

  scaling_config {
    maximum_concurrency = 5
  }
}

data "aws_iam_policy_document" "history" {
  source_policy_documents = [data.aws_iam_policy_document.function_base["history"].json]

  statement {
    sid       = "ReadRawMeasurements"
    actions   = ["dynamodb:Query"]
    resources = [aws_dynamodb_table.raw_measurements.arn]
  }

  statement {
    sid       = "SignCameraFrameDownloads"
    actions   = ["s3:GetObject"]
    resources = [local.camera_objects_arn]
  }
}

resource "aws_iam_role" "history" {
  name               = "${local.function_names.history}-function"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume_role.json
}

resource "aws_iam_role_policy" "history" {
  name   = "history"
  role   = aws_iam_role.history.id
  policy = data.aws_iam_policy_document.history.json
}

resource "aws_lambda_function" "history" {
  function_name    = local.function_names.history
  description      = "GET /sensors/{sensor_id}/history: історія вимірювань датчика з Aurora або DynamoDB"
  role             = aws_iam_role.history.arn
  runtime          = local.lambda_runtime
  architectures    = local.lambda_architectures
  handler          = "history/index.handler"
  filename         = data.archive_file.functions.output_path
  source_code_hash = data.archive_file.functions.output_base64sha256
  timeout          = 30
  memory_size      = 256

  environment {
    variables = local.storage_environment
  }

  depends_on = [aws_cloudwatch_log_group.functions, aws_iam_role_policy.history]
}

resource "aws_lambda_permission" "history_from_api_gateway" {
  statement_id  = "AllowApiGatewayInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.history.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_api_gateway_rest_api.main.execution_arn}/${aws_api_gateway_stage.v1.stage_name}/GET/sensors/*/history"
}

data "aws_iam_policy_document" "uploads" {
  statement {
    sid       = "SignCameraFrameUploads"
    actions   = ["s3:PutObject"]
    resources = [local.camera_objects_arn]
  }

  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.functions["uploads"].arn}:*"]
  }
}

resource "aws_iam_role" "uploads" {
  name               = "${local.function_names.uploads}-function"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume_role.json
}

resource "aws_iam_role_policy" "uploads" {
  name   = "upload-url"
  role   = aws_iam_role.uploads.id
  policy = data.aws_iam_policy_document.uploads.json
}

resource "aws_lambda_function" "uploads" {
  function_name    = local.function_names.uploads
  description      = "POST /uploads: підписаний URL для завантаження кадру камери в S3"
  role             = aws_iam_role.uploads.arn
  runtime          = local.lambda_runtime
  architectures    = local.lambda_architectures
  handler          = "uploads/index.handler"
  filename         = data.archive_file.functions.output_path
  source_code_hash = data.archive_file.functions.output_base64sha256
  timeout          = 10
  memory_size      = 256

  environment {
    variables = {
      CAMERA_BUCKET = aws_s3_bucket.camera.id
    }
  }

  depends_on = [aws_cloudwatch_log_group.functions, aws_iam_role_policy.uploads]
}

resource "aws_lambda_permission" "uploads_from_api_gateway" {
  statement_id  = "AllowApiGatewayInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.uploads.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_api_gateway_rest_api.main.execution_arn}/${aws_api_gateway_stage.v1.stage_name}/POST/uploads"
}