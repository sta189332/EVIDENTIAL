import { internalVerificationRequest } from './metadata-verifier/service.ts';

const fields = [
  { key: 'doi', label: 'DOI', flag: 'doi_exists_verified', registry: 'registry_doi' },
  { key: 'author', label: 'Primary author', flag: 'author_verified', registry: 'registry_author' },
  { key: 'year', label: 'Publication year', flag: 'year_verified', registry: 'registry_year' },
  { key: 'title', label: 'Title', flag: 'title_verified', registry: 'registry_title' },
  { key: 'journal', label: 'Journal or venue', flag: 'journal_verified', registry: 'registry_journal' },
];

function referenceResult(input, output) {
  const conflicts = new Set(output.metadata_conflicts || []);
  const unparsedAuthor = !output.author_verified && input.authorHint && output.registry_author &&
    input.authorHint.normalize().toLowerCase() === output.registry_author.normalize().toLowerCase();
  if (unparsedAuthor) conflicts.delete('author');
  if (input.title.trim() && output.registry_title && output.verification_status.startsWith('rejected_')) {
    conflicts.add('title');
  }

  const checkedFields = fields.map(({ key, label, flag, registry }) => {
    const submitted = input[key];
    const matchedVenue = key === 'journal' && output.journal_verified ? output.matched_registry_journal : null;
    const registered = matchedVenue ?? output[registry];
    const status = conflicts.has(key) ? 'mismatch' : output[flag] && submitted ? 'match' : 'unconfirmed';
    return {
      label,
      submitted: submitted == null ? '' : String(submitted),
      registry: registered == null || registered === '' ? null : String(registered),
      status,
    };
  });

  let status = 'unconfirmed';
  let message = 'The available sources could not confirm this reference. Try again later or check the publisher’s record.';
  if (!input.doi) {
    status = input.parseMessage ? 'needs_review' : 'missing_doi';
    message = input.parseMessage || 'Add the DOI from the publisher’s record to check this reference.';
  } else if (output.verification_status === 'invalid_doi') {
    status = 'needs_review';
    message = 'Check the format of the DOI and submit the reference again.';
  } else if (conflicts.size) {
    status = 'mismatch';
    message = 'At least one submitted detail conflicts with a registry record. Check the highlighted fields against the publication.';
  } else if (input.parseMessage || unparsedAuthor) {
    status = 'needs_review';
    message = input.parseMessage || 'Enter the first author as surname, then initials, so Studio can compare the primary author.';
  } else if (output.verification_level === 'fully_metadata_verified' && checkedFields.every(field => field.status === 'match')) {
    status = 'verified';
    message = 'The DOI, primary author, year, title, and journal or venue match authoritative metadata.';
  } else if (output.verification_status === 'manual_review_only') {
    status = 'needs_review';
    message = 'The titles are similar. Check the publisher’s wording before treating them as a match.';
  } else if (output.verification_source === 'OpenAlex') {
    message = 'OpenAlex returned metadata. Full confirmation requires a primary record.';
  } else if (output.doi_exists_verified) {
    message = 'The DOI was confirmed. Some reference details still need confirmation.';
  } else if (output.verification_attempts?.some(attempt => ['timeout', 'rate_limited', 'network', 'invalid_payload'].includes(attempt.outcome))) {
    message = 'A metadata source was unavailable or returned incomplete data. Try again later.';
  }

  return {
    reference: input.reference,
    doi: input.doi,
    status,
    fields: checkedFields,
    message,
    source: output.verification_source === 'None' ? null : output.verification_source,
  };
}

export async function checkReferences(entries, verifyMetadata, signal) {
  const records = entries.map(({ doi, author, year, title, journal }) => ({ doi, author, year, title, journal }));
  const request = new Request(internalVerificationRequest(JSON.stringify(records)), { signal });
  const response = await verifyMetadata(request);
  if (!response.ok) {
    const canRetry = [429, 503, 504].includes(response.status);
    const message = response.status === 429
      ? 'The metadata verifier is busy. Wait a moment and retry.'
      : 'The reference check could not finish. Try again or submit fewer references.';
    throw Object.assign(new Error(message), { status: canRetry ? response.status : 502, code: 'REFERENCE_CHECK_UNAVAILABLE' });
  }
  const result = await response.json();
  if (result.status !== 'success' || !Array.isArray(result.data) || result.data.length !== entries.length) {
    throw Object.assign(new Error('The metadata verifier returned an incomplete result.'), { status: 502, code: 'REFERENCE_CHECK_INCOMPLETE' });
  }
  return { verifier: 'typescript', references: entries.map((entry, index) => referenceResult(entry, result.data[index])) };
}
