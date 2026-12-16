# ADR 001 — Host the EVIDENTIAL metadata verifier on AWS Lambda

**Status** Proposed for a separately authorised release  
**Decision date** 24 November 2026  
**Decision owner** EVIDENTIAL project owner

## Context

The original R Plumber service exposes `POST /api/v1/verify-metadata`. The current Studio server can submit up to 60 candidate records in one request and waits up to 120 seconds. Its separate workflow approves Step A sources before writing the Step B review, then requires review approval before generating Step C references. The verifier supplies bibliographic evidence to those gates. The standalone application is a Node.js HTTP server, so a Next.js migration has no existing integration benefit.

The replacement needs a bounded synchronous batch, public HTTPS access to four scholarly providers, private caller authentication, and low idle cost. Reuse the portable TypeScript implementation locally and for hosting. Preserve the original R implementation as the rollback target.

## Decision

Use an on-demand **AWS Lambda Event Function** with the `nodejs24.x` runtime, `x86_64`, and an initial **256 MB** allocation in `us-east-1`. Package the compiled TypeScript and its function adapter as a ZIP. Keep the function outside a customer-managed VPC so its default network can reach DOI.org, Crossref, DataCite, and OpenAlex. Use on-demand execution with reserved concurrency set during the release review. [AWS runtimes](https://docs.aws.amazon.com/lambda/latest/dg/lambda-runtimes.html) · [Lambda internet access](https://docs.aws.amazon.com/lambda/latest/dg/configuration-vpc-internet.html) · [Reserved concurrency](https://docs.aws.amazon.com/lambda/latest/dg/configuration-concurrency.html)

Use a Function URL with `AWS_IAM` and a server-side SigV4 caller to retain the existing HTTP interface. Validate the signed caller against the chosen account and alias during staging. Grant both `lambda:InvokeFunctionUrl` and `lambda:InvokeFunction` for the specific function or alias. Studio's existing external HTTP client needs a signing integration before the hosted route can be used. A direct SDK integration would require a separate handler contract. [Function URL authorization](https://docs.aws.amazon.com/lambda/latest/dg/urls-auth.html) · [Function URL invocation](https://docs.aws.amazon.com/lambda/latest/dg/urls-invocation.html)

Set a 110-second verification deadline inside the service and an initial Lambda timeout of 115 seconds, leaving time for request overhead under Studio's 120-second caller deadline. Retain a maximum of 60 rows, two attempts per registry, and 480 total outbound attempts as the worst-case budget. The DOI proxy can use HEAD and a fallback GET. Make the cache bounded and process-local, with a provisional positive metadata expiry of 15 minutes. Measure the chosen settings with short batches, a 60-record batch, and provider timeouts before release.

AWS announced a 1,800-second maximum for on-demand Event Functions on 19 November 2026. The synchronous payload limit is 6 MB each for requests and responses. Studio's smaller limits govern this deployment. The Function URL supplies the HTTPS entry point. API Gateway HTTP API integrations time out after 30 seconds. [AWS timeout announcement](https://aws.amazon.com/about-aws/whats-new/2026/11/aws-lambda-30-minute-ondemand-event-functions/) · [AWS quotas](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html) · [AWS integration comparison](https://docs.aws.amazon.com/lambda/latest/dg/lambda-services.html)

## Alternatives

| Option | Fit and operational trade-off | Monthly base cost |
| --- | --- | ---: |
| AWS Lambda Event Functions | Preserves the synchronous batch. An IAM-protected caller and a thin adapter are required. Reserve concurrency to limit bursts. | US$0 at idle |
| Cloudflare Workers Free | The 50 external subrequests per invocation cannot cover even one cold 60-record batch that uses both DOI.org and Crossref. Its 10 ms CPU budget also needs benchmarking. | US$0 |
| Cloudflare Workers Paid | The 10,000 default subrequests and six concurrent connections awaiting response headers support a single bounded batch. The Fetch adapter and I/O cancellation need Workers-specific validation. | US$5 |
| Next.js route on Vercel Pro | Fluid Compute's 800-second generally available maximum and 4.5 MB default body limits meet the target. A Next.js route would create new packaging and runtime work for this project. Commercial hosting requires an eligible paid plan. | US$20 |
| In-process Studio | The same TypeScript core can run within the Studio Node process for local testing or on suitable existing infrastructure. This saves a separate process and HTTP hop. CPU, provider rate limits, and resilience must share the main application's operating budget. | No separate verifier platform fee |

[Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [Vercel Functions limits](https://vercel.com/docs/functions/limitations) · [Vercel Pro](https://vercel.com/docs/plans/pro-plan) · [Vercel commercial policy](https://vercel.com/docs/limits/fair-use-guidelines)

## Operational consequences

- The verifier can scale to zero. Warm instances may reuse short-lived provider metadata entries. Cold runs must complete within the same service limits. Results and provenance continue to flow to Studio's existing records.
- Start with one reserved concurrent Lambda invocation and provider-specific in-function limits. Choose the actual per-provider limits with account-wide caller traffic in view, including Studio discovery and other clients. A single warm instance cannot enforce a provider quota across multiple deployments.
- Configure structured CloudWatch logs with short retention. Log operational metadata such as status, runtime and outbound counts. Keep provider keys, authentication headers, raw articles, and raw user payloads out of logs.
- The release has no demonstrated need for a new database, an always-on container, a queue, a NAT gateway, or provisioned concurrency. Revisit those dependencies if measured workloads require completion after client disconnection or a higher shared rate budget.
- Sustained dependence on a hosting plan exposes the project to quota, region and price changes. Keep a local adapter and R rollback route. [Cost comparison](Hosting_Cost_Comparison.md)

## Release verification

1. Confirm the package runs on the selected Lambda runtime and parses a buffered request and response through the selected authenticated adapter.
2. Confirm IAM denies an unsigned or unauthorised caller and accepts only the expected Studio identity. Verify provider authentication and public internet access in the selected region.
3. Measure cold and warm response times, memory, and provider requests. Include a 60-record batch and a test of throttling, timeouts, retries, and deadline cancellation.
4. Verify that the reviewed scholarly rules and all approval gates hold in the Studio integration. Keep the R rollback path available for the separately authorised release.

The cloud runtime, account allowances, IAM setup, and live provider latency have not been exercised as part of local implementation. Cloud suitability is conditional on these staging checks.
