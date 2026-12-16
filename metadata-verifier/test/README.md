# Controlled R compatibility fixtures

`fixtures.json` contains the raw request bodies and synthetic provider replies used to compare the original R verifier with the TypeScript service. Provider replies are keyed by normalised DOI. DOI.org entries also distinguish HEAD from GET. A missing reply represents HTTP 404. Each call consumes the next reply in a sequence, and further calls repeat the final reply. `bodyText` supplies invalid provider JSON without altering it. A reply with `error: "timeout"` simulates a timeout.

`r-baseline.json` records the original Plumber HTTP response status, content type, exact decoded response, and mock call count for each fixture. It includes the original R source hash and the runtime package versions. `malformed-json` reaches Plumber's JSON parser before the handler. The original parser returns HTTP 500 in the captured runtime.

Run the following command from the verifier directory to regenerate the baseline. R must have `plumber`, `crul`, `jsonlite`, and `stringr` installed.

```text
node test/capture-r-baseline.mjs --write
```

Set `VERIFIER_R_SCRIPT` to the full Rscript executable path if it is outside PATH. Set `VERIFIER_R_LIBS` to an existing package library if R cannot find the packages. `VERIFIER_R_SOURCE` can select the authoritative R file. The default uses the unchanged copy under `r-service`. Omit `--write` to print the baseline to standard output.

The capture starts a temporary server bound to IPv4 loopback and sends actual HTTP requests through Plumber. It loads the original route and replaces the HTTP client and sleep calls inside the test environment. Provider transport, pacing and timeout duration use simulated responses. No request reaches a scholarly provider during capture.
