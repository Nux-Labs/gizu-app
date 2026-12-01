mock_provider "aws" {}
variables {
  aws_account_id = "123456789012"
  owner          = "test-operators"
}
run "docs_hostname_only" {
  command = plan
  assert {
    condition     = aws_acm_certificate.docs.domain_name == "docs.gizu.io" && length(aws_acm_certificate.docs.subject_alternative_names) == 0 && aws_acm_certificate.docs.validation_method == "DNS"
    error_message = "The certificate covers docs.gizu.io only and validates through DNS."
  }
}
run "reject_missing_owner" {
  command = plan
  variables { owner = " " }
  expect_failures = [var.owner]
}
