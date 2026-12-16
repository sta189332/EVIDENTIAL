# EVIDENTIAL metadata verification migration test report

**Validation date** 24 November 2026  
**Scope** Local evaluation with controlled provider responses and an isolated Studio database.

## Evidence

| Evidence | Result |
| --- | --- |
| Original R Plumber HTTP route | Captured and reproduced 29 cases using the original verifier. SHA-256 `4af93ef0826b7cc57ee878180613c789cdbf6af4acbab4688368a99f5c1181e5`. |
| TypeScript verifier and Studio integration | 38 tests passed. This includes 29 R comparisons, security and budget tests, and a Studio job run with the embedded verifier. |
| Existing Studio regression suite | 16 tests passed, including the existing approval workflow and the external verifier route used for rollback. |
| Strict TypeScript check and build | Passed with the pinned compiler. The compiled JavaScript Lambda adapter accepted a synthetic IAM Function URL event and returned the expected HTTP 400 for the invalid input. |
| Standalone HTTP smoke | Passed for method rejection, a valid request with a blank DOI, and an oversized body. The listener ran on loopback without R. |

The [test README](../test/README.md) records how to rerun the original HTTP route. [Fixture inputs](../test/fixtures.json) and [R responses, call counts and runtime versions](../test/r-baseline.json) are included. The TypeScript comparison uses the same fixtures. Its tests compare decisions for equivalent cases and assert explicit outcomes for the differences below. The R harness replaces the outbound HTTP transport and sleeps with test doubles. Recorded timings therefore describe the local test harness. Provider availability, throttling in the selected cloud region, and production latency remain unverified.

## Required functional coverage

| Plan case | Controlled result |
| --- | --- |
| Valid DOI and all five elements | Both fully verify the primary record. |
| Mismatched title | Both reject the record and make it ineligible for Step B. |
| DOI-title identity with incomplete metadata | Both retain DOI-title or partial evidence when required fields are missing. |
| Incorrect author, venue or year | R can report partial verification. The TypeScript verifier rejects the explicit conflict, as approved. |
| Primary registry match after DOI.org failure | Both recognise registry DOI existence while reporting the failed proxy check separately. DataCite fallback is exercised. |
| DOI resolves and registries lack metadata | Both return `doi_exists_only`. |
| Missing DOI | Blank DOI gives an unverified row. A missing mandatory DOI column gives HTTP 400. |
| Malformed JSON and empty batch | Original Plumber parsing returned HTTP 500 for malformed JSON. TypeScript reports HTTP 400. An empty array returns HTTP 400. |
| Provider timeout | Both return a non-eligible result with no successful substitute evidence. TypeScript also returns HTTP 504 at the entire batch deadline. |
| Provider rate limiting | Successful retries can provide evidence. Exhausted retries leave the row ineligible. Long retry hints prevent another immediate call. |
| Duplicate and mixed records | TypeScript looks up each DOI once in the batch and independently scores every row in order. The mixed fixture also verifies the intentional rejection of a conflicting author. |
| Unexpected provider structure | A malformed Crossref scalar caused HTTP 500 in R. TypeScript isolates the invalid response and returns DOI-only evidence when the resolver still succeeds. Malformed provider JSON can fall through to a DOI-bound substitute. |
| Legacy schema | Summary values are scalars and `data` is an array. All legacy row keys are retained in the comparison. The `verified` flag continues to mean DOI-title confirmation. |
| Maximum batch | Both accept a 60-record controlled batch and produce 60 full results with 120 simulated provider calls. TypeScript enforces 480 attempts in the controlled worst case, rejects an oversized batch, and limits simultaneous batches. |

## Further approved differences

- Similarity around 0.93 for a prefix variant and 0.97 for an unsupported title change fully verified in the R fixtures. TypeScript marks both `manual_review_only` and excludes them from Step B.
- A different returned DOI cannot verify the DOI submitted. The TypeScript verifier preserves the submitted DOI and records the conflict.
- Crossref deposit dates and generic publishers do not supply publication-year or venue evidence. Explicit print and online publication years from the same DOI record remain separately auditable, and either can establish the submitted year.
- Realistic nested OpenAlex authorship parses in TypeScript, while the captured R record left that author unconfirmed. OpenAlex remains secondary in both TypeScript fixture variants and cannot establish full verification by itself.
- Malformed author, title and year types and over-limit payloads receive controlled errors. The TypeScript service adds audit fields and provides API documentation for the verification endpoint. The optional Plumber Swagger UI remains available with the rollback service.

## Section 7 acceptance

| Criterion | Status | Evidence or remaining test |
| --- | --- | --- |
| TypeScript implements the required verifier functions | **Passed** | Primary providers, secondary fallback, proxy, scores, classifications, and provenance exercised by controlled cases. |
| Normal operations run without a dedicated R server | **Passed locally** | An isolated Studio instance completed discovery, verification, writing and references with the TypeScript default and no R or external verifier process. |
| The API remains compatible or changes have approval | **Passed for the supported POST contract** | Controlled response checks and successful Studio use. Documented changes cover the approved scholarly decisions, defensive error handling and operational limits. Direct Swagger UI clients should use the [API contract](API.md) or the rollback service. |
| Five checks and all verification levels retain their scholarly meaning | **Passed for controlled evidence** | Primary identity required for full verification. The approved deltas and legacy DOI-title flag are separately tested. |
| Step A, Step B and Step C retain approval boundaries | **Passed locally** | The embedded Studio test observed a stopped Step A, then an unapproved draft without references, then references after explicit draft approval. It excluded the conflicting source from citations. |
| Automated tests substantiate equivalence | **Passed for 29 controlled cases** | Each case compares TypeScript to the original R HTTP response, with explicit exceptions for documented differences. |
| Usage-based architecture minimises idle charges | **Passed for architecture and local package** | Three plans compared using official rates. The JavaScript Lambda package ran locally. Account-specific costs and cloud performance remain unverified. |
| Security and operational limits receive documented validation | **Passed locally** | Local token, IAM event shape, hard size and attempt caps, deadlines, rate backoff, redirect constraints, cache expiry and overload tested. Denial by live AWS IAM and production capacity remain **unverified**. |
| No production deployment without explicit approval | **Passed** | Work was limited to source, build artefacts, documentation and local tests. |

Production readiness remains **unverified** pending a signed Studio caller, representative live provider cases, maximum-batch timing on the chosen runtime, and review of historical R classifications. See the [risk register](Risk_Register.md) and [release guide](Operations.md).
