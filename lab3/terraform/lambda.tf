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

  function_names = {
    migrate   = "${var.project}-migrate"
    processor = "${var.project}-processor"
    history   = "${var.project}-history"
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

data "aws_iam_policy_document" "database_access" {
  statement {
    sid       = "DataApi"
    actions   = ["rds-data:ExecuteStatement", "rds-data:BatchExecuteStatement"]
    resources = [aws_rds_cluster.main.arn]
  }

  statement {
    sid       = "DatabaseSecret"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [local.db_secret_arn]
  }
}

resource "aws_iam_role" "migrate" {
  name               = "${local.function_names.migrate}-function"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume_role.json
}

resource "aws_iam_role_policy" "migrate" {
  name = "migrate"
  role = aws_iam_role.migrate.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat(
      jsondecode(data.aws_iam_policy_document.database_access.json).Statement,
      [{
        Sid      = "Logs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.functions["migrate"].arn}:*"
      }],
    )
  })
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
