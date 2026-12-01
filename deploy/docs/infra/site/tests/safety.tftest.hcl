mock_provider "aws" {
  mock_resource "aws_cloudfront_function" {
    defaults = { arn = "arn:aws:cloudfront::123456789012:function/gizu-docs-index-rewrite" }
  }
}
mock_provider "aws" { alias = "certificate" }
variables {
  aws_account_id           = "123456789012"
  owner                    = "test-operators"
  certificate_arn          = "arn:aws:acm:us-east-1:123456789012:certificate/example"
  github_oidc_provider_arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
  github_oidc_subject      = "repo:Nux-Labs@345999852/gizu-app@1381183565:ref:refs/heads/main"
}
run "private_static_site" {
  command = plan
  assert {
    condition     = aws_s3_bucket_public_access_block.docs.block_public_acls && aws_s3_bucket_public_access_block.docs.block_public_policy && aws_s3_bucket_public_access_block.docs.ignore_public_acls && aws_s3_bucket_public_access_block.docs.restrict_public_buckets
    error_message = "All bucket public-access protections must remain enabled."
  }
  assert {
    condition     = toset(aws_cloudfront_distribution.docs.aliases) == toset(["docs.gizu.io"]) && aws_cloudfront_distribution.docs.default_root_object == "index.html"
    error_message = "Serve docs.gizu.io only, with index.html at the root."
  }
  assert {
    condition     = aws_cloudfront_distribution.docs.default_cache_behavior[0].viewer_protocol_policy == "redirect-to-https" && aws_cloudfront_cache_policy.docs.min_ttl == 0
    error_message = "Require HTTPS and honor origin cache headers."
  }
  assert {
    condition     = aws_cloudfront_origin_access_control.docs.signing_behavior == "always" && one(aws_cloudfront_distribution.docs.origin).origin_path == "/site"
    error_message = "Only the live site prefix may be served through signed origin access."
  }
  assert {
    condition     = alltrue([for response in aws_cloudfront_distribution.docs.custom_error_response : response.response_code == 404 && response.response_page_path == "/404.html"])
    error_message = "Missing pages return the docs 404 page with a 404 status."
  }
  assert {
    condition     = one(aws_cloudfront_distribution.docs.default_cache_behavior[0].function_association).event_type == "viewer-request"
    error_message = "Clean URLs must be rewritten to their index.html on viewer request."
  }
}
run "reject_wrong_certificate_region" {
  command = plan
  variables { certificate_arn = "arn:aws:acm:eu-central-1:123456789012:certificate/example" }
  expect_failures = [var.certificate_arn]
}
run "reject_pull_request_credentials" {
  command = plan
  variables { github_oidc_subject = "repo:Nux-Labs/gizu-app:pull_request" }
  expect_failures = [var.github_oidc_subject]
}
run "reject_other_repository_credentials" {
  command = plan
  variables { github_oidc_subject = "repo:another/repository:ref:refs/heads/main" }
  expect_failures = [var.github_oidc_subject]
}
run "reject_foreign_certificate" {
  command = plan
  variables { certificate_arn = "arn:aws:acm:us-east-1:999999999999:certificate/example" }
  expect_failures = [aws_acm_certificate_validation.docs]
}
run "reject_foreign_oidc_provider" {
  command = plan
  variables { github_oidc_provider_arn = "arn:aws:iam::999999999999:oidc-provider/token.actions.githubusercontent.com" }
  expect_failures = [aws_iam_role.deploy]
}
