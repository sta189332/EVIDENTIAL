# Serve the original Plumber route against deterministic, in-process responses.
args <- commandArgs(trailingOnly = TRUE)
if (length(args) != 2L) stop("Supply the original R verifier path and fixture JSON path.")

fixture_library <- Sys.getenv("VERIFIER_R_LIBS")
if (nzchar(fixture_library)) {
  .libPaths(c(strsplit(fixture_library, .Platform$path.sep, fixed = TRUE)[[1]], .libPaths()))
}

fixtures <- jsonlite::fromJSON(args[[2]], simplifyVector = FALSE)
names(fixtures) <- vapply(fixtures, function(fixture) fixture$id, character(1))

context <- new.env()
context$current <- NULL
context$calls <- list()
context$stop_requested <- FALSE
provider_paths <- c(
  doi = "https://doi.org/",
  crossref = "https://api.crossref.org/works/",
  datacite = "https://api.datacite.org/dois/",
  openalex = "https://api.openalex.org/works/doi:"
)

mock_client <- function(url, headers = list(), opts = list()) {
  provider <- names(provider_paths)[startsWith(url, provider_paths)]
  if (length(provider) != 1L) stop("Unexpected mock provider URL.")
  suffix <- substring(url, nchar(provider_paths[[provider]]) + 1L)
  doi <- tolower(utils::URLdecode(sub("\\?.*$", "", suffix)))

  request <- function(method) {
    if (is.null(context$current)) stop("No fixture selected.")
    key <- paste(provider, doi, method, sep = " ")
    count <- context$calls[[key]]
    if (is.null(count)) count <- 0L
    context$calls[[key]] <- count + 1L
    candidates <- context$current$responses[[provider]][[doi]]
    if (provider == "doi") candidates <- candidates[[method]]
    reply <- if (length(candidates)) candidates[[min(count + 1L, length(candidates))]] else list(status = 404L)
    if (!is.null(reply$error)) stop("Controlled provider timeout.")
    body <- reply$bodyText
    if (is.null(body)) body <- jsonlite::toJSON(reply$body, auto_unbox = TRUE, null = "null")
    list(
      status_code = as.integer(reply$status),
      response_headers = if (is.null(reply$headers)) list() else reply$headers,
      parse = function(encoding) body
    )
  }

  list(head = function() request("HEAD"), get = function() request("GET"))
}

source_environment <- new.env(parent = globalenv())
source_environment$Sys.sleep <- function(time) invisible(NULL)
source_environment[["::"]] <- function(pkg, name) {
  package <- as.character(substitute(pkg))
  symbol <- as.character(substitute(name))
  if (package == "crul" && symbol == "HttpClient") return(list(new = mock_client))
  getExportedValue(package, symbol)
}

router <- plumber::Plumber$new(args[[1]], envir = source_environment)
router$registerHook("preroute", function(req) {
  fixture_id <- req$HTTP_X_EVIDENTIAL_FIXTURE
  context$current <- if (is.null(fixture_id)) NULL else fixtures[[fixture_id]]
  context$calls <- list()
})
router$registerHook("preserialize", function(req, res) {
  if (length(context$calls)) {
    res$setHeader("X-Evidential-Mock-Calls", as.character(sum(unlist(context$calls))))
  }
})
router$handle("POST", "/__evidential_baseline_stop", function(res) {
  context$stop_requested <- TRUE
  res$status <- 204L
  invisible(NULL)
})

server <- httpuv::startServer("127.0.0.1", httpuv::randomPort(), router)
dependencies <- c("plumber", "crul", "stringr", "jsonlite")
versions <- lapply(stats::setNames(dependencies, dependencies), function(package) as.character(packageVersion(package)))
runtime <- c(list(R = as.character(getRversion())), versions)
cat("EVIDENTIAL_R_BASELINE_RUNTIME=", jsonlite::toJSON(runtime, auto_unbox = TRUE), "\n", sep = "")
cat("EVIDENTIAL_R_BASELINE_PORT=", server$getPort(), "\n", sep = "")
flush(stdout())
deadline <- Sys.time() + 120
while (!context$stop_requested && Sys.time() < deadline) httpuv::service(timeoutMs = 250L)
httpuv::stopServer(server)
