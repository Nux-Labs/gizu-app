provider "aws" {
  alias               = "certificate"
  region              = "us-east-1"
  allowed_account_ids = [var.aws_account_id]
}

# An operator first publishes the certificate root's validation CNAME at the
# existing DNS provider (Squarespace). Routing brand.gizu.io is a separate step.
resource "aws_acm_certificate_validation" "brand" {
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

resource "aws_s3_bucket" "brand" {
  bucket        = "gizu-brand-${var.aws_account_id}"
  force_destroy = false
  lifecycle { prevent_destroy = true }
}

resource "aws_s3_bucket_public_access_block" "brand" {
  bucket                  = aws_s3_bucket.brand.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
resource "aws_s3_bucket_ownership_controls" "brand" {
  bucket = aws_s3_bucket.brand.id
  rule { object_ownership = "BucketOwnerEnforced" }
}
resource "aws_s3_bucket_versioning" "brand" {
  bucket = aws_s3_bucket.brand.id
  versioning_configuration { status = "Enabled" }
}
resource "aws_s3_bucket_server_side_encryption_configuration" "brand" {
  bucket = aws_s3_bucket.brand.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}
# Versioning keeps deleted/overwritten pages recoverable; trim old versions.
resource "aws_s3_bucket_lifecycle_configuration" "brand" {
  bucket = aws_s3_bucket.brand.id
  rule {
    id     = "noncurrent-site-versions"
    status = "Enabled"
    filter { prefix = "site/" }
    noncurrent_version_expiration {
      noncurrent_days           = 30
      newer_noncurrent_versions = 5
    }
  }
  depends_on = [aws_s3_bucket_versioning.brand]
}

resource "aws_cloudfront_origin_access_control" "brand" {
  name                              = "gizu-brand"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}
resource "aws_cloudfront_cache_policy" "brand" {
  name        = "gizu-brand-origin-cache-headers"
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
resource "aws_cloudfront_response_headers_policy" "brand" {
  name = "gizu-brand-security"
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

# The brand kit is one page at the root; any other extensionless path
# (including old gizu.io/brand style links) redirects there.
resource "aws_cloudfront_function" "root_redirect" {
  name    = "gizu-brand-root-redirect"
  runtime = "cloudfront-js-2.0"
  comment = "Redirect extensionless paths other than / to /"
  publish = true
  code    = file("${path.module}/root-redirect.js")
}

resource "aws_cloudfront_distribution" "brand" {
  enabled             = true
  is_ipv6_enabled     = true
  aliases             = ["brand.gizu.io"]
  default_root_object = "index.html"
  price_class         = "PriceClass_100"
  wait_for_deployment = true
  origin {
    origin_id                = "brand-s3"
    domain_name              = aws_s3_bucket.brand.bucket_regional_domain_name
    origin_path              = "/site"
    origin_access_control_id = aws_cloudfront_origin_access_control.brand.id
  }
  default_cache_behavior {
    target_origin_id           = "brand-s3"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    viewer_protocol_policy     = "redirect-to-https"
    compress                   = true
    cache_policy_id            = aws_cloudfront_cache_policy.brand.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.brand.id
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.root_redirect.arn
    }
  }
  # Without s3:ListBucket for CloudFront, a missing key comes back as 403.
  # Missing files (an old asset, a mistyped download) get a real 404 status.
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
    acm_certificate_arn      = aws_acm_certificate_validation.brand.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
  lifecycle { prevent_destroy = true }
}

resource "aws_s3_bucket_policy" "brand" {
  bucket = aws_s3_bucket.brand.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "CloudFrontReadSiteOnly", Effect = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }, Action = "s3:GetObject"
        Resource  = "${aws_s3_bucket.brand.arn}/site/*"
        Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.brand.arn } }
      },
      {
        Sid       = "DenyInsecureTransport", Effect = "Deny", Principal = "*", Action = "s3:*"
        Resource  = [aws_s3_bucket.brand.arn, "${aws_s3_bucket.brand.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      }
    ]
  })
  depends_on = [aws_s3_bucket_public_access_block.brand]
}

output "bucket" { value = aws_s3_bucket.brand.bucket }
output "distribution_id" { value = aws_cloudfront_distribution.brand.id }
output "cloudfront_domain" { value = aws_cloudfront_distribution.brand.domain_name }
output "deployment_role_arn" { value = aws_iam_role.deploy.arn }
