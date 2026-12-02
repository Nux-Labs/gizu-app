# Docs site AWS deployment

Hosts `docs-site/` (Docusaurus) at **https://docs.gizu.io** with the same pattern as the
[landing deployment](../landing/README.md): a private S3 bucket, CloudFront with origin
access control, an ACM certificate and a GitHub OIDC role for releases. DNS stays at
Squarespace; only one CNAME for `docs` (plus the ACM validation CNAME) is added there.

| Root                | Resources                                                                                                                              | State key                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `infra/certificate` | ACM certificate for `docs.gizu.io` in `us-east-1`                                                                                      | `docs-certificate/terraform.tfstate` |
| `infra/site`        | Private Frankfurt bucket `gizu-docs-<account>`, CloudFront + OAC, clean-URL function, cache/security policies, `gizu-docs-deploy` role | `docs-site/terraform.tfstate`        |

Both roots use the **existing landing state bucket** and its operator backend file
(`deploy/landing/infra/operator.backend.hcl`), under their own keys.

:::warning Don't apply the landing bootstrap root
The live landing site is served from that same bucket's `site/` prefix, and its CloudFront
read grant was added to the bucket policy outside OpenTofu. Applying
`deploy/landing/infra/bootstrap` as committed would remove that grant and take gizu.io down.
Reconcile the bootstrap code with the live policy first.
:::

## How it differs from the landing

- **Clean URLs.** Docusaurus writes every page as `<route>/index.html`. A CloudFront
  Function (`infra/site/index-rewrite.js`) maps `/route` and `/route/` to that file.
- **Real 404s.** Missing keys (403/404 from S3) return the site's own `/404.html` with a
  404 status.
- **Simpler releases.** There are no passkey association files here, so a release is an
  `aws s3 sync` of `site/` plus an invalidation (`publish.sh`). Hashed `assets/` are kept
  across releases; removed pages are deleted, and bucket versioning keeps them for 30 days.
  The deploy role can only touch `site/*` and invalidate this distribution.

## First-time setup

Requires OpenTofu ≥ 1.11, a reviewed short-lived operator AWS session (`aws login`, then
check `aws sts get-caller-identity`) and the landing `operator.backend.hcl`.

```sh
umask 077
# 1. Certificate
cp deploy/docs/infra/certificate/terraform.tfvars.example deploy/docs/infra/certificate/terraform.tfvars
tofu -chdir=deploy/docs/infra/certificate init -input=false -lockfile=readonly -backend-config=../../../landing/infra/operator.backend.hcl
tofu -chdir=deploy/docs/infra/certificate plan -out=certificate.tfplan  # review
tofu -chdir=deploy/docs/infra/certificate apply certificate.tfplan
tofu -chdir=deploy/docs/infra/certificate output dns_validation_records
```

Add the returned validation CNAME in Squarespace (Domains → gizu.io → DNS). Leave it in
place for renewals. Wait until the certificate is `ISSUED`:

```sh
aws acm describe-certificate --region us-east-1 --certificate-arn "$(tofu -chdir=deploy/docs/infra/certificate output -raw certificate_arn)" --query Certificate.Status
```

```sh
# 2. Site
cp deploy/docs/infra/site/terraform.tfvars.example deploy/docs/infra/site/terraform.tfvars
# Set account, owner, the issued certificate ARN and the existing GitHub OIDC provider ARN.
gh api repos/Nux-Labs/gizu-app/actions/oidc/customization/sub   # recheck the subject
tofu -chdir=deploy/docs/infra/site init -input=false -lockfile=readonly -backend-config=../../../landing/infra/operator.backend.hcl
tofu -chdir=deploy/docs/infra/site plan -out=site.tfplan        # review
tofu -chdir=deploy/docs/infra/site apply site.tfplan
tofu -chdir=deploy/docs/infra/site output
```

```sh
# 3. First publish, to the CloudFront hostname
npm --prefix docs-site ci && npm --prefix docs-site run build
export DOCS_BUCKET=… DOCS_DISTRIBUTION_ID=… DOCS_CLOUDFRONT_DOMAIN=d….cloudfront.net
deploy/docs/publish.sh docs-site/build
```

Check `https://d….cloudfront.net` in a browser. Then route the hostname:

4. In Squarespace add **CNAME `docs` → `d….cloudfront.net`**. This doesn't touch the apex,
   `www` or DNSSEC.
5. Verify `https://docs.gizu.io`, a deep link such as `/transaction-flows` and a missing
   page (404).

## Automatic releases

Set these repository variables from the site outputs, then merges to `main` that touch
`docs-site/**` publish automatically (`.github/workflows/docs-aws.yml`). PRs only build.

| Variable                 | Value                                            |
| ------------------------ | ------------------------------------------------ |
| `DOCS_AWS_ACCOUNT_ID`    | AWS account ID                                   |
| `DOCS_DEPLOY_ROLE_ARN`   | `deployment_role_arn` output                     |
| `DOCS_BUCKET`            | `bucket` output                                  |
| `DOCS_DISTRIBUTION_ID`   | `distribution_id` output                         |
| `DOCS_CLOUDFRONT_DOMAIN` | `cloudfront_domain` output                       |
| `DOCS_DEPLOY_ENABLED`    | `true` once the first manual publish is verified |

To roll back, re-run **Docs AWS** on an earlier commit (`workflow_dispatch`) or restore
previous object versions under `site/`.

## Cost

One standard CloudFront distribution (`PriceClass_100`), one small S3 bucket and one
CloudFront Function. For docs traffic this sits within CloudFront's free tier or a few
dollars a month; review it against the account budget before applying.

## Verification

```sh
for root in certificate site; do
  (cd deploy/docs/infra/$root && tofu fmt -check -recursive && tofu init -backend=false -input=false -lockfile=readonly && tofu validate && tofu test)
done
```
