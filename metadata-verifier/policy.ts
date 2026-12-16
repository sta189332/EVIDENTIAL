import type { Input, Level, Metadata, Resolution, Source, Verification } from './contracts.ts';

const sources = {
  Crossref: { basis: 'crossref_registry', detail: 'Crossref DOI metadata', evidence: 'primary_doi_title_match' },
  DataCite: { basis: 'datacite_registry', detail: 'DataCite DOI metadata', evidence: 'datacite_doi_title_match' },
  OpenAlex: { basis: 'openalex_registry', detail: 'OpenAlex DOI metadata', evidence: 'secondary_doi_title_match' },
} satisfies Record<Source, { basis: string; detail: string; evidence: string }>;

export function normaliseDoi(value: string) {
  return value.trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:/i, '')
    .trim();
}

export function isDoi(value: string) {
  return value.length <= 2_048 && /^10\.\d{4,}(?:\.\d+)*\/[^\s\p{Cc}]+$/iu.test(value);
}

const entities: Readonly<Record<string, string>> = {
  '&amp;': ' and ',
  '&nbsp;': ' ',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
};

function normaliseText(value: string) {
  return value
    .replace(/<\/?(?:[\w-]+:)?(?:i|b|u|em|strong|sub|sup|italic|bold|underline|sc|small-caps|span)(?:\s[^<>]*)?>/gi, ' ')
    .replace(/&(?:amp|nbsp|quot|apos|#39);/gi, entity => entities[entity.toLowerCase()])
    .normalize('NFC')
    .toLowerCase()
    .replace(/[‘’‚‛\u0060´]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐‑‒–—−]/g, '-')
    .replace(/&/g, ' and ')
    .replace(/\s+/g, ' ')
    .trim();
}

function identityText(value: string) {
  return value
    .replace(/['"]/g, '')
    .replace(/(?<=\p{L})-(?=\p{L})|\s+-\s+/gu, ' ')
    .replace(/(?<!\d)[.,]|[.,](?!\d)|[:;()[\]{}]/g, ' ')
    .replace(/[!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function scoreText(value: string) {
  return value
    .normalize('NFD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .normalize('NFC')
    .replace(/[\p{P}\p{S}\s]+/gu, '');
}

export function stringSimilarity(left: string, right: string): number | null {
  if (!left || !right) return 0;
  if (left === right) return 1;
  let longer = [...left];
  let shorter = [...right];
  if (longer.length < shorter.length) [longer, shorter] = [shorter, longer];
  const longest = longer.length;
  let start = 0;
  let endLong = longer.length;
  let endShort = shorter.length;
  while (start < endShort && longer[start] === shorter[start]) start += 1;
  while (endShort > start && longer[endLong - 1] === shorter[endShort - 1]) {
    endLong -= 1;
    endShort -= 1;
  }
  if ((endLong - start) * (endShort - start) > 1_000_000) return null;
  const scores = new Uint16Array(endShort - start + 1);
  for (let col = 0; col < scores.length; col += 1) scores[col] = col;
  for (let row = start; row < endLong; row += 1) {
    let diagonal = scores[0];
    scores[0] = row - start + 1;
    for (let col = 1; col < scores.length; col += 1) {
      const previous = scores[col];
      const substitute = diagonal + Number(longer[row] !== shorter[start + col - 1]);
      scores[col] = Math.min(previous + 1, scores[col - 1] + 1, substitute);
      diagonal = previous;
    }
  }
  return 1 - scores[scores.length - 1] / longest;
}

function rounded(score: number | null) {
  return score === null ? 0 : Number(score.toFixed(2));
}

function titleMatchDecision(inputTitle: string, registryTitle: string, source: Source) {
  const inputText = normaliseText(inputTitle);
  const registryText = normaliseText(registryTitle);
  const left = scoreText(inputText);
  const right = scoreText(registryText);
  const score = stringSimilarity(left, right);
  const inputIdentity = identityText(inputText);
  const identity = inputIdentity !== '' && inputIdentity === identityText(registryText);
  if (score !== null && score >= 0.95 && identity) {
    return {
      verified: true, status: 'verified_exact_title_match', evidence: sources[source].evidence,
      message: 'Passed verification: exact or near-exact DOI-title match.', score,
    };
  }
  if (score === null || score >= 0.90) {
    const message = score === null
      ? 'Title comparison exceeded the matching limit. Manual review is required.'
      : score < 0.95
        ? 'Title similarity is between 0.90 and 0.94. Manual review is required; this is not automatically verified.'
        : 'Title differences could not be confirmed as superficial. Manual review is required.';
    return { verified: false, status: 'manual_review_only', evidence: 'manual_review_only', message, score };
  }
  if (left && right && (left.startsWith(right) || right.startsWith(left))) {
    return {
      verified: false, status: 'rejected_title_mismatch_or_unresolved_doi', evidence: 'rejected',
      message: "Rejected: insufficient DOI-title evidence. Registry title: '" + registryTitle + "'.", score,
    };
  }
  return {
    verified: false, status: 'rejected_doi_valid_but_title_mismatch', evidence: 'rejected',
    message: "Rejected: DOI exists, but submitted title does not match registry title: '" + registryTitle + "'.", score,
  };
}

function matchField(input: string, registry: string) {
  const left = normaliseText(input);
  const right = normaliseText(registry);
  const leftIdentity = identityText(left);
  const rightIdentity = identityText(right);
  const verified = leftIdentity !== '' && leftIdentity === rightIdentity;
  return { verified, conflict: leftIdentity !== '' && rightIdentity !== '' && !verified, score: stringSimilarity(scoreText(left), scoreText(right)) };
}

function matchVenue(input: string, metadata: Metadata) {
  const primary = matchField(input, metadata.journal);
  if (primary.verified) return { ...primary, matchedVenue: metadata.journal };
  for (const venue of metadata.alternateJournals ?? []) {
    const alternate = matchField(input, venue);
    if (alternate.verified) return { ...alternate, matchedVenue: venue };
  }
  return { ...primary, matchedVenue: null };
}

const publicationSources = new Set([
  'published-print', 'published-online', 'published', 'issued', 'publicationYear', 'dates.Issued', 'publication_year',
]);

function matchYear(input: number | null, metadata: Metadata) {
  const year = metadata.yearSource && publicationSources.has(metadata.yearSource) ? metadata.year : null;
  if (year === null || input === null) return { verified: false, conflict: false, status: 'missing_year_metadata', year };
  if (input === year) return { verified: true, conflict: false, status: 'exact_year_match', year };
  if (metadata.source === 'Crossref' && metadata.yearSource === 'published-print' && metadata.alternateYears.includes(input)) {
    return { verified: true, conflict: false, status: 'alternate_publication_year_match', year: input };
  }
  return { verified: false, conflict: true, status: 'year_mismatch_registry_year_' + year, year };
}

function classifyVerificationLevel(title: boolean, checks: boolean[], conflict: boolean, primary: boolean): Level {
  if (!title || conflict) return 'rejected_or_unverified';
  if (checks.every(Boolean) && primary) return 'fully_metadata_verified';
  if (checks.some(Boolean)) return 'metadata_partially_verified';
  return 'doi_title_verified';
}

function metadataSummary(record: Verification) {
  return [
    'verification_level=' + record.verification_level,
    'title_status=' + record.verification_status,
    'author_verified=' + (record.author_verified ? 'TRUE' : 'FALSE'),
    'journal_verified=' + (record.journal_verified ? 'TRUE' : 'FALSE'),
    'year_verified=' + (record.year_verified ? 'TRUE' : 'FALSE'),
    'year_match_status=' + record.year_match_status,
  ].join('; ');
}

function createRecord(input: Input, doi: string, lookup: Resolution): Verification {
  const proxy = lookup.proxy.resolves;
  return {
    ...input,
    doi,
    doi_resolves: proxy,
    doi_proxy_resolves: proxy,
    doi_proxy_status_code: lookup.proxy.status,
    doi_registry_verified: false,
    registry_metadata_found: false,
    doi_verification_basis: proxy ? 'doi_proxy' : 'none',
    doi_resolution_status: proxy ? 'proxy_resolved' : 'unresolved_no_registry_metadata',
    doi_resolution_summary: '',
    metadata_found: false,
    verified: false,
    verification_source: 'None',
    verification_source_detail: 'None',
    verification_status: 'unchecked',
    evidence_level: 'rejected',
    registry_title: '',
    registry_status_code: lookup.status,
    error_log: '',
    title_match_score: 0,
    doi_exists_verified: proxy,
    title_verified: false,
    author_verified: false,
    journal_verified: false,
    year_verified: false,
    verification_level: 'rejected_or_unverified',
    registry_author: '',
    registry_journal: '',
    registry_year: null,
    author_match_score: 0,
    journal_match_score: 0,
    year_match_status: 'unchecked',
    metadata_verification_summary: '',
    manual_confirmation_required: true,
    step_b_eligible: false,
    registry_doi: null,
    registry_year_source: null,
    alternate_publication_years: [],
    alternate_registry_journals: [],
    matched_registry_journal: null,
    metadata_conflicts: [],
    verification_attempts: lookup.trace,
  };
}

function noLookup(record: Verification) {
  const missing = record.doi === '';
  record.doi_resolves = false;
  record.doi_proxy_resolves = false;
  record.doi_exists_verified = false;
  record.doi_proxy_status_code = null;
  record.registry_status_code = null;
  record.doi_verification_basis = 'none';
  record.doi_resolution_status = 'unresolved_no_registry_metadata';
  record.verification_status = missing ? 'missing_or_empty_doi' : 'invalid_doi';
  record.evidence_level = 'manual_review_only';
  record.error_log = missing
    ? 'No DOI was supplied. This DOI-first endpoint cannot verify the record.'
    : 'The submitted value does not have a valid DOI format.';
  record.doi_resolution_summary = missing
    ? 'No DOI was supplied, so neither DOI.org proxy resolution nor registry verification could be performed.'
    : 'The DOI was not checked because its format is invalid.';
  record.year_match_status = missing ? 'not_checked_due_to_missing_doi' : 'not_checked_due_to_invalid_doi';
  record.metadata_verification_summary = missing ? 'rejected_or_unverified: missing DOI.' : 'rejected_or_unverified: invalid DOI.';
  return record;
}

function noMetadata(record: Verification, lookup: Resolution, mismatch: boolean) {
  record.year_match_status = 'metadata_missing';
  if (mismatch) {
    record.metadata_conflicts = ['doi'];
    record.verification_status = 'rejected_registry_doi_mismatch';
    record.doi_resolution_summary = record.doi_proxy_resolves
      ? 'DOI.org resolved, but registry evidence referred to a different DOI.'
      : 'No DOI-bound registry evidence confirmed the submitted DOI.';
    record.error_log = 'Rejected: the registry DOI did not match the submitted DOI.';
  } else if (record.doi_proxy_resolves) {
    record.verification_level = 'doi_exists_only';
    record.doi_resolution_summary = 'DOI.org proxy resolved, but no usable Crossref/DataCite/OpenAlex registry metadata was found.';
    record.verification_status = 'doi_resolves_metadata_missing';
    record.evidence_level = 'doi_resolves_metadata_missing';
    record.error_log = 'DOI resolves through DOI.org, but no usable Crossref/DataCite/OpenAlex metadata was found.';
  } else {
    const repair = scoreText(normaliseText(record.title)).length >= 20 && record.author.trim() !== '' && record.year !== null;
    record.doi_resolution_summary = 'DOI.org proxy did not resolve and no registry metadata was found.';
    record.verification_status = repair ? 'doi_unresolved_title_repair_candidate' : 'doi_unresolved_and_no_registry_metadata';
    record.evidence_level = repair ? 'title_repair_candidate' : 'rejected';
    record.error_log = repair
      ? 'DOI does not resolve and no registry metadata was found. The title/author/year fields are complete enough for a future title-first repair search, but this record is not verified.'
      : 'DOI does not resolve through DOI.org and no usable Crossref/DataCite/OpenAlex metadata was found.';
  }
  if (lookup.error) record.error_log += ' ' + lookup.error;
  record.metadata_verification_summary = metadataSummary(record);
  return record;
}

export function verifyRecord(input: Input, lookup: Resolution): Verification {
  const doi = normaliseDoi(input.doi);
  const record = createRecord(input, doi, lookup);
  if (!isDoi(doi)) return noLookup(record);

  const metadata = lookup.metadata;
  const registryDoi = metadata ? normaliseDoi(metadata.doi) : '';
  const doiMismatch = registryDoi !== '' && registryDoi.toLowerCase() !== doi.toLowerCase();
  if (!metadata || !registryDoi || doiMismatch || lookup.doiMismatch) {
    return noMetadata(record, lookup, doiMismatch || lookup.doiMismatch === true);
  }

  const source = metadata.source;
  record.doi_registry_verified = true;
  record.registry_metadata_found = true;
  record.metadata_found = true;
  record.doi_exists_verified = true;
  record.registry_doi = registryDoi;
  record.verification_source = source;
  record.verification_source_detail = sources[source].detail;
  if (record.doi_proxy_resolves) {
    record.doi_resolution_summary = 'DOI.org proxy resolved and ' + source + ' registry metadata was found.';
  } else {
    record.doi_verification_basis = sources[source].basis;
    record.doi_resolution_status = record.doi_proxy_status_code === null ? 'registry_verified_proxy_not_checked' : 'registry_verified_proxy_failed';
    record.doi_resolution_summary = 'DOI.org proxy did not resolve, but ' + source + ' registry metadata verified the DOI.';
  }

  const title = titleMatchDecision(record.title, metadata.title, source);
  const author = matchField(record.author, metadata.author);
  const journal = matchVenue(record.journal, metadata);
  const year = matchYear(record.year, metadata);
  const conflicts = [
    ...(author.conflict ? ['author'] : []),
    ...(journal.conflict ? ['journal'] : []),
    ...(year.conflict ? ['year'] : []),
  ];
  const level = classifyVerificationLevel(title.verified, [author.verified, journal.verified, year.verified], conflicts.length > 0, source !== 'OpenAlex');

  record.verified = title.verified;
  record.title_verified = title.verified;
  record.author_verified = author.verified;
  record.journal_verified = journal.verified;
  record.year_verified = year.verified;
  record.registry_title = metadata.title;
  record.registry_author = metadata.author;
  record.registry_journal = metadata.journal;
  record.registry_year = year.year;
  record.registry_year_source = year.status === 'alternate_publication_year_match' ? 'published-online' : year.year === null ? null : metadata.yearSource;
  record.alternate_publication_years = metadata.alternateYears;
  record.alternate_registry_journals = metadata.alternateJournals ?? [];
  record.matched_registry_journal = journal.matchedVenue;
  record.verification_status = title.status;
  record.evidence_level = title.evidence;
  record.title_match_score = rounded(title.score);
  record.author_match_score = rounded(author.score);
  record.journal_match_score = rounded(journal.score);
  record.year_match_status = year.status;
  record.verification_level = level;
  record.metadata_conflicts = conflicts;
  record.error_log = title.verified && conflicts.length
    ? 'Unresolved metadata conflict in ' + conflicts.join(', ') + '.'
    : title.verified && source === 'OpenAlex'
      ? 'OpenAlex evidence requires primary confirmation before Step B.'
      : title.message;
  record.step_b_eligible = level === 'fully_metadata_verified';
  record.manual_confirmation_required = !record.step_b_eligible;
  record.metadata_verification_summary = metadataSummary(record);
  return record;
}
