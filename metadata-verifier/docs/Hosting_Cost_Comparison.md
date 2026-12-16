# Metadata verifier hosting cost comparison

Estimates reflect public prices checked through **24 November 2026**. Figures are USD per month, before taxes, for the verifier only. They exclude the existing SaaS, domain registration, deployment labour, LLM usage, and future integrations. Commercial plan minimums are included. Actual bills depend on region, plan, and other usage under the account.

## Workload assumptions

| Input | Estimate |
| --- | --- |
| Verification requests | 100, 1,000, or 10,000 per 30-day month |
| Submitted records per request | 10 on average, with up to 60 supported by the intended request envelope |
| In-batch duplicate DOI rate | 10%, leaving nine distinct DOI values in the average batch |
| Warm cache hit rate | 25% of distinct values, with a bounded process-local cache and a provisional 15-minute positive metadata expiry |
| Proxy calls per miss | One DOI.org HEAD plus a fallback GET on 20% of misses |
| Registry calls per miss | One Crossref lookup, DataCite on 12%, and OpenAlex on 5% |
| Registry retries | One extra attempt on 5% of registry calls, at most two attempts per provider |
| Duration | Four seconds of average wall time, 30 ms of active CPU time for platform billing comparisons |
| Runtime memory | 256 MB of Lambda memory, 2 GB on Vercel's standard machine |
| Transfer and logs | 1 KB sent per outbound request, 32 KB response per inbound verification, 2 KB of logs per inbound verification |

The fallback percentages, hit rate, processing time, and byte counts are planning assumptions. Check the actual cold-start rate, provider response distribution, and memory before adopting the estimate. Warm cache contents are ephemeral and do not change the evidence required for any classification.

An average request incurs `10 × (1 − 0.10) × (1 − 0.25) = 6.75` metadata misses. Each miss incurs `1 + 0.20 + (1 + 0.12 + 0.05) × 1.05 = 2.4285` outbound requests, for about `6.75 × 2.4285 = 16.39` outbound requests per inbound request. The conservative application ceiling is `60 × (2 proxy calls + 3 registries × 2 attempts) = 480` outbound attempts per request, subject to the 110-second deadline. It assumes all rows are distinct, the cache is cold, and all fallback and retry paths run.

## Estimated monthly bill

| Inbound verification requests | Estimated outbound provider requests | Lambda with available standard allowances | Lambda compute and requests without allowances | Cloudflare Workers Paid | Vercel Pro |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 0 | $0.00 | $0.00 | $5.00 | $20.00 |
| 100 | 1,639 | $0.00 | $0.00169 | $5.00 | $20.00 |
| 1,000 | 16,392 | $0.00 | $0.01687 | $5.00 | $20.00 |
| 10,000 | 163,924 | $0.00 | $0.16867 | $5.00 | $20.00 |

Previously retained logs can continue to incur storage usage in an idle month. AWS's gross column excludes transfer and logging. Their sensitivity is shown below. The Cloudflare and Vercel columns assume sufficient account-level included usage or credit and no paid add-ons or additional seats.

### AWS Lambda Event Functions

Use the on-demand x86 rate in US East (N. Virginia) of $0.0000166667 per GB-second and $0.20 per million requests. At 256 MB and four seconds per request, monthly usage is 100, 1,000, or 10,000 GB-seconds. The calculation before allowances is `requests × 0.25 GB × 4 s × $0.0000166667/GB-s + requests × $0.20/1,000,000`. Standard Lambda allowances provide 1 million requests and 400,000 GB-seconds per month. Usage from other functions can consume that capacity. [AWS Lambda pricing](https://aws.amazon.com/lambda/pricing/)

At 10,000 inbound requests, the model yields about 0.484 GB of combined internet data out and 0.020 GB of ingested logs. If the account has sufficient capacity under the 100 GB monthly AWS internet-data-out allowance and the CloudWatch Logs 5 GB allowance, their modeled incremental cost is $0. With those allowances exhausted, the modeled usage adds about $0.044 for outbound transfer at $0.09/GB and $0.010 for standard log ingestion at $0.50/GB, plus any retained storage and log-query charges. The AWS transfer allowance aggregates eligible usage across services and regions. Short retention and a consistent log budget keep the estimate measurable. No API Gateway, customer VPC, NAT, persistent cache, queue, or provisioned concurrency is included in this design. [AWS internet transfer rates](https://aws.amazon.com/ec2/pricing/on-demand/) · [CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/)

If all 10,000 calls consumed the full 110 seconds at 256 MB, Lambda compute would rise to 275,000 GB-seconds. The workload would cost about $4.59 for compute and invocations without allowances. The compute portion remains within a full 400,000 GB-second allowance. Doubling memory doubles the GB-seconds at the assumed duration. Measure runtime before proposing a memory increase or higher traffic ceiling.

### Cloudflare Workers

Workers Paid has a US$5 monthly account minimum, 10 million monthly requests and 30 million monthly CPU milliseconds included. Overages are $0.30 per million requests and $0.02 per million CPU milliseconds. At 30 CPU ms per inbound request, 10,000 requests consume about 300,000 CPU ms, within the included capacity. Workers do not bill wall time, bandwidth or outbound subrequests. At idle the account minimum still applies. Workers Free offers 100,000 requests a day but caps each invocation at 10 ms CPU and 50 external subrequests. The upper end of EVIDENTIAL's existing batch exceeds the subrequest cap before retries. HTTP-triggered Workers have no hard wall-time limit while the caller remains connected. [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)

### Vercel Pro with Fluid Compute

Vercel Pro has a $20 monthly platform fee with one deploying seat and $20 of included monthly usage credit. In Washington, D.C. (`iad1`), published Fluid Compute rates are $0.128 per active CPU hour and $0.0106 per GB-hour of provisioned memory. At 10,000 calls, four seconds of wall time, 30 ms active CPU and 2 GB memory, the estimate is 22.22 GB-hours and 0.0833 active CPU hours, about $0.246 gross. Pricing all 10,000 calls at the listed $0.60 per million invocations as a conservative ceiling adds $0.006. The model fits inside the account credit. Vercel bills provisioned memory while a Fluid Compute instance is in use, so instance sharing can change actual charges. Successful commercial use requires Pro or Enterprise under Vercel's commercial policy. [Vercel Pro](https://vercel.com/docs/plans/pro-plan) · [Fluid Compute rates](https://vercel.com/docs/functions/usage-and-pricing) · [Vercel pricing](https://vercel.com/pricing) · [Commercial policy](https://vercel.com/docs/limits/fair-use-guidelines)

## Provider usage and limits

| Provider | Pricing and rate assumptions |
| --- | --- |
| DOI.org | The model counts proxy resolution attempts and allows a bounded HEAD and optional GET. No paid proxy service is included. |
| Crossref | Use the public REST API with valid polite-pool identification. Published limits for DOI lookups are 10 per second and three concurrent in the polite pool, and five per second and one concurrent in the public pool. |
| DataCite | Identified requests allow 1,000 per five minutes per IP. Unidentified requests allow 500 per five minutes per IP. Identify the service and stay below the published limit. |
| OpenAlex | Singleton DOI lookups are free. The published per-second limits are 10 without a key and 30 with a free key or prepaid usage. The estimate assumes DOI singleton lookup, which has different pricing from list, search and full-text operations. |

[Crossref REST API access](https://www.crossref.org/documentation/retrieve-metadata/rest-api/access-and-authentication/) · [DataCite API limits](https://support.datacite.org/docs/rate-limit) · [OpenAlex singleton lookup](https://help.openalex.org/api/get-single-entities/) · [OpenAlex authentication and limits](https://help.openalex.org/api/authentication/)

Use provider-specific throttles, one bounded retry, a request deadline, and no paid metadata add-ons in the initial deployment. Provider quotas are operational limits even where requests cost nothing. At 10,000 inbound requests the average traffic model produces about 0.063 outbound requests per second across all providers, but bursts and simultaneous discovery calls can still reach a provider's limits. Verify request counts and rate-limit behavior during staging and revisit quotas before increasing reserved concurrency. No provider account or cloud resources were provisioned to produce these estimates.
