# R-to-TypeScript migration checklist

## Source inventory

| Input | Role | Source check |
| --- | --- | --- |
| `C:\Users\USER\GitHub\EVIDENTIA\EVIDENTIAL_TypeScript_Metadata_Verification_Migration_Plan.md` | Authoritative execution specification | SHA-256 `D1124B8D79C235A41FE4FDF6F2AAFD630C1CAD142FFBD1AEACB1B61045F0DA69` |
| `C:\Users\USER\GitHub\EVIDENTIA\plumber_revised.R` | R verification behaviour | SHA-256 `4AF93EF0826B7CC57EE878180613C789CDBF6AF4ACBAB4688368A99F5C1181E5`, identical to the active Studio's [R verifier](../../r-service/plumber_revised.R) |
| `C:\Users\USER\GitHub\EVIDENTIA\run_revised.R` | Original launcher and OpenAPI example | SHA-256 `35684996D5AAB9337B0FE432444D26E77A902E658A39D5D14873BB861A388C3E` |
| [Studio R launcher](../../r-service/run_revised.R) | Runnable local R baseline | SHA-256 `3D41397B28A84E7C9D877CA0574F56A7540A12E94F2F7F37E738E0C44FEDF063`. The Studio launcher loads `plumber_revised.R` and supports `PLUMBER_HOST` and `PLUMBER_PORT`. The reference launcher loads `plumber.R` and binds to `127.0.0.1:8000`. |
| [Q1 Literature Review Generator System v4.6](../../Q1%20Literature%20Review%20Generator%20System%20v4.6.md) | Evidence, screening, and approval requirements | SHA-256 `1CAD571557335C545F7AD64D78EB59231DEF5DEB56A40718C02D11957720756E`, identical in the source folder and Studio |

The source folder contains four reference files. Git reported the folder as untracked in its parent Git workspace. The active Studio folder is a separate Node application with no Git metadata at inspection. Its `metadata-verifier` subdirectory is the target for the standalone TypeScript service. The R files in the reference folder and Studio remain the original evidence and rollback inputs.

The [R Dockerfile](../../r-service/Dockerfile) pins the R 4.5.2 base and installs `plumber`, `jsonlite`, `crul`, and `stringr` from CRAN without pinning the R package versions. Local R 4.5.2 loaded all four packages. Its startup warned that the `C.UTF-8` locale could not be selected and that the installed Plumber package was built under R 4.5.3. Record the locale and package versions in differential testing because `iconv` transliteration and JSON parsing can affect results.

## API and runtime inventory

- `POST /api/v1/verify-metadata` accepts a JSON array. The documented mandatory keys are `doi`, `author`, `title`, and `year`. The R handler checks mandatory **columns** after JSON conversion, so a mixed array can behave differently from a strict per-row schema. Optional `journal`, `methodology`, and `relevance_note` default to empty strings. The handler also attempts several body representations, including a wrapped JSON string. Validate the advertised raw-array contract separately from runtime coercion edge cases. [R handler, lines 176–228 and 783–822](../../r-service/plumber_revised.R#L176)
- Successful batches retain input order and return `data` plus scalar status, counts, and summary booleans. The response can contain incomplete or rejected rows. `verified` is the DOI-title flag. `doi_resolves` is a DOI.org proxy-only alias. `doi_exists_verified` includes a registry-based existence path. These fields require separate fixtures. [R handler, lines 824–860 and 1052–1069](../../r-service/plumber_revised.R#L824)
- The R handler returns 400 for missing, unusable, or empty bodies and missing mandatory columns. It reports a caught route exception as 500 `runtime_crash` with a raw exception message and a hint. Malformed JSON can fail in Plumber's parser before the handler. Capture the actual transport error shape in parity tests and sanitise unintended runtime detail in the replacement. [R handler, lines 783–810 and 1071–1078](../../r-service/plumber_revised.R#L783)
- DOI.org uses a 10-second timeout, HEAD first, then GET if HEAD fails to return a 2xx or 3xx response. It disables redirect following. The proxy check runs for all rows before the metadata loop. The metadata waterfall tries Crossref, DataCite, and OpenAlex in order and stops at the first response with a usable title. The R implementation retries network errors and HTTP 429 up to three attempts per provider and can sleep for the provider's numeric `Retry-After`. It sleeps 0.20 seconds per DOI probe and 0.30 seconds per scored registry record. There is no shared outbound budget or bounded per-batch duration. [R verifier, lines 232–316, 630–646, 864–892, and 1049](../../r-service/plumber_revised.R#L232)
- The [Studio caller](../../server.mjs#L191) submits up to 60 rows in a single request and uses a 120-second deadline. It consumes `status`, `data`, the normalised DOI, verification level and source, scores, element flags, Step B eligibility, and summary counts. Individual results go into the source audit field. Include this 60-record path in integration acceptance and document any transport-adapter change before enabling it.

## Function-by-function migration map

The target column identifies the TypeScript responsibility. Exact export names can differ for helpers that fold into a provider adapter or HTTP response builder. Policy decisions remain subject to the recorded conflicts below.

| R function | R source line | TypeScript counterpart or responsibility |
| --- | ---: | --- |
| `is_blank_string` | 23 | Blank-field guard at text extraction and matching boundaries |
| `first_text_value` | 30 | Safe first scalar or string extraction from supported registry shapes |
| `safe_integer` | 42 | Integer conversion for submitted or registry years. Compare coercion and nulls in fixtures. |
| `api_response` | 53 | Typed response envelope and JSON serialisation preserving scalar summaries and array rows |
| `strip_registry_markup` | 83 | Registry markup and accepted entity handling |
| `normalise_general_text` | 95 | General text cleaning, including locale-sensitive differences mapped in fixtures |
| `clean_title` | 108 | Comparable title representation |
| `clean_name` | 114 | Comparable author-name representation |
| `clean_journal` | 120 | Comparable venue representation |
| `string_similarity` | 127 | Normalised Levenshtein similarity. Preserve the score scale and compare threshold boundaries before rounding. |
| `normalise_doi` | 138 | DOI prefix and whitespace normalisation plus separately documented transport validation |
| `source_detail` | 145 | Provider provenance labels |
| `verified_evidence_level` | 157 | Legacy DOI-title evidence label mapping |
| `looks_like_title_repair_candidate` | 169 | Repair-candidate flag for complete title/author/year inputs. Preserve the submitted DOI. |
| `coerce_payload_to_data_frame` | 176 | Request body parsing, bounded raw-array validation, and documented accepted compatibility shapes |
| `doi_resolves_via_proxy` | 232 | Bounded DOI.org HEAD/GET probe with redirect following disabled |
| `get_url_with_retry` | 267 | Shared bounded HTTP transport with per-attempt timeout, retry policy, and budget |
| `get_crossref_by_doi` | 296 | Escaped Crossref endpoint with service contact configuration |
| `get_datacite_by_doi` | 306 | Escaped DataCite endpoint |
| `get_openalex_by_doi` | 311 | Escaped OpenAlex DOI endpoint and optional server-side provider credentials |
| `parse_json_response` | 316 | Bounded provider JSON parsing and guarded structure checks |
| `date_parts_year` | 321 | Year extraction from recognised registry date structures |
| `extract_crossref_title` | 330 | Crossref work title extraction |
| `extract_crossref_author` | 335 | Crossref primary family name or institutional name |
| `extract_crossref_journal` | 356 | providers.ts crossrefMetadata uses explicit container or registry short title. |
| `extract_crossref_year` | 371 | providers.ts crossrefMetadata uses publication dates and records explicit print and online variants. |
| `extract_datacite_title` | 388 | DataCite main titles and legacy title fallback |
| `extract_datacite_author` | 406 | DataCite primary creator family name or institutional name |
| `extract_datacite_journal` | 428 | providers.ts dataCiteMetadata uses the explicit container title. |
| `extract_datacite_year` | 447 | providers.ts dataCiteMetadata uses publicationYear or explicit Issued date. |
| `extract_openalex_title` | 464 | OpenAlex title or display name |
| `extract_openalex_author` | 469 | First OpenAlex authorship with guarded handling of the provider shape. Verify R flattening differences with the same fixtures. |
| `extract_openalex_journal` | 494 | OpenAlex primary-location venue and legacy venue fallbacks |
| `extract_openalex_year` | 511 | OpenAlex publication year |
| `empty_metadata_result` | 518 | Structured unsuccessful provider result with status and safe diagnostic code |
| `metadata_result` | 532 | Structured provider result with provenance and checked fields |
| `query_crossref_metadata` | 546 | Parse successful Crossref response or continue the waterfall |
| `query_datacite_metadata` | 574 | Parse successful DataCite response or continue the waterfall |
| `query_openalex_metadata` | 602 | Parse successful OpenAlex response or return its failure outcome |
| `query_metadata_waterfall` | 630 | providers.ts resolveMetadata retains provider order and binds metadata to the submitted DOI. |
| `title_match_decision` | 649 | policy.ts titleMatchDecision applies the approved v4.6 policy. |
| `match_author` | 713 | policy.ts matchField compares primary surnames or institutional names with superficial normalization. |
| `match_journal` | 719 | policy.ts matchVenue checks the venue and provider-declared aliases. |
| `match_year` | 735 | policy.ts matchYear checks the selected or explicit alternate publication year. |
| `classify_verification_level` | 750 | policy.ts classifyVerificationLevel distinguishes missing evidence from unresolved conflict. |
| `metadata_summary` | 761 | Legacy summary fields alongside structured flags |
| Anonymous POST route | 787 | Validate, bound, and verify the records. Retain ordered results, separate DOI signals, report per-record provenance, and build compatible aggregate counts. |
| Launcher `pr_set_api_spec` and `pr$run` | Launcher 5 and 143 | Runtime adapter, local entry point, and versioned API documentation |

## Verification integrity decisions approved on 24 November 2026

The project owner approved the strict v4.6 options for fuzzy titles, unresolved conflicts, primary confirmation, and DOI, venue and publication-year provenance. The [test report](Test_Report.md) records results for the affected cases.

| Decision | Observed R or Studio behaviour | Implemented disposition |
| --- | --- | --- |
| Title at 0.90–0.94 | R automatically accepts a prefix-contained title variant at 0.90 or higher. When the other fields pass, R can mark the row fully verified and Step B eligible. Studio downgrades an already-verified score below 0.95 to partial and keeps it visible in Step A. [R 649–676, 1038–1039](../../r-service/plumber_revised.R#L649) · [Studio 122, 200–203](../../server.mjs#L200) | Manual or authoritative confirmation at 0.90–0.94. A material title difference cannot count as normalisation. The tested 0.93 prefix case remains unresolved and requires manual review. [v4.6 581–622](../../Q1%20Literature%20Review%20Generator%20System%20v4.6.md#L581) |
| Title at 0.95–0.99 | R accepts every score of at least 0.95 and labels it exact or near-exact. Studio has no additional material-title check in this score range. [R 659–666](../../r-service/plumber_revised.R#L659) · [Studio 200–203](../../server.mjs#L200) | Accept a near-exact score only for permitted superficial differences. The tested 0.97 unsupported change requires manual review. [v4.6 581–622](../../Q1%20Literature%20Review%20Generator%20System%20v4.6.md#L581) |
| DOI identity and provenance | Provider response selection requires a title but does not compare the returned DOI with the submitted DOI. R marks any selected record registry-verified. R can also mark an OpenAlex result fully verified. Studio requires primary confirmation for fully matched OpenAlex results. [R 546–646, 901–920](../../r-service/plumber_revised.R#L546) · [Studio 202](../../server.mjs#L202) | The verification must bind the five elements to the same object. OpenAlex is secondary. Discard provider metadata with a missing or different DOI. A standalone DOI.org confirmation can establish DOI existence. OpenAlex requires primary confirmation for full verification. [v4.6 221–241, 277–310, 340–350, 906–920](../../Q1%20Literature%20Review%20Generator%20System%20v4.6.md#L221) |
| Missing or contradictory author, venue, or year | R accepts a fuzzy author score of 0.95 or higher and venue similarity of 0.95 or higher, or 0.90 with prefix containment. Generic publisher can stand in for venue. The classification counts true flags and does not distinguish a missing field from a conflicting field. Studio includes DOI-title and partial results in Step A. [R 356–367, 428–445, 713–758](../../r-service/plumber_revised.R#L713) · [Studio 122](../../server.mjs#L122) | The official primary author or institution and scholarly venue must match. Step A may include incomplete candidates without contrary evidence. Unresolved material mismatches are excluded. Reject an explicit unresolved field conflict. A generic publisher does not establish the venue. [v4.6 427–441, 657–665, 768–780, 796–827, 946–952](../../Q1%20Literature%20Review%20Generator%20System%20v4.6.md#L427) |
| Publication-year precedence | R uses the first date in print, online, generic publication, issue, creation, and deposit order for Crossref, then requires exact year equality. It can count an administrative date as the publication year or flag an alternate publication date as a mismatch. [R 371–384, 735–747](../../r-service/plumber_revised.R#L371) | Identify online-first versus issue dates and record a defensible resolution. A record can match either explicit print or online publication year from the same authoritative DOI record. Creation and deposit dates are excluded. [v4.6 634–665, 776–780](../../Q1%20Literature%20Review%20Generator%20System%20v4.6.md#L634) |
| Retry and screening limits | R can attempt a DOI through HEAD/GET and retry each registry up to three times. v4.6 imposes a candidate screening limit across repeated verification failures. The same count can mean failed HTTP requests or failed verification attempts. [R 232–312](../../r-service/plumber_revised.R#L232) | The verifier caps provider transport attempts independently of workflow screening attempts. It never launches an automatic search or retry loop across batches. [v4.6 835–875](../../Q1%20Literature%20Review%20Generator%20System%20v4.6.md#L835) |

### Controlled R observations

The following checks used R 4.5.2, synthetic inputs, and the original R source. The Crossref case replaced only the network helper with a synthetic HTTP 200 response. These observations do not establish TypeScript parity.

| Probe | Observed result |
| --- | --- |
| Append `in Fiji` to `Timing of major structural changes in annual regional average temperatures` | Similarity `0.915493`. R returned `verified_title_subtitle_variant` with `verified=TRUE`. |
| Replace `male` with `female` in `Comparing mortality trends among male adults across several rural communities` | Similarity `0.9714286`. R returned `verified_exact_title_match` with `verified=TRUE`. |
| Request `10.0000/test` while the Crossref response reports `message.DOI=10.0000/other` and a populated title | R accepted the metadata result with `found=TRUE`. |
| Provide Crossref publisher `Example Publishing`, no container, no publication date, and creation year 2022 | The R extractors returned that publisher as the venue and 2022 as the year. |
| Submit a confirmed DOI and title with a matching venue and conflicting author and year | `classify_verification_level(TRUE, TRUE, FALSE, TRUE, FALSE)` returned `metadata_partially_verified`. |

## Existing workflow approval boundaries

1. **Discovery and Step A.** Studio uses Crossref discovery or an explicit source import. It sends metadata to the verifier, stores per-row evidence, and transitions to `step_a_ready`. Public Step A uses seven metadata fields. The source detail audit endpoint returns stored verification output for the user's job. [Studio 176–209, 686–687](../../server.mjs#L176)
2. **Step A approval before Step B.** The `approve-sources` endpoint checks ownership, CSRF, job state, source revision, unique selected source IDs, full metadata verification, and the verifier's `step_b_eligible` field. The pilot requires accessible abstracts from at least two approved sources. The approval transaction confirms the current revision before queuing the writer. [Studio 211–215, 319–336, 728–748](../../server.mjs#L728)
3. **Step B approval before Step C.** The writer saves an unapproved `review_ready` draft. The `approve-review` endpoint checks state and revision and records the explicit approval. The reference builder requires the approved draft and only builds from its citation list. The migration must carry no code responsible for writing or stage transitions. [Studio 413–420, 462 onward, 769–770](../../server.mjs#L769) · [v4.6 1179–1207, 1309–1347](../../Q1%20Literature%20Review%20Generator%20System%20v4.6.md#L1179)

The verifier's legacy `step_b_eligible` flag reports bibliographic eligibility. Actual Step B execution also requires the user's approval and substantive evidence for the planned claims. The `evidence_level` values emitted by the verifier describe DOI/title evidence. The v4.6 substantive evidence levels belong to the separate writing workflow and its audit.
