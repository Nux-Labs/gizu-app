mock_provider "aws" {}
variables {
  aws_account_id = "123456789012"
  owner          = "test-operators"
}
run "brand_hostname_only" {
  command = plan
  assert {
    condition     = aws_acm_certificate.brand.domain_name == "brand.gizu.io" && length(aws_acm_certificate.brand.subject_alternative_names) == 0 && aws_acm_certificate.brand.validation_method == "DNS"
    error_message = "The certificate covers brand.gizu.io only and validates through DNS."
  }
}
run "reject_missing_owner" {
  command = plan
  variables { owner = " " }
  expect_failures = [var.owner]
}
