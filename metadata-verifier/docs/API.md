# Metadata verification API

## Request

`POST /api/v1/verify-metadata` accepts a UTF-8 JSON array with one to 60 objects. Send `Content-Type: application/json`. The encoded body limit is 256 KiB. This example illustrates the format with a synthetic DOI.

```json
[{"doi":"10.1234/example","author":"Adewale","title":"Evidence and learning","year":2024,"journal":"Journal of Example Studies","methodology":"Empirical","relevance_note":"Relevant to the review question."}]
```

| Field | Input type and limit | Meaning |
| --- | --- | --- |
| `doi` | Text or `null`, 2,048 UTF-16 code units | DOI name or a `doi:` or DOI.org URL form. The service strips recognised prefixes, preserves the submitted DOI's case in the response, and rejects malformed DOI names without querying providers. |
| `author` | Text or `null`, 1,024 code units | First author's surname or official institutional author. |
| `title` | Text or `null`, 4,096 code units | Submitted work title. |
| `year` | Integer or four-digit numeric string from 1000 through 3000, `null`, or `""` | Submitted publication year. The service returns a JSON integer or `null`. |
| `journal` | Optional text or `null`, 1,024 code units | Submitted journal, proceedings, repository container, or other documented venue. |
| `methodology` | Optional text or `null`, 1,024 code units | Caller-supplied methodology label. |
| `relevance_note` | Optional text or `null`, 8,192 code units | Caller-supplied relevance note. |

Supply `doi`, `author`, `title`, and `year` on each object. For legacy batches, the parser requires those four keys across the array and fills absent or null text values with an empty string. Missing years become `null`. It also accepts one level of JSON-string encoding, including `{"body":"[…]"}`. Prefer the raw array. Response rows include submitted fields and expose verifiers' values in the separate registry fields.

## Access modes

| Mode | Caller | Access |
| --- | --- | --- |
| Embedded Studio | Studio's server calls the request handler in the same process | Studio applies its existing authenticated workspace and approval routes. The verifier endpoint stays inside the server process. |
| Standalone local | A local caller uses `http://127.0.0.1:8000/api/v1/verify-metadata` by default | Start with `npm start` from `metadata-verifier` using Node.js 24 or later. Set `VERIFIER_PORT` to override the port. When `METADATA_VERIFIER_TOKEN` is configured, send `Authorization: Bearer <token>`. The token must have at least 32 visible ASCII characters. |
| AWS Lambda Function URL | A trusted server sends a SigV4-signed HTTP request | Configure `AWS_IAM` and scope permissions to the target function URL. The handler expects a Function URL event with a populated IAM principal. Keep AWS credentials server-side. [AWS Function URL authentication](https://docs.aws.amazon.com/lambda/latest/dg/urls-auth.html) |

Studio embeds TypeScript by default. Its `VERIFIER_URL` override sends an unsigned HTTP request and supports the private R rollback. For a hosted Lambda integration, use a trusted server-side SigV4 caller.

## Successful response

HTTP 200 returns a JSON object with `status: "success"`. The `data` array matches input row order and contains one result per input, including duplicate and rejected rows.

| Summary field | JSON type | Meaning |
| --- | --- | --- |
| `status` | String | `success`. |
| `total_processed` | Integer | Input rows processed. |
| `verified_count` | Integer | Rows with legacy `verified: true` because DOI-title identity passed. |
| `doi_title_verified_count` | Integer | Sum of the `doi_title_verified`, `metadata_partially_verified`, and `fully_metadata_verified` classifications. |
| `fully_metadata_verified_count`, `metadata_partially_verified_count`, `doi_exists_only_count`, `rejected_or_unverified_count` | Integers | Row counts for each named classification. |
| `manual_confirmation_required_count`, `step_b_eligible_count` | Integers | Row counts for each corresponding Boolean. |
| `all_passed` | Boolean | Every row passed the legacy DOI-title check. |
| `all_fully_metadata_verified` | Boolean | Every row earned full bibliographic verification. |
| `data` | Array of objects | The normalized input fields and the results below. |

### Record fields

| Field or fields | JSON type | Meaning |
| --- | --- | --- |
| `doi`, `author`, `title`, `journal`, `methodology`, `relevance_note` | Strings | Submitted values after request normalization. |
| `year` | Integer or `null` | Submitted year. |
| `doi_resolves`, `doi_proxy_resolves` | Booleans | The same DOI.org proxy result. `doi_resolves` is the legacy name. |
| `doi_proxy_status_code` | Integer or `null` | HTTP status from the successful HEAD or the fallback GET when available. |
| `doi_registry_verified`, `registry_metadata_found`, `metadata_found` | Booleans | A usable, titled registry response bound to the submitted DOI. |
| `doi_exists_verified` | Boolean | DOI existence established through the resolver or DOI-bound registry evidence. |
| `doi_verification_basis` | String | `doi_proxy`, `crossref_registry`, `datacite_registry`, `openalex_registry`, or `none`. |
| `doi_resolution_status` | String | `proxy_resolved`, `registry_verified_proxy_failed`, `registry_verified_proxy_not_checked` when no proxy status was available, or `unresolved_no_registry_metadata`. |
| `doi_resolution_summary` | String | Human-readable resolver and registry outcome. |
| `verification_source` | String | `Crossref`, `DataCite`, `OpenAlex`, or `None`. |
| `verification_source_detail` | String | The named source's DOI metadata or `None`. |
| `registry_title`, `registry_author`, `registry_journal` | Strings | Selected evidence values. Empty strings indicate missing evidence. |
| `registry_year` | Integer or `null` | Selected publication year, including a matched explicit Crossref online-first alternative. |
| `registry_status_code` | Integer or `null` | Latest known registry HTTP status during fallback. |
| `verified`, `title_verified` | Booleans | The same DOI-title decision. `verified` is the legacy name. |
| `author_verified`, `journal_verified`, `year_verified` | Booleans | Results of individual bibliographic comparisons against the selected evidence. |
| `title_match_score`, `author_match_score`, `journal_match_score` | Numbers from 0 through 1 | Rounded edit-similarity diagnostics. The service uses the unrounded title score when applying decision thresholds. |
| `verification_status` | String | Machine-readable DOI-title or resolver result, such as `verified_exact_title_match`, `manual_review_only`, `rejected_registry_doi_mismatch`, or `missing_or_empty_doi`. |
| `evidence_level` | String | DOI-title provenance or outcome, such as `primary_doi_title_match`, `datacite_doi_title_match`, `secondary_doi_title_match`, `manual_review_only`, `doi_resolves_metadata_missing`, `title_repair_candidate`, or `rejected`. |
| `error_log` | String | Human-readable reason for acceptance, review, rejection, or provider failure. |
| `year_match_status` | String | `exact_year_match`, `alternate_publication_year_match`, `missing_year_metadata`, `metadata_missing`, `year_mismatch_registry_year_<year>`, `not_checked_due_to_missing_doi`, or `not_checked_due_to_invalid_doi`. |
| `verification_level` | String enum | Overall bibliographic classification defined below. |
| `metadata_verification_summary` | String | Human-readable classification and field outcomes. |
| `manual_confirmation_required`, `step_b_eligible` | Booleans | Flags for manual review and Step B bibliographic eligibility, respectively. Only a fully verified row receives `step_b_eligible: true`. |

`verified` can be `true` for a rejected row when DOI-title identity passed and another field conflicts. For the same reason, `verified_count` can exceed `doi_title_verified_count`. Use `verification_level` and `step_b_eligible` for inclusion decisions. Use `evidence_level` to interpret DOI-title provenance. Apply v4.6 separately to classify claim support.

### Added audit fields

| Field | JSON type | Meaning |
| --- | --- | --- |
| `registry_doi` | String or `null` | DOI from the accepted provider response. |
| `registry_year_source` | String or `null` | Specific publication date field used. |
| `alternate_publication_years` | Array of integers | Explicit alternative publication years supplied by the registry. |
| `alternate_registry_journals` | Array of strings | Authoritative venue aliases reported for the same object. |
| `matched_registry_journal` | String or `null` | Full or alternate venue value that matched. |
| `metadata_conflicts` | Array of strings | Conflicting `doi`, `author`, `journal`, or `year` values that prevented full verification. DOI-title outcomes sit in `verification_status`. |
| `verification_attempts` | Array of objects | Lookup trace with `provider` (`doi`, `crossref`, `datacite`, `openalex`), `method` (`HEAD` or `GET`), `status` (integer or `null`), and `outcome` (`http`, `timeout`, `network`, `rate_limited`, or `invalid_payload`). A valid warm cache returns the stored lookup trace. |

## Evidence and classifications

The DOI.org resolver checks HEAD and falls back to GET when needed. The registry order is Crossref, DataCite, then OpenAlex. The first usable titled response with the same DOI supplies the comparison evidence. A provider that returns a different DOI or leaves the DOI absent cannot supply field evidence. The service checks the remaining providers and keeps the submitted DOI. It keeps network and metadata provenance available in the audit.

Normalised title equality can confirm superficial variations such as case, Unicode encoding, and subtitle punctuation. Prefix containment alone requires manual review in the 0.90–0.94 band. An unsupported 0.95–0.99 score also requires manual review. Below 0.90, the automatic verifier rejects the title on the available evidence. Oversized or ambiguous comparisons return `manual_review_only` when a score cannot be safely calculated. Author and venue checks require exact normalised evidence or an authoritative venue alias. Only explicit publication-date and venue fields provide evidence of publication year and venue. An explicitly reported Crossref print and online-first year can each match the submitted year.

| `verification_level` | Meaning |
| --- | --- |
| `doi_exists_only` | DOI resolution succeeded and usable registry metadata remains unavailable. A known conflicting DOI triggers rejection. |
| `doi_title_verified` | DOI and title align. Further bibliographic fields await confirmation. |
| `metadata_partially_verified` | DOI and title align, additional fields match, and further primary confirmation is required. OpenAlex can support partial evidence, including when its individual comparisons all pass. |
| `fully_metadata_verified` | Authoritative primary metadata confirms DOI, title, author, venue, and publication year, with no unresolved conflict. |
| `rejected_or_unverified` | A DOI is missing or invalid, evidence is unavailable or inconsistent, the title requires review, or a material conflict remains unresolved. |

A positive Step B flag expresses bibliographic eligibility. Studio still requires explicit Step A approval and sufficient substantive evidence for the claims the review will make. The user must approve Step B before Studio builds Step C references. [Q1 Literature Review Generator System v4.6](../../Q1%20Literature%20Review%20Generator%20System%20v4.6.md)

## HTTP errors

The application emits `{"status":"error","message":"..."}` for request and service limits. Unexpected exceptions return `{"status":"runtime_crash","message":"An unexpected verification error occurred."}`. Hosting providers can emit their own errors outside the application handler.

| Status | Condition |
| --- | --- |
| 400 | Missing, malformed, or empty JSON, unsupported shape, missing mandatory columns, invalid field type or limit, or invalid adapter request. |
| 401 | Missing or invalid standalone bearer token when configured. Includes `WWW-Authenticate: Bearer`. |
| 403 | The Lambda wrapper requires an IAM-authenticated Function URL event. AWS may also deny the request before invoking the function. |
| 404 | Unrecognized route. |
| 405 | Unsupported method. Includes `Allow: POST`. |
| 413 | More than 60 records or an encoded body larger than 256 KiB. |
| 429 | Two batches are already in progress in the same handler instance. Includes `Retry-After: 5`. Upstream rate limits are generally reported in row audit. |
| 500 | Sanitised unexpected application failure. |
| 503 | Outbound attempt budget exhausted. Retry with fewer records. |
| 504 | Batch aborted or exceeded its 110-second deadline. Retry with fewer records. |

Provider timeouts, rate limits, and malformed payloads normally become evidence outcomes and permit bounded fallback. HTTP 200 indicates that the batch completed. Inspect each row's decision before using a result.

## Compatibility notes

The R route path, supported request fields, success envelope, and legacy row fields remain available. The TypeScript adapter adds structured audit fields. Approved verification changes make unsupported fuzzy titles, material conflicts, and OpenAlex-only results more conservative. Input and operational limits bound resource use. Unknown provider shapes fail closed. Malformed request JSON returns HTTP 400 instead of the observed Plumber parser HTTP 500. Sanitised errors omit R's raw exception text and hint. The standalone adapter serves the verification route; this document replaces reliance on the original Swagger UI for that adapter. [Controlled R fixtures and rerun instructions](../test/README.md)

