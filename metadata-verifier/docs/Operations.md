# EVIDENTIAL metadata verifier operations

## Run and validate locally

Use Node.js 24 or newer. Run these checks from the Studio root. The verifier tests use controlled providers.

```powershell
npm ci
npm --prefix metadata-verifier ci
npm --prefix metadata-verifier run check
npm --prefix metadata-verifier test
npm --prefix metadata-verifier run build
npm test
```

Studio uses embedded TypeScript when `VERIFIER_URL` is unset or empty. Check the environment and any `.env.local` file Studio loads when switching from an earlier configuration. Start Studio with `npm start`, or use `docker compose up -d --build web` with Docker. For a clean Compose project, `docker compose ps` should show the web container. The `r-verifier` profile starts the optional R service.

Use `npm --prefix metadata-verifier start` to run the standalone Node adapter. It binds to loopback on port 8000 by default. Submit JSON to `POST http://127.0.0.1:8000/api/v1/verify-metadata`. A standalone request with a valid DOI uses live providers. Run the automated tests for controlled traffic. [API contract](API.md)

| Variable | Applies to | Purpose |
| --- | --- | --- |
| `VERIFIER_URL` | Studio | Explicit external verifier URL, such as a private R service. Empty selects embedded TypeScript. |
| `METADATA_VERIFIER_EMAIL` | Embedded, standalone, Lambda | Contact email for identified registry requests. Use an address authorised for this purpose because providers receive it. |
| `OPENALEX_API_KEY` | Embedded, standalone, Lambda | Optional OpenAlex credential. Keep it in trusted environment configuration. |
| `VERIFIER_PORT` | Standalone | Local listener port, default 8000. |
| `METADATA_VERIFIER_TOKEN` | Standalone | Optional bearer token, at least 32 visible ASCII characters. The local client supplies it in the `Authorization` header. |

The Studio external HTTP branch supports a private service reachable by URL. Its current request sends JSON without a bearer credential or AWS signature. Deploy the provided standalone adapter on loopback. Use the Lambda adapter and AWS authentication for an externally callable hosted verifier.

## Prepare an authorised AWS Lambda release

1. Confirm the AWS account, Region, calling identity, budget, and release approval. Build the tested version using the local commands above. Record the source revision and artefact SHA-256 for staging and rollback.
2. Archive the contents of `metadata-verifier/dist` at the root of the ZIP. The handler is `lambda.handler` in `lambda.mjs`. The package includes emitted JavaScript and the module manifest. The verifier has no runtime npm dependencies.
3. Use an on-demand Lambda Event Function with runtime `nodejs24.x`, architecture `x86_64`, initial memory 256 MB, timeout 115 seconds, and reserved concurrency of one. Select the default Lambda-managed network for public provider HTTPS access. Give the function a scoped log-writing execution role. Set the provider email and optional API key through the function environment. [Lambda runtimes](https://docs.aws.amazon.com/lambda/latest/dg/lambda-runtimes.html) · [Internet access](https://docs.aws.amazon.com/lambda/latest/dg/configuration-vpc-internet.html) · [Reserved concurrency](https://docs.aws.amazon.com/lambda/latest/dg/configuration-concurrency.html)
4. Publish a version and create a staging alias with a buffered Function URL using `AWS_IAM`. Grant the staging caller `lambda:InvokeFunctionUrl` and `lambda:InvokeFunction` for that function alias. Scope ordinary invoke permission to Function URL calls with `lambda:InvokedViaFunctionUrl`. Cross-account use also requires an appropriate resource policy. Leave CORS unset for server-to-server calls. [Function URL access](https://docs.aws.amazon.com/lambda/latest/dg/urls-auth.html)
5. Use a server-side caller that signs the exact POST body and route with AWS Signature Version 4. Prefer short-lived role credentials. The adapter checks the IAM authorizer context of the Function URL event. Studio's plain `VERIFIER_URL` client requires a signing integration or an authorised signing intermediary before connecting it to this URL. Track that dependency as a release gate. [Function URL invocation](https://docs.aws.amazon.com/lambda/latest/dg/urls-invocation.html)
6. Verify signed success and unsigned or unauthorised rejection in staging. Run a controlled case from the shipped fixtures, then run representative live DOI cases from the approved test list. Check cold and warm batches, provider throttling, the 60-row and 256-KiB boundaries, deadline handling, p95 latency, duration, memory, and response size. Studio allows up to 120 seconds for the external request. Leave margin for the 110-second internal deadline, network and response handling.
7. Confirm Step A stays gated from drafting and Step B stays gated from references in the staging Studio flow. Inspect a deliberately downgraded record and a primary-source match. Start a canary only after the signed caller and runtime checks pass. Review latency, throttles, verification levels, and costs before widening traffic.

Set a short log retention period and monitor Lambda duration, memory, concurrency, errors and throttles. Compare request counts and outbound lookup counts with the [cost assumptions](Hosting_Cost_Comparison.md). Keep role credentials, raw metadata and provider keys out of logs and deployment archives.

## Cost and service limits

| Control | Current behaviour |
| --- | --- |
| Inbound size | Up to 60 records and 256 KiB per request, with field length limits. Oversized input returns 413. |
| Upstream size | Reads at most 1 MiB from a provider metadata response. |
| Time budget | Three seconds per outbound attempt and 110 seconds across processing one batch. A batch exceeding its deadline returns 504. |
| Request attempt cap | One DOI.org HEAD plus a fallback GET. Each registry permits at most two attempts for network errors, timeouts or 429. A 60-record batch has a hard budget of 480 outbound attempts. |
| Throttling | Two concurrent verification batches per instance and eight distinct DOI groups processed per batch. A busy verifier returns 429 with `Retry-After: 5`. Provider calls share per-instance rate gates. |
| Provider request spacing | DOI.org and OpenAlex 200 ms. Crossref 125 ms with contact email or 250 ms without. DataCite 500 ms with email or 650 ms without. Simultaneous provider requests are capped at three for DOI.org, three or one for Crossref, and two each for DataCite and OpenAlex. |
| Provider backoff | A provider 429 applies a pause based on `Retry-After` or a bounded fallback. If the remaining cooldown exceeds two seconds, the service reports rate limitation instead of waiting on that lookup. |
| Duplicate DOIs | One lookup per normalised DOI per batch. Each input row preserves its own classification and response position. |
| Warm cache | Up to 256 entries for 15 minutes per process. The service caches DOI-bound primary metadata after a lookup without transient provider failures. It scores each candidate separately and refreshes expired metadata. |
| Audit data | Registry provenance and provider outcomes appear in verification records. Service logs contain method, HTTP status, record count, outbound count and elapsed time. |

The cold-cache worst case can reach the deadline before it reaches the outbound cap. Submit smaller batches after repeated 504 responses. Keep the existing approval step after successful verification. Review aggregate provider use before raising reserved concurrency because rate gates apply to one instance and Studio discovery also uses Crossref. [Crossref access](https://www.crossref.org/documentation/retrieve-metadata/rest-api/access-and-authentication/) · [DataCite rate limits](https://support.datacite.org/docs/rate-limit)

## Roll back

Use rollback for a verified service incident after checking whether the previous TypeScript package or embedded deployment addresses it. Capture the failing request category, safe error code and current package checksum. Retain the database volume and existing user approvals.

### Local Docker Compose

From the Studio root, create a temporary override and start the R profile. This uses the preserved launcher in `r-service` and the existing Compose project and data volume.

```powershell
@'
services:
  web:
    environment:
      VERIFIER_URL: "http://verifier:8000/api/v1/verify-metadata"
'@ | Set-Content -LiteralPath compose.r-rollback.yaml -Encoding utf8

docker compose -f compose.yaml -f compose.r-rollback.yaml --profile r-verifier up -d --build verifier
docker compose -f compose.yaml -f compose.r-rollback.yaml --profile r-verifier up -d --no-deps --force-recreate web
docker compose -f compose.yaml -f compose.r-rollback.yaml --profile r-verifier ps
```

Check the verifier logs for listener readiness and use a fresh Studio test job to confirm Step A completes and drafting still awaits approval. Keep the same Compose project and named volume. If you test without Docker, run `Rscript run_revised.R` from `r-service`, set Studio's `VERIFIER_URL` to `http://127.0.0.1:8000/api/v1/verify-metadata`, and restart Studio.

To return to embedded TypeScript, drop the temporary override and clear any saved external URL setting before recreating web from `compose.yaml`. Stop the optional R service after checking a fresh verification job.

```powershell
docker compose -f compose.yaml up -d --no-deps --force-recreate web
docker compose -f compose.yaml --profile r-verifier stop verifier
```

### Authorised hosted deployment

First move the approved Lambda alias back to the last verified version, or restore the previous server-side verifier configuration or release. Re-run signed readiness, representative verification and both approval transitions. If an authorised emergency needs the original R service, restore a trusted private endpoint and use the local R baseline to test compatibility. R returns more permissive results for some titles and metadata conflicts. Require current-policy review for affected records before using them in Step B.

Saved results reflect the verifier that produced them. Re-check material cases with a new job or the application's existing retry path where available. Track the affected records and keep their earlier audit history. [Migration checklist](Migration_Checklist.md) · [Risk register](Risk_Register.md)
