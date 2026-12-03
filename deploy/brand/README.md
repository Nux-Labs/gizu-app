# Brand kit AWS deployment

Hosts only the landing app's brand kit page (`landing/brand/index.html`,
`landing/src/components/BrandPage.tsx`) at **https://brand.gizu.io**, using the same
pattern as the [docs deployment](../docs/README.md): a private S3 bucket, CloudFront with
origin access control, an ACM certificate and a GitHub OIDC role for releases. DNS stays
at Squarespace; only a CNAME for `brand` (plus the ACM validation CNAME) is added there.

| Root                | Resources                                                                                                                     | State key                             |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `infra/certificate` | ACM certificate for `brand.gizu.io` in `us-east-1`                                                                            | `brand-certificate/terraform.tfstate` |
| `infra/site`        | Private Frankfurt bucket `gizu-brand-<account>`, CloudFront + OAC, root-redirect function, cache/security policies, `gizu-brand-deploy` role | `brand-site/terraform.tfstate`        |

Both roots use the **existing landing state bucket** and its operator backend file
(`deploy/landing/infra/operator.backend.hcl`, gitignored), under their own keys.

> **Don't apply the landing bootstrap root.** The live landing is served from that same
> bucket's `site/` prefix and its CloudFront grant was added outside OpenTofu; applying
> `deploy/landing/infra/bootstrap` as committed takes gizu.io down.

## How the site is built

`build.sh` runs the normal landing build, then copies into `deploy/brand/dist/` only what
the brand page needs: `dist/brand/index.html` as the root `index.html`, the `/assets/`
bundles it loads (followed through chunk imports), `/brand/*` logo files, `/fonts/` and
`/gizulogo.svg`. It fails if any root-relative URL in the bundles would not resolve.

- Any extensionless path other than `/` (for example an old `gizu.io/brand`-style
  `/brand` link) is 301-redirected to `/` by a CloudFront Function (`infra/site/root-redirect.js`).
- Missing files return a small `404.html` with a 404 status.
- "Home" / "FAQ" links on the page point to https://gizu.io; the landing footer's
  "Brand" link points to https://brand.gizu.io (live on gizu.io after its next release).

## First-time setup

Requires OpenTofu ≥ 1.11 and an operator AWS session. The local AWS profile's region is
misspelled, so export `AWS_REGION=eu-central-1`.

```sh
umask 077
export AWS_REGION=eu-central-1
# 1. Certificate
cp deploy/brand/infra/certificate/terraform.tfvars.example deploy/brand/infra/certificate/terraform.tfvars
tofu -chdir=deploy/brand/infra/certificate init -input=false -lockfile=readonly -backend-config=../../../landing/infra/operator.backend.hcl
tofu -chdir=deploy/brand/infra/certificate plan -out=certificate.tfplan  # review
tofu -chdir=deploy/brand/infra/certificate apply certificate.tfplan
tofu -chdir=deploy/brand/infra/certificate output dns_validation_records
```

Add the returned validation CNAME in Squarespace (Domains → gizu.io → DNS) and leave it
for renewals. Wait until the certificate is `ISSUED`:

```sh
aws acm describe-certificate --region us-east-1 --certificate-arn "$(tofu -chdir=deploy/brand/infra/certificate output -raw certificate_arn)" --query Certificate.Status
```

```sh
# 2. Site
cp deploy/brand/infra/site/terraform.tfvars.example deploy/brand/infra/site/terraform.tfvars
# Set account, owner, the issued certificate ARN and the existing GitHub OIDC provider ARN.
gh api repos/Nux-Labs/gizu-app/actions/oidc/customization/sub   # recheck the subject
tofu -chdir=deploy/brand/infra/site init -input=false -lockfile=readonly -backend-config=../../../landing/infra/operator.backend.hcl
tofu -chdir=deploy/brand/infra/site plan -out=site.tfplan        # review
tofu -chdir=deploy/brand/infra/site apply site.tfplan
tofu -chdir=deploy/brand/infra/site output
```

```sh
# 3. Build and publish, checked against the CloudFront hostname
npm --prefix landing ci
deploy/brand/build.sh
export BRAND_BUCKET=… BRAND_DISTRIBUTION_ID=… BRAND_CLOUDFRONT_DOMAIN=d….cloudfront.net
deploy/brand/publish.sh
```

4. In Squarespace add **CNAME `brand` → `d….cloudfront.net`**. This doesn't touch the
   apex, `www`, `docs` or DNSSEC.
5. Verify `https://brand.gizu.io`, a logo download and `https://brand.gizu.io/brand` (→ `/`).

## Releases

Re-run steps 3 (build + publish) after brand page changes. Hashed `assets/` are kept across
releases; removed files are deleted from `site/` and bucket versioning keeps them for 30
days. The `gizu-brand-deploy` role (main branch OIDC only) can touch just `site/*` and
invalidate this distribution, ready for a CI workflow if one is added later.

## Cost

One standard CloudFront distribution (`PriceClass_100`), one small S3 bucket and one
CloudFront Function — within the free tier or a few dollars a month at brand-page traffic.

## Verification

```sh
for root in certificate site; do
  (cd deploy/brand/infra/$root && tofu fmt -check -recursive && tofu init -backend=false -input=false -lockfile=readonly && tofu validate && tofu test)
done
```
