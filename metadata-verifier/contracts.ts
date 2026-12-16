export const route = '/api/v1/verify-metadata';

export const limits = Object.freeze({
  batchSize: 60,
  bodyBytes: 256 * 1024,
  upstreamBodyBytes: 1024 * 1024,
  outboundAttempts: 480,
  attemptMs: 3_000,
  batchMs: 110_000,
  concurrentBatches: 2,
  concurrentRecords: 8,
  cacheTtlMs: 15 * 60_000,
  cacheEntries: 256,
});

export type Provider = 'doi' | 'crossref' | 'datacite' | 'openalex';
export type Source = 'Crossref' | 'DataCite' | 'OpenAlex';
export type Level =
  | 'doi_exists_only'
  | 'doi_title_verified'
  | 'metadata_partially_verified'
  | 'fully_metadata_verified'
  | 'rejected_or_unverified';

export type Input = {
  doi: string;
  author: string;
  title: string;
  year: number | null;
  journal: string;
  methodology: string;
  relevance_note: string;
  [field: string]: unknown;
};

export type Metadata = {
  source: Source;
  doi: string;
  title: string;
  author: string;
  journal: string;
  year: number | null;
  alternateYears: number[];
  alternateJournals?: string[];
  publisher: string;
  yearSource: string | null;
};

export type UpstreamResult = {
  status: number | null;
  kind: 'http' | 'timeout' | 'network' | 'rate_limited' | 'invalid_payload' | 'budget';
  body: unknown;
};

export type ProviderTrace = { provider: Provider; method: 'HEAD' | 'GET'; status: number | null; outcome: UpstreamResult['kind'] };

export type Resolution = {
  proxy: { resolves: boolean; status: number | null };
  metadata: Metadata | null;
  status: number | null;
  error: string;
  trace: ProviderTrace[];
  doiMismatch?: boolean;
};

export type Verification = Input & {
  doi_resolves: boolean;
  doi_proxy_resolves: boolean;
  doi_proxy_status_code: number | null;
  doi_registry_verified: boolean;
  registry_metadata_found: boolean;
  doi_verification_basis: string;
  doi_resolution_status: string;
  doi_resolution_summary: string;
  metadata_found: boolean;
  verified: boolean;
  verification_source: Source | 'None';
  verification_source_detail: string;
  verification_status: string;
  evidence_level: string;
  registry_title: string;
  registry_status_code: number | null;
  error_log: string;
  title_match_score: number;
  doi_exists_verified: boolean;
  title_verified: boolean;
  author_verified: boolean;
  journal_verified: boolean;
  year_verified: boolean;
  verification_level: Level;
  registry_author: string;
  registry_journal: string;
  registry_year: number | null;
  author_match_score: number;
  journal_match_score: number;
  year_match_status: string;
  metadata_verification_summary: string;
  manual_confirmation_required: boolean;
  step_b_eligible: boolean;
};

export type BatchBudget = { remaining: number; signal: AbortSignal };
export type Event = { method: string; status: number; records: number; outbound: number; elapsed_ms: number };
export type Log = (event: Event) => void;
