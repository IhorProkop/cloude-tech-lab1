locals {
  scalar_sensor_types      = ["temperature", "humidity", "illuminance"]
  sensor_types             = concat(local.scalar_sensor_types, ["camera"])
  measured_at_pattern      = "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,6})?Z$"
  sqs_send_message_request = <<-EOT
    {"QueueUrl": "${aws_sqs_queue.measurements.url}", "MessageBody": "$util.escapeJavaScript($input.body).replaceAll("\\'", "'")"}
  EOT
}

data "aws_caller_identity" "current" {}

resource "aws_api_gateway_rest_api" "main" {
  name        = "${var.project}-api"
  description = "Приймання вимірювань датчиків і читання історії"

  endpoint_configuration {
    types = ["REGIONAL"]
  }
}

resource "aws_api_gateway_resource" "measurements" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_rest_api.main.root_resource_id
  path_part   = "measurements"
}

resource "aws_api_gateway_model" "measurement" {
  rest_api_id  = aws_api_gateway_rest_api.main.id
  name         = "Measurement"
  content_type = "application/json"

  schema = jsonencode({
    "$schema"            = "http://json-schema.org/draft-04/schema#"
    title                = "Measurement"
    type                 = "object"
    additionalProperties = false
    required             = ["sensor_id", "sensor_type", "value", "unit", "location", "measured_at"]
    properties = {
      sensor_id   = { type = "string", minLength = 1, maxLength = 64 }
      sensor_type = { type = "string", enum = local.sensor_types }
      value       = { type = "number" }
      unit        = { type = "string", minLength = 1, maxLength = 16 }
      location = {
        type                 = "object"
        additionalProperties = false
        required             = ["lat", "lon"]
        properties = {
          lat = { type = "number", minimum = -90, maximum = 90 }
          lon = { type = "number", minimum = -180, maximum = 180 }
        }
      }
      measured_at = { type = "string", pattern = local.measured_at_pattern }
      object_key  = { type = "string", pattern = "^camera/", maxLength = 512 }
    }
    oneOf = [
      {
        properties = { sensor_type = { enum = ["camera"] } }
        required   = ["object_key"]
      },
      {
        properties = { sensor_type = { enum = local.scalar_sensor_types } }
        not        = { required = ["object_key"] }
      },
    ]
  })
}

resource "aws_api_gateway_request_validator" "body" {
  rest_api_id                 = aws_api_gateway_rest_api.main.id
  name                        = "validate-body"
  validate_request_body       = true
  validate_request_parameters = false
}

resource "aws_api_gateway_method" "post_measurements" {
  rest_api_id          = aws_api_gateway_rest_api.main.id
  resource_id          = aws_api_gateway_resource.measurements.id
  http_method          = "POST"
  authorization        = "NONE"
  api_key_required     = true
  request_validator_id = aws_api_gateway_request_validator.body.id

  request_models = {
    "application/json" = aws_api_gateway_model.measurement.name
  }
}

resource "aws_iam_role" "api_gateway_sqs" {
  name = "${var.project}-apigw-sqs"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "apigateway.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "api_gateway_send_measurements" {
  name = "send-measurements"
  role = aws_iam_role.api_gateway_sqs.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "sqs:SendMessage"
      Resource = aws_sqs_queue.measurements.arn
    }]
  })
}

resource "aws_api_gateway_integration" "post_measurements" {
  rest_api_id             = aws_api_gateway_rest_api.main.id
  resource_id             = aws_api_gateway_resource.measurements.id
  http_method             = aws_api_gateway_method.post_measurements.http_method
  type                    = "AWS"
  integration_http_method = "POST"
  uri                     = "arn:aws:apigateway:${var.region}:sqs:path/${data.aws_caller_identity.current.account_id}/${aws_sqs_queue.measurements.name}"
  credentials             = aws_iam_role.api_gateway_sqs.arn
  passthrough_behavior    = "NEVER"

  request_parameters = {
    "integration.request.header.Content-Type" = "'application/x-amz-json-1.0'"
    "integration.request.header.X-Amz-Target" = "'AmazonSQS.SendMessage'"
  }

  request_templates = {
    "application/json" = local.sqs_send_message_request
  }
}

resource "aws_api_gateway_method_response" "post_measurements_accepted" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  resource_id = aws_api_gateway_resource.measurements.id
  http_method = aws_api_gateway_method.post_measurements.http_method
  status_code = "202"

  response_models = {
    "application/json" = "Empty"
  }
}

resource "aws_api_gateway_method_response" "post_measurements_failed" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  resource_id = aws_api_gateway_resource.measurements.id
  http_method = aws_api_gateway_method.post_measurements.http_method
  status_code = "500"

  response_models = {
    "application/json" = "Error"
  }
}

resource "aws_api_gateway_integration_response" "post_measurements_accepted" {
  rest_api_id       = aws_api_gateway_rest_api.main.id
  resource_id       = aws_api_gateway_resource.measurements.id
  http_method       = aws_api_gateway_method.post_measurements.http_method
  status_code       = aws_api_gateway_method_response.post_measurements_accepted.status_code
  selection_pattern = "2\\d{2}"

  response_templates = {
    "application/json" = "{\"messageId\": $input.json('$.MessageId')}"
  }

  depends_on = [aws_api_gateway_integration.post_measurements]
}

resource "aws_api_gateway_integration_response" "post_measurements_failed" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  resource_id = aws_api_gateway_resource.measurements.id
  http_method = aws_api_gateway_method.post_measurements.http_method
  status_code = aws_api_gateway_method_response.post_measurements_failed.status_code

  response_templates = {
    "application/json" = "{\"message\": \"Failed to enqueue measurement\"}"
  }

  depends_on = [aws_api_gateway_integration.post_measurements]
}

resource "aws_api_gateway_gateway_response" "bad_request_body" {
  rest_api_id   = aws_api_gateway_rest_api.main.id
  response_type = "BAD_REQUEST_BODY"
  status_code   = "400"

  response_templates = {
    "application/json" = "{\"message\": \"Invalid request body\", \"details\": \"$context.error.validationErrorString\"}"
  }
}

resource "aws_api_gateway_deployment" "main" {
  rest_api_id = aws_api_gateway_rest_api.main.id

  triggers = {
    redeployment = sha1(jsonencode([
      aws_api_gateway_resource.measurements,
      aws_api_gateway_model.measurement,
      aws_api_gateway_request_validator.body,
      aws_api_gateway_method.post_measurements,
      aws_api_gateway_integration.post_measurements,
      aws_api_gateway_method_response.post_measurements_accepted,
      aws_api_gateway_method_response.post_measurements_failed,
      aws_api_gateway_integration_response.post_measurements_accepted,
      aws_api_gateway_integration_response.post_measurements_failed,
      aws_api_gateway_gateway_response.bad_request_body,
      aws_api_gateway_resource.sensors,
      aws_api_gateway_resource.sensor,
      aws_api_gateway_resource.sensor_history,
      aws_api_gateway_method.get_sensor_history,
      aws_api_gateway_integration.get_sensor_history,
      aws_api_gateway_resource.uploads,
      aws_api_gateway_method.post_uploads,
      aws_api_gateway_integration.post_uploads,
    ]))
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_api_gateway_stage" "v1" {
  rest_api_id   = aws_api_gateway_rest_api.main.id
  deployment_id = aws_api_gateway_deployment.main.id
  stage_name    = "v1"
}

resource "aws_api_gateway_api_key" "emulator" {
  name = "${var.project}-emulator"
}

resource "aws_api_gateway_usage_plan" "emulator" {
  name = "${var.project}-emulator"

  api_stages {
    api_id = aws_api_gateway_rest_api.main.id
    stage  = aws_api_gateway_stage.v1.stage_name
  }

  throttle_settings {
    rate_limit  = var.ingest_rate_limit
    burst_limit = var.ingest_burst_limit
  }

  quota_settings {
    limit  = var.ingest_daily_quota
    period = "DAY"
  }
}

resource "aws_api_gateway_usage_plan_key" "emulator" {
  key_id        = aws_api_gateway_api_key.emulator.id
  key_type      = "API_KEY"
  usage_plan_id = aws_api_gateway_usage_plan.emulator.id
}

resource "aws_api_gateway_resource" "sensors" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_rest_api.main.root_resource_id
  path_part   = "sensors"
}

resource "aws_api_gateway_resource" "sensor" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.sensors.id
  path_part   = "{sensor_id}"
}

resource "aws_api_gateway_resource" "sensor_history" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_resource.sensor.id
  path_part   = "history"
}

resource "aws_api_gateway_method" "get_sensor_history" {
  rest_api_id      = aws_api_gateway_rest_api.main.id
  resource_id      = aws_api_gateway_resource.sensor_history.id
  http_method      = "GET"
  authorization    = "NONE"
  api_key_required = true

  request_parameters = {
    "method.request.path.sensor_id"    = true
    "method.request.querystring.from"  = false
    "method.request.querystring.to"    = false
    "method.request.querystring.limit" = false
  }
}

resource "aws_api_gateway_integration" "get_sensor_history" {
  rest_api_id             = aws_api_gateway_rest_api.main.id
  resource_id             = aws_api_gateway_resource.sensor_history.id
  http_method             = aws_api_gateway_method.get_sensor_history.http_method
  type                    = "AWS_PROXY"
  integration_http_method = "POST"
  uri                     = aws_lambda_function.history.invoke_arn
}
resource "aws_api_gateway_resource" "uploads" {
  rest_api_id = aws_api_gateway_rest_api.main.id
  parent_id   = aws_api_gateway_rest_api.main.root_resource_id
  path_part   = "uploads"
}

resource "aws_api_gateway_method" "post_uploads" {
  rest_api_id      = aws_api_gateway_rest_api.main.id
  resource_id      = aws_api_gateway_resource.uploads.id
  http_method      = "POST"
  authorization    = "NONE"
  api_key_required = true
}

resource "aws_api_gateway_integration" "post_uploads" {
  rest_api_id             = aws_api_gateway_rest_api.main.id
  resource_id             = aws_api_gateway_resource.uploads.id
  http_method             = aws_api_gateway_method.post_uploads.http_method
  type                    = "AWS_PROXY"
  integration_http_method = "POST"
  uri                     = aws_lambda_function.uploads.invoke_arn
}