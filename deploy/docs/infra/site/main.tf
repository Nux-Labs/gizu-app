provider "aws" {
  alias               = "certificate"
  region              = "us-east-1"
  allowed_account_ids = [var.aws_account_id]
}

# An operator first publishes the certificate root's validation CNAME at the
# existing DNS provider (Squarespace). Routing docs.gizu.io is a separate step.
resource "aws_acm_certificate_validation" "docs" {
  provider        = aws.certificate
  certificate_arn = var.certificate_arn
  timeouts { create = "10m" }
  lifecycle {
    precondition {
      condition     = startswith(var.certificate_arn, "arn:aws:acm:us-east-1:${var.aws_account_id}:certificate/")
      error_message = "The certificate must belong to the verified AWS account."
    }
  }
}

resource "aws_s3_bucket" "docs" {
  bucket        = "gizu-docs-${var.aws_account_id}"
  force_destroy = false
  lifecycle { prevent_destroy = true }
}

resource "aws_s3_bucket_public_access_block" "docs" {
  bucket                  = aws_s3_bucket.docs.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
resource "aws_s3_bucket_ownership_controls" "docs" {
  bucket = aws_s3_bucket.docs.id
  rule { object_ownership = "BucketOwnerEnforced" }
}
resource "aws_s3_bucket_versioning" "docs" {
  bucket = aws_s3_bucket.docs.id
  versioning_configuration { status = "Enabled" }
}
resource "aws_s3_bucket_server_side_encryption_configuration" "docs" {
  bucket = aws_s3_bucket.docs.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}
# Versioning keeps deleted/overwritten pages recoverable; trim old versions.
resource "aws_s3_bucket_lifecycle_configuration" "docs" {
  bucket = aws_s3_bucket.docs.id
  rule {
    id     = "noncurrent-site-versions"
    status = "Enabled"
    filter { prefix = "site/" }
    noncurrent_version_expiration {
      noncurrent_days           = 30
      newer_noncurrent_versions = 5
    }
  }
  depends_on = [aws_s3_bucket_versioning.docs]
}

resource "aws_cloudfront_origin_access_control" "docs" {
  name                              = "gizu-docs"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}
resource "aws_cloudfront_cache_policy" "docs" {
  name        = "gizu-docs-origin-cache-headers"
  min_ttl     = 0
  default_ttl = 60
  max_ttl     = 31536000
  parameters_in_cache_key_and_forwarded_to_origin {
    cookies_config { cookie_behavior = "none" }
    headers_config { header_behavior = "none" }
    query_strings_config { query_string_behavior = "none" }
    enable_accept_encoding_brotli = true
    enable_accept_encoding_gzip   = true
  }
}
resource "aws_cloudfront_response_headers_policy" "docs" {
  name = "gizu-docs-security"
  security_headers_config {
    content_type_options { override = true }
    frame_options {
      frame_option = "DENY"
      override     = true
    }
    referrer_policy {
      referrer_policy = "strict-origin-when-cross-origin"
      override        = true
    }
    strict_transport_security {
      access_control_max_age_sec = 31536000
      include_subdomains         = false
      override                   = true
    }
  }
}

# Docusaurus writes each page as <route>/index.html. S3 REST origins don't
# resolve directory indexes, so map clean URLs to their index file.
resource "aws_cloudfront_function" "index_rewrite" {
  name    = "gizu-docs-index-rewrite"
  runtime = "cloudfront-js-2.0"
  comment = "Map /route and /route/ to /route/index.html"
  publish = true
  code    = file("${path.module}/index-rewrite.js")
}

resource "aws_cloudfront_distribution" "docs" {
  enabled             = true
  is_ipv6_enabled     = true
  aliases             = ["docs.gizu.io"]
  default_root_object = "index.html"
  price_class         = "PriceClass_100"
  wait_for_deployment = true
  origin {
    origin_id                = "docs-s3"
    domain_name              = aws_s3_bucket.docs.bucket_regional_domain_name
    origin_path              = "/site"
    origin_access_control_id = aws_cloudfront_origin_access_control.docs.id
  }
  default_cache_behavior {
    target_origin_id           = "docs-s3"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    viewer_protocol_policy     = "redirect-to-https"
    compress                   = true
    cache_policy_id            = aws_cloudfront_cache_policy.docs.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.docs.id
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.index_rewrite.arn
    }
  }
  # Without s3:ListBucket for CloudFront, a missing key comes back as 403.
  # Both show Docusaurus' own 404 page with a real 404 status.
  custom_error_response {
    error_code            = 403
    response_code         = 404
    response_page_path    = "/404.html"
    error_caching_min_ttl = 10
  }
  custom_error_response {
    error_code            = 404
    response_code         = 404
    response_page_path    = "/404.html"
    error_caching_min_ttl = 10
  }
  restrictions {
    geo_restriction { restriction_type = "none" }
  }
  viewer_certificate {
    acm_certificate_arn      = aws_acm_certificate_validation.docs.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
  lifecycle { prevent_destroy = true }
}

resource "aws_s3_bucket_policy" "docs" {
  bucket = aws_s3_bucket.docs.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "CloudFrontReadSiteOnly", Effect = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }, Action = "s3:GetObject"
        Resource  = "${aws_s3_bucket.docs.arn}/site/*"
        Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.docs.arn } }
      },
      {
        Sid       = "DenyInsecureTransport", Effect = "Deny", Principal = "*", Action = "s3:*"
        Resource  = [aws_s3_bucket.docs.arn, "${aws_s3_bucket.docs.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      }
    ]
  })
  depends_on = [aws_s3_bucket_public_access_block.docs]
}

output "bucket" { value = aws_s3_bucket.docs.bucket }
output "distribution_id" { value = aws_cloudfront_distribution.docs.id }
output "cloudfront_domain" { value = aws_cloudfront_distribution.docs.domain_name }
output "deployment_role_arn" { value = aws_iam_role.deploy.arn }
