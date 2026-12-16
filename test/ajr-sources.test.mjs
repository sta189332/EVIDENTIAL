import assert from 'node:assert/strict';
import test from 'node:test';
import { createAjrSourceResolver, validateAjrArticleUrl } from '../ajr-sources.ts';
import { createMetadataVerifier } from '../metadata-verifier/service.ts';

const doi = '10.1000/ajr-fixture';
const noticeDoi = '10.1000/ajr-fixture-notice';
const title = 'Shared evidence and study methods';
const journal = 'Journal of Synthetic Study Fixtures';
const publisher = 'https://publisher.example.org/article';
const authors = [{ family: 'Rivera', given: 'Alma' }, { family: 'Abram', given: 'Borin' }];
const fixture = {
  DOI: doi, title: [title], 'container-title': [journal], author: authors,
  'published-print': { 'date-parts': [[2025]] }, 'published-online': { 'date-parts': [[2024]] },
  volume: '12', issue: '2', page: '3-9', type: 'journal-article',
  abstract: '<jats:p>The article reports two synthetic examples.</jats:p>',
  resource: { primary: { URL: publisher } },
};
const citation = `Rivera, A., & Abram, B. (2025). ${title}. ${journal}, 12(2), 3–9.`;
const source = { kind: 'doi', value: doi };

function harness({ record = fixture, crossrefStatus = 200, update, listStatus = 200, searchRecords = [fixture, fixture], secondary, ...options } = {}) {
  const calls = [];
  const fetcher = async input => {
    const url = new URL(input);
    calls.push(url.href);
    if (url.hostname === 'doi.org') return new Response(null, { status: 302 });
    if (url.hostname === 'api.crossref.org') {
      if (url.pathname === '/works') {
        if (listStatus !== 200) return new Response(null, { status: listStatus });
        if (url.searchParams.get('filter').startsWith('updates:')) {
          const items = update ? [{ DOI: noticeDoi, 'update-to': [update] }] : [];
          return Response.json({ message: { items, 'total-results': items.length } });
        }
        return Response.json({ message: { items: searchRecords, 'total-results': searchRecords.length } });
      }
      return Response.json({ message: record }, { status: crossrefStatus });
    }
    if (url.hostname === 'api.datacite.org') return new Response(null, { status: 404 });
    if (secondary) return secondary(url);
    if (url.hostname === 'api.openalex.org') return Response.json({
      doi: 'https://doi.org/' + doi, title, publication_year: 2025,
      authorships: [{ author: { display_name: 'Alma Rivera' } }],
      primary_location: { source: { display_name: journal } },
    });
    throw new Error('Unexpected fixture provider ' + url.origin);
  };
  const verifyMetadata = createMetadataVerifier({ fetcher, pace: false });
  const resolver = createAjrSourceResolver({ fetcher, verifyMetadata, pace: false, ...options });
  return { ...resolver, calls };
}

test('DOI-only intake preserves ordered authors and separates publication, access and evidence statuses', async () => {
  const result = await harness().resolve(source);
  assert.equal(result.verification_level, 'fully_metadata_verified');
  assert.equal(result.verification.registry_doi, doi);
  assert.deepEqual(result.canonical.authors, authors);
  assert.equal(result.canonical.year, 2025);
  assert.equal(result.publication_status, 'no_known_notice');
  assert.equal(result.access_status, 'abstract_only');
  assert.deepEqual(result.blocks, [{
    locator: 'Crossref abstract', text: 'The article reports two synthetic examples.', level: 'abstract_supported',
  }]);
});

test('complete citation verifies recorded online-first variation and checks ordered authors and page ranges', async () => {
  const { resolve } = harness();
  const matches = await resolve({ kind: 'citation', value: citation.replace('2025', '2024') + ' https://doi.org/' + doi });
  assert.equal(matches.verification_level, 'fully_metadata_verified');
  assert.equal(matches.submitted.year, 2024);
  assert.equal(matches.canonical.year, 2025);
  const incorrect = [
    citation.replace('Abram, B.', 'Wrong, B.'),
    citation.replace('3–9', '30–90'),
    citation.replace(journal, 'Another Journal'),
  ];
  for (const item of incorrect) {
    const result = await resolve({ kind: 'citation', value: item + ' https://doi.org/' + doi });
    assert.equal(result.verification_level, 'rejected_or_unverified');
    assert.deepEqual(result.blocks, []);
  }
});

test('citation without DOI offers candidates; an explicit match is independently verified', async () => {
  const { resolve, calls } = harness();
  const input = { kind: 'citation', value: citation };
  const pending = await resolve(input);
  assert.equal(pending.verification_level, 'rejected_or_unverified');
  assert.deepEqual(pending.candidates.map(item => item.doi), [doi]);
  assert.equal(pending.missing_doi, false);
  assert.equal(calls.length, 1);
  assert.equal((await resolve({ ...input, confirmedDoi: doi })).verification_level, 'fully_metadata_verified');
  const conflict = await resolve({ ...input, value: citation + ' https://doi.org/' + doi, confirmedDoi: noticeDoi });
  assert.equal(conflict.verification_level, 'rejected_or_unverified');
  assert.equal(conflict.missing_doi, false);
});

test('wrong returned DOI, secondary-only identity and registry deposit year do not pass', async () => {
  const wrong = await harness({ record: { ...fixture, DOI: noticeDoi } }).resolve(source);
  assert.equal(wrong.verification_level, 'rejected_or_unverified');
  assert.match(wrong.warnings.join(' '), /different DOI/u);
  const secondary = await harness({ crossrefStatus: 404 }).resolve(source);
  assert.notEqual(secondary.verification_level, 'fully_metadata_verified');
  assert.equal(secondary.canonical, null);
  const depositOnly = { ...fixture, 'published-print': null, 'published-online': null, deposited: { 'date-parts': [[2025]] } };
  const dates = await harness({ record: depositOnly }).resolve(source);
  assert.notEqual(dates.verification_level, 'fully_metadata_verified');
  assert.equal(dates.canonical.year, null);
});

test('retraction and correction are independently recorded, while status service outage stays unknown', async () => {
  for (const [type, expected] of [['retraction', 'retracted'], ['correction', 'corrected'], ['expression-of-concern', 'expression_of_concern']]) {
    const result = await harness({ update: { DOI: doi, type, source: 'publisher' } }).resolve(source);
    assert.equal(result.verification_level, 'fully_metadata_verified');
    assert.equal(result.publication_status, expected);
    assert.equal(result.publication_notices[0].doi, noticeDoi);
  }
  const unrelated = await harness({ update: { DOI: noticeDoi, type: 'retraction' } }).resolve(source);
  assert.equal(unrelated.publication_status, 'unknown');
  const unavailable = await harness({ listStatus: 503 }).resolve(source);
  assert.equal(unavailable.publication_status, 'unknown');
});

test('only validated HTTPS links enter retrieval; unknown error messages stay private', async () => {
  for (const url of ['http://publisher.example.org', 'https://u:p@publisher.example.org',
    'https://127.0.0.1/a', 'https://[::1]', 'https://label.localhost/a', 'https://publisher.example.org:8443/a']) {
    assert.throws(() => validateAjrArticleUrl(url), /public HTTPS/u);
  }
  let requested = 0;
  const { resolve } = harness({ readPage: async () => {
    requested++;
    throw new Error('private diagnostic');
  } });
  await resolve({ kind: 'url', value: 'https://127.0.0.1/a' });
  assert.equal(requested, 0);
  const blocked = await resolve({ kind: 'url', value: publisher });
  assert.equal(requested, 1);
  assert.doesNotMatch(blocked.warnings.join(' '), /private diagnostic/u);
  assert.equal(blocked.evidence_level, 'substantive_evidence_unavailable');
  assert.equal(blocked.missing_doi, false);
  const link = await resolve({ kind: 'url', value: 'https://doi.org/' + doi });
  assert.equal(requested, 1);
  assert.equal(link.verification_level, 'fully_metadata_verified');
});

test('publisher article metadata identifies DOI; an abstract needs the recorded publisher location', async () => {
  const html = `<meta name="citation_doi" content="${doi}">
    <meta content="${title}" name="citation_title">
    <meta name="citation_abstract" content="This is the reported publisher abstract.">`;
  const bound = await harness({ record: { ...fixture, abstract: '' },
    readPage: async () => ({ finalUrl: publisher, html }),
  }).resolve({ kind: 'url', value: publisher });
  assert.equal(bound.requested_url, publisher);
  assert.equal(bound.final_url, publisher);
  assert.equal(bound.access_status, 'abstract_only');
  assert.equal(bound.blocks[0].locator, 'Publisher article abstract');
  const unknownPublisher = 'https://unknown.example.org/article';
  const unbound = await harness({ record: { ...fixture, abstract: '' },
    readPage: async () => ({ finalUrl: unknownPublisher, html }),
  }).resolve({ kind: 'url', value: unknownPublisher });
  assert.equal(unbound.access_status, 'metadata_only');
  const multiple = await harness({ readPage: async () => ({
    finalUrl: publisher, html: html + `<meta name="citation_doi" content="${noticeDoi}">`,
  }) }).resolve({ kind: 'url', value: publisher });
  assert.equal(multiple.canonical, null);
  assert.match(multiple.warnings.join(' '), /more than one article identifier/u);
  assert.equal(multiple.missing_doi, false);
  const missing = await harness({ readPage: async () => ({
    finalUrl: publisher, html: `<meta name="citation_title" content="${title}">`,
  }) }).resolve({ kind: 'url', value: publisher });
  assert.equal(missing.missing_doi, true);
});

test('opt-in DOI intake reads the abstract from the registered publisher page', async () => {
  const pageUrl = publisher + '/?locale=en';
  const abstract = 'The registered publisher describes the study and its results.';
  const html = `<meta name="citation_doi" content="${doi}">
    <meta name="citation_title" content="${title}">
    <meta name="dcterms.abstract" content="${abstract}">`;
  const requests = [];
  const { resolve } = harness({ record: { ...fixture, abstract: '' },
    readPage: async (url, signal, options) => {
      requests.push(url.href);
      assert.equal(signal.aborted, false);
      assert.equal(options.publisherAbstractOnly, true);
      return { finalUrl: pageUrl, html };
    },
  });
  assert.equal((await resolve(source)).access_status, 'metadata_only');
  assert.deepEqual(requests, []);
  for (const input of [source, { kind: 'url', value: 'https://doi.org/' + doi }]) {
    const result = await resolve({ ...input, retrievePublisherAbstract: true });
    assert.equal(result.canonical.doi, doi);
    assert.equal(result.final_url, pageUrl);
    assert.equal(result.access_status, 'abstract_only');
    assert.deepEqual(result.blocks, [{ locator: 'Publisher article abstract', text: abstract, level: 'abstract_supported' }]);
  }
  assert.deepEqual(requests, [publisher, publisher]);
});

test('opt-in publisher retrieval preserves metadata-only access on identity or abstract mismatch', async () => {
  const abstract = '<meta name="citation_abstract" content="This is the published abstract.">';
  const articleTitle = '<meta name="citation_title" content="' + title + '">';
  const articleDoi = '<meta name="citation_doi" content="' + doi + '">';
  const html = articleDoi + articleTitle + abstract;
  const pages = [
    { finalUrl: 'https://another.example.org/article', html },
    { finalUrl: publisher + '/another', html },
    { finalUrl: publisher, html: html.replace(doi, noticeDoi) },
    { finalUrl: publisher, html: html.replace(title, 'Another study') },
    { finalUrl: publisher, html: html.replace('citation_abstract', 'description') },
    { finalUrl: publisher, html: html + articleDoi.replace(doi, noticeDoi) },
  ];
  for (const page of pages) {
    const { resolve } = harness({ record: { ...fixture, abstract: '' }, readPage: async () => page });
    const result = await resolve({ ...source, retrievePublisherAbstract: true });
    assert.equal(result.verification_level, 'fully_metadata_verified');
    assert.equal(result.access_status, 'metadata_only');
    assert.deepEqual(result.blocks, []);
  }
});

test('document and direct PDF evidence need inspected matching DOI and title', async () => {
  const blocks = [
    { locator: 'PDF page 1', text: title + '\nhttps://doi.org/' + doi + '\nAccepted results have two examples.' },
    { locator: 'PDF page 2', text: 'The authors only report synthetic examples.' },
  ];
  const local = await harness().resolve({ kind: 'document', value: '', pages: 3, blocks });
  assert.equal(local.access_status, 'partial_text');
  assert.equal(local.blocks[1].level, 'full_text_supported');
  const complete = await harness().resolve({ kind: 'document', value: '', pages: 2, blocks });
  assert.equal(complete.access_status, 'full_text');
  const wrongTitle = await harness().resolve({
    kind: 'document', value: '', blocks: [{ locator: 'p. 1', text: 'Different title\nDOI: ' + doi }],
  });
  assert.equal(wrongTitle.access_status, 'abstract_only');
  assert.equal(wrongTitle.blocks[0].locator, 'Crossref abstract');
  const remote = await harness({
    readPage: async () => ({ finalUrl: publisher, pdf: new Uint8Array([37, 80, 68, 70]) }),
    extractPdf: async () => ({ blocks, pages: 2 }),
  }).resolve({ kind: 'url', value: publisher });
  assert.equal(remote.access_status, 'full_text');
  assert.equal(remote.canonical.doi, doi);
  assert.equal(remote.pages, 2);
});

const cover = { doi, title, author: 'Rivera', authors: ['Alma Rivera', 'Borin Abram'], year: 2025, journal, method: 'text' };
const coverInput = { kind: 'document', value: '', pages: 2, frontPage: cover,
  blocks: [{ locator: 'PDF page 1', text: 'Extracted article body and detailed study methods.' },
    { locator: 'PDF page 2', text: 'The authors describe two synthetic examples.' }] };

test('printed DOI uses independently read PDF fields and tolerates a recorded online publication year', async () => {
  const { resolve, calls } = harness();
  const result = await resolve({ ...coverInput, frontPage: { ...cover, year: 2024 } });
  assert.equal(result.front_page_lookup.method, 'printed_doi');
  assert.deepEqual(result.front_page_lookup.authors, cover.authors);
  assert.equal(result.front_page_lookup.status, 'matched');
  assert.equal(result.verification_level, 'fully_metadata_verified');
  assert.equal(result.verification.year, 2024);
  assert.equal(result.verification.year_match_status, 'alternate_publication_year_match');
  assert.equal(result.access_status, 'full_text');
  assert.equal(result.blocks.length, 2);
  assert.ok(!calls.some(href => new URL(href).searchParams.has('query.title')));
});

test('title search bounds requests, shares only bibliographic terms, and deduplicates identical DOI candidates', async () => {
  const { resolve, calls } = harness();
  const result = await resolve({ ...coverInput, frontPage: { ...cover, doi: '' } });
  assert.equal(result.front_page_lookup.method, 'title_search');
  assert.equal(result.front_page_lookup.status, 'matched');
  assert.equal(result.doi, doi);
  assert.equal(result.access_status, 'full_text');
  const searches = calls.map(href => new URL(href)).filter(url => url.searchParams.has('query.title'));
  assert.equal(searches.length, 1);
  assert.equal(searches[0].searchParams.get('query.title'), title);
  assert.equal(searches[0].searchParams.get('query.author'), cover.author);
  assert.equal(searches[0].searchParams.get('rows'), '5');
  assert.ok(calls.every(href => !decodeURIComponent(href).includes('Extracted article body')));
  const changed = await harness({ record: { ...fixture, title: ['A different article entirely'] } })
    .resolve({ ...coverInput, frontPage: { ...cover, doi: '' } });
  assert.equal(changed.front_page_lookup.status, 'conflict');
  assert.deepEqual(changed.blocks, []);
});

test('an ambiguous title search needs selection; an unoffered DOI is rejected', async () => {
  const { resolve, calls } = harness({ searchRecords: [fixture, { ...fixture, DOI: noticeDoi }] });
  const input = { ...coverInput, frontPage: { ...cover, doi: '' } };
  const pending = await resolve(input);
  assert.equal(pending.front_page_lookup.status, 'ambiguous');
  assert.deepEqual(pending.candidates.map(row => row.doi), [doi, noticeDoi]);
  assert.equal(calls.length, 1);
  assert.deepEqual(pending.blocks, []);
  assert.equal((await resolve({ ...input, confirmedDoi: '10.1000/other' })).front_page_lookup.status, 'conflict');
  assert.equal((await resolve({ ...input, confirmedDoi: doi })).front_page_lookup.status, 'matched');
  const none = await harness({ searchRecords: [{ ...fixture, title: ['Another study'] }] }).resolve(input);
  assert.equal(none.front_page_lookup.status, 'no_match');
  assert.equal(none.verification, null);
});

test('missing fields, a course brief citing an article, and conflicting printed identities never verify an upload', async () => {
  const { resolve, calls } = harness();
  const brief = await resolve({ ...coverInput, frontPage: null, blocks: [{ locator: 'PDF page 1',
    text: 'Course requirements. Read this paper: ' + title + ' DOI: ' + doi }] });
  assert.equal(brief.front_page_lookup.status, 'insufficient_details');
  assert.deepEqual(brief.front_page_lookup.authors, []);
  assert.equal(calls.length, 0);
  assert.equal(brief.missing_doi, true);
  const lacking = await resolve({ ...coverInput, frontPage: { ...cover, journal: '' } });
  assert.equal(lacking.front_page_lookup.status, 'insufficient_details');
  assert.equal(lacking.verification, null);
  const conflictingIds = await resolve({ ...coverInput, frontPage: { ...cover, ambiguousDoi: true } });
  assert.equal(conflictingIds.front_page_lookup.status, 'ambiguous');
  assert.equal(calls.length, 0);
  for (const changes of [{ author: 'Another' }, { journal: 'Another journal' }, { year: 2020 },
    { authors: ['Alma Rivera', 'Another Author'] }]) {
    const conflict = await resolve({ ...coverInput, frontPage: { ...cover, ...changes } });
    assert.equal(conflict.front_page_lookup.status, 'conflict');
    assert.equal(conflict.verification_level, 'rejected_or_unverified');
    assert.deepEqual(conflict.blocks, []);
  }
  const returnedMismatch = await harness({ record: { ...fixture, DOI: noticeDoi } }).resolve(coverInput);
  assert.equal(returnedMismatch.front_page_lookup.status, 'conflict');
  assert.equal(returnedMismatch.verification, null);
});

test('a malformed asserted DOI blocks verification before a printed DOI or title search can replace it', async () => {
  const { resolve, calls } = harness();
  for (const frontPage of [cover, { ...cover, doi: '' }]) {
    const result = await resolve({ ...coverInput, frontPage, confirmedDoi: '10.bad/incorrect' });
    assert.equal(result.front_page_lookup.status, 'conflict');
    assert.equal(result.verification_level, 'rejected_or_unverified');
    assert.equal(result.verification, null);
    assert.deepEqual(result.blocks, []);
    assert.match(result.warnings.join(' '), /supplied DOI is invalid/u);
  }
  assert.equal(calls.length, 0);
});

test('front-page search and verifier outages remain retryable and do not substitute registry evidence', async () => {
  const input = { ...coverInput, frontPage: { ...cover, doi: '' } };
  const failedSearch = await harness({ fetcher: async () => { throw new TypeError('network unavailable'); } }).resolve(input);
  assert.equal(failedSearch.front_page_lookup.status, 'unavailable');
  assert.equal(failedSearch.missing_doi, false);
  const timedOut = await harness({ verifyMetadata: async () => new Response(null, { status: 504 }) }).resolve(coverInput);
  assert.equal(timedOut.front_page_lookup.status, 'unavailable');
  assert.deepEqual(timedOut.blocks, []);
});

test('a verified scanned front page supports only an available abstract and preserves publication notices', async () => {
  const scanned = { ...coverInput, frontPage: { ...cover, method: 'ocr' }, coverAbstract: 'A clearly extracted abstract.', blocks: [] };
  const withRegistry = await harness().resolve(scanned);
  assert.equal(withRegistry.access_status, 'abstract_only');
  assert.equal(withRegistry.blocks[0].locator, 'Crossref abstract');
  const noRegistryAbstract = { record: { ...fixture, abstract: '' } };
  const result = await harness(noRegistryAbstract).resolve(scanned);
  assert.equal(result.front_page_lookup.status, 'matched');
  assert.equal(result.access_status, 'abstract_only');
  assert.deepEqual(result.blocks, [{ locator: 'PDF page 1, abstract (OCR)', text: scanned.coverAbstract, level: 'abstract_supported' }]);
  const empty = await harness(noRegistryAbstract).resolve({ ...scanned, coverAbstract: '' });
  assert.equal(empty.access_status, 'metadata_only');
  assert.deepEqual(empty.blocks, []);
  const retracted = await harness({ ...noRegistryAbstract, update: { DOI: doi, type: 'retraction' } }).resolve(scanned);
  assert.equal(retracted.publication_status, 'retracted');
});

const repositoryPdf = 'https://repository.example.org/article.pdf';
const alternativeRecord = { ...fixture, abstract: undefined };
const openLocation = { is_oa: true, pdf_url: repositoryPdf, license: 'cc-by' };

function alternatives({ identity = doi, licence = 'cc-by', abstract = '', useUnpaywall = false, unavailable = false,
  primary = alternativeRecord } = {}) {
  const inspected = [];
  const studio = harness({
    record: primary,
    contactEmail: 'fixture@example.org',
    secondary(url) {
      assert.ok(decodeURIComponent(url.pathname).endsWith(doi));
      if (unavailable) return new Response(null, { status: 503 });
      if (url.hostname === 'api.openalex.org' && !useUnpaywall) {
        return Response.json({ doi, title, best_oa_location: { ...openLocation, license: licence } });
      }
      if (url.hostname === 'api.unpaywall.org' && useUnpaywall) {
        return Response.json({ doi, title, is_oa: true, best_oa_location: { url_for_pdf: repositoryPdf, license: licence } });
      }
      if (url.hostname === 'api.semanticscholar.org' && abstract) {
        return Response.json({ externalIds: { DOI: doi }, title, abstract });
      }
      return new Response(null, { status: 404 });
    },
    async readPage(url) {
      inspected.push(url.href);
      if (url.href === publisher) throw new Error('Simulated publisher failure');
      assert.equal(url.href, repositoryPdf);
      return { finalUrl: url.href, pdf: Buffer.from('%PDF-fixture') };
    },
    async extractPdf() {
      return { pages: 2, frontPage: { doi: identity, title, year: 2025, journal, authors: ['Alma Rivera', 'Borin Abram'] },
        blocks: [{ locator: 'PDF page 1', text: 'Readable methods on the first page.' },
          { locator: 'PDF page 2', text: 'Readable results on the second page.' }] };
    },
  });
  return { ...studio, inspected };
}

test('consented DOI search finds licensed institutional PDF evidence after publisher failure', async () => {
  const studio = alternatives();
  const result = await studio.resolve({ ...source, retrievePublisherAbstract: true, searchAccessible: true });
  assert.deepEqual(studio.inspected, [publisher, repositoryPdf]);
  assert.equal(result.verification_level, 'fully_metadata_verified');
  assert.equal(result.access_status, 'full_text');
  assert.equal(result.blocks.length, 2);
  assert.equal(result.blocks[1].locator, 'PDF page 2');
  assert.deepEqual(result.evidence_source, { provider: 'OpenAlex', url: repositoryPdf, licence: 'cc-by' });
});

test('a licensed Unpaywall location is preferred over a registry abstract', async () => {
  const studio = alternatives({ useUnpaywall: true, primary: fixture });
  const result = await studio.resolve({ ...source, searchAccessible: true });
  assert.equal(result.access_status, 'full_text');
  assert.equal(result.evidence_source.provider, 'Unpaywall');
});

test('alternative copies require matching identity and a permitted licence', async () => {
  const conflict = alternatives({ identity: '10.1000/conflicting' });
  const rejected = await conflict.resolve({ ...source, searchAccessible: true });
  assert.equal(rejected.access_status, 'metadata_only');
  assert.deepEqual(rejected.blocks, []);
  assert.deepEqual(conflict.inspected, [repositoryPdf]);
  const unlicensed = alternatives({ licence: '' });
  const result = await unlicensed.resolve({ ...source, searchAccessible: true });
  assert.equal(result.access_status, 'metadata_only');
  assert.deepEqual(unlicensed.inspected, []);
  assert.match(result.warnings.join(' '), /PDF without a licence that permits passage sharing/u);
});

test('DOI search can fall back to a separately identified Semantic Scholar abstract', async () => {
  const studio = alternatives({ abstract: 'The study reports findings from a survey.', licence: '' });
  const result = await studio.resolve({ ...source, searchAccessible: true });
  assert.equal(result.access_status, 'abstract_only');
  assert.equal(result.blocks[0].level, 'abstract_supported');
  assert.equal(result.evidence_source.provider, 'Semantic Scholar');
  assert.match(result.warnings.join(' '), /PDF without a licence that permits passage sharing/u);
});

test('missing consent skips alternative lookups and provider outages preserve metadata-only evidence', async () => {
  const studio = alternatives({ unavailable: true });
  const withoutConsent = await studio.resolve(source);
  assert.equal(withoutConsent.access_status, 'metadata_only');
  assert.ok(studio.calls.every(url => !/openalex|unpaywall|semanticscholar/.test(url)));
  const outage = await studio.resolve({ ...source, searchAccessible: true });
  assert.equal(outage.access_status, 'metadata_only');
  assert.deepEqual(outage.blocks, []);
  assert.ok(outage.warnings.some(message => message.includes('temporarily unavailable')));
  assert.match(outage.warnings.join(' '), /OpenAlex lookup failed \(HTTP 503\)/u);
  assert.match(outage.warnings.join(' '), /Semantic Scholar lookup failed \(HTTP 503\)/u);
});

test('a repository landing page supplies an abstract only when its own DOI and title match', async () => {
  const landing = 'https://repository.example.org/items/fixture';
  const studio = harness({
    record: alternativeRecord,
    secondary(url) {
      if (url.hostname !== 'api.openalex.org') return new Response(null, { status: 404 });
      return Response.json({ doi, title, best_oa_location: { is_oa: true, landing_page_url: landing } });
    },
    async readPage(url) {
      assert.equal(url.href, landing);
      return { finalUrl: landing, html: '<head>' +
        '<meta name="citation_doi" content="' + doi + '">' +
        '<meta name="citation_title" content="' + title + '">' +
        '<meta name="dcterms.abstract" content="A verified institutional abstract."></head>' };
    }
  });
  const result = await studio.resolve({ ...source, searchAccessible: true });
  assert.equal(result.access_status, 'abstract_only');
  assert.equal(result.evidence_source.url, landing);
  assert.equal(result.blocks[0].text, 'A verified institutional abstract.');
});

test('a retraction blocks alternative evidence search even when consent was supplied', async () => {
  const studio = harness({ record: alternativeRecord, update: { DOI: doi, type: 'retraction' } });
  const result = await studio.resolve({ ...source, searchAccessible: true });
  assert.equal(result.publication_status, 'retracted');
  assert.deepEqual(result.blocks, []);
  assert.ok(studio.calls.every(url => !/openalex|unpaywall|semanticscholar/.test(url)));
});
