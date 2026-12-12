resource "aws_s3_bucket" "camera" {
  bucket        = "${var.project}-camera-${data.aws_caller_identity.current.account_id}"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "camera" {
  bucket                  = aws_s3_bucket.camera.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "camera" {
  bucket = aws_s3_bucket.camera.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "camera" {
  bucket = aws_s3_bucket.camera.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "camera" {
  bucket = aws_s3_bucket.camera.id

  rule {
    id     = "expire-camera-frames"
    status = "Enabled"

    filter {
      prefix = "camera/"
    }

    expiration {
      days = var.camera_frame_retention_days
    }
  }
}

locals {
  camera_objects_arn = "${aws_s3_bucket.camera.arn}/camera/*"
}
