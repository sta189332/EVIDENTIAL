const excludedType = /preprint|editorial|commentary|letter|review|meta.analysis|protocol|retract|correction|errat|posted.content/i;
const design = /\b(randomi[sz]ed|cohort|cross.sectional|case.control|regression|experiment|interview|survey|quasi.experimental|simulation|panel data|time.series analysis)\b/i;
const data = /\b(participants|patients|observations|samples?|datasets?|respondents|records|interviews|replications|simulated series)\b/i;
const findings = /\b(results|found|estimated|confidence interval|odds ratio|statistically significant|we observed|we show|mean squared error)\b/i;
const stop = new Set('a an and are as at between by does effect for from how in is it of on or relationship the to what when whether which with'.split(' '));
const words = value => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const terms = value => [...new Set(words(value).filter(word => word.length > 1 && !stop.has(word)))];
const plain = value => String(value || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const doi = value => /^10\.\d{4,9}\/\S+$/i.test(value || '') ? value.toLowerCase() : '';
const forecastingAccuracy = /\bforecast(?:ing)? (?:accuracy|errors?|performance|skill)\b/i;
const forecastMetrics = /\b(?:out[- ]of[- ]sample (?:forecast|predictive) (?:accuracy|errors?|performance)|mean (?:absolute|squared) (?:forecast )?errors?|root mean squared errors?|rmse|mape|mae)\b/i;
const macroeconomic = /\b(?:macroeconom\w*|gdp|gross domestic product|inflation|consumer prices?|unemployment|industrial production|aggregate output)\b/i;
const healthOutcome = /\b(?:conjunctivitis|respiratory tract infections?|disease burden|hospital admissions?|covid[- ]19 deaths?|sars[- ]cov[- ]2 deaths?)\b/i;
const multistep = /\b(?:multi[- ](?:step|horizon|period)|multiple (?:forecast )?horizons|(?:[2-9]|\d{2,}|two|three|four|five|six|seven|eight) or more steps?|[2-9]\s*[- ]\s*(?:steps?|weeks?|months?|quarters?|years?)[- ]ahead|\d+\s*[-–]\s*\d+\s*(?:steps?|weeks?|months?|quarters?|years?)\s+ahead)\b/i;
const oneStepOnly = /\b(?:only one[- ]step|one[- ]step[- ]ahead (?:forecasts? )?only|exclusively one[- ]step)\b/i;

export function forecastScope(scope) {
  return {
    accuracy: forecastingAccuracy.test(scope.outcome),
    macro: /\bmacroeconom\w*\b/i.test(scope.problem),
    horizon: /\b(?:multi[- ](?:step|horizon|period)|multiple (?:forecast )?horizons)\b/i.test(scope.problem),
    nonstationary: /\bnon[- ]?stationar\w*\b/i.test(scope.problem)
  };
}

export function validateScope(input, year = new Date().getUTCFullYear()) {
  const scope = {};
  for (const [key, max] of Object.entries({ field: 100, subfield: 120, problem: 480, factor: 100, outcome: 100 })) {
    const value = typeof input?.[key] === 'string' ? input[key].trim().replace(/\s+/g, ' ') : '';
    if (!terms(value).length || value.length > max) throw new Error('Complete the field, sub-field, target problem and both search concepts.');
    scope[key] = value;
  }
  if (terms(scope.factor).sort().join() === terms(scope.outcome).sort().join()) throw new Error('Enter two distinct search concepts.');
  for (const key of ['from', 'to']) {
    if (!/^\d{4}$/.test(String(input[key] ?? ''))) throw new Error('Enter a four-digit publication year.');
    scope[key] = Number(input[key]);
  }
  if (scope.from < 1900 || scope.to > year || scope.from > scope.to) throw new Error('Check the publication year range.');
  return Object.freeze(scope);
}

export function plan(scope) {
  const crossref = new URL('https://api.crossref.org/works');
  const boundary = terms(scope.problem).slice(0, 18).join(' ');
  crossref.search = new URLSearchParams({
    'query.bibliographic': [scope.factor, scope.outcome, scope.subfield, boundary].join(' '),
    filter: `from-pub-date:${scope.from}-01-01,until-pub-date:${scope.to}-12-31,type:journal-article`,
    rows: '20'
  });
  const openAlex = new URL('https://api.openalex.org/works');
  const constraints = forecastScope(scope);
  const phrase = value => '"' + terms(value).join(' ') + '"';
  const outcome = constraints.accuracy
    ? '(' + phrase(scope.outcome) + ' OR "forecast accuracy" OR "forecast errors" OR "forecast performance" OR RMSE)'
    : phrase(scope.outcome);
  const context = constraints.macro ? ' AND (macroeconomic OR GDP OR inflation OR unemployment OR "industrial production")' : '';
  openAlex.search = new URLSearchParams({
    search: phrase(scope.factor) + ' AND ' + outcome + context,
    filter: `from_publication_date:${scope.from}-01-01,to_publication_date:${scope.to}-12-31,type:article`,
    per_page: '20'
  });
  return [{ index: 'Crossref', url: crossref }, { index: 'OpenAlex', url: openAlex }];
}

function indexedAbstract(index) {
  if (!index || typeof index !== 'object' || Array.isArray(index)) return '';
  const tokens = [];
  for (const [word, positions] of Object.entries(index)) {
    if (!Array.isArray(positions)) continue;
    for (const position of positions) {
      if (Number.isInteger(position) && position >= 0 && position < 5000) tokens[position] = word;
    }
  }
  return plain(tokens.join(' ')).slice(0, 24000);
}

function fromOpenAlex(row) {
  const source = row.primary_location?.source;
  const authors = (row.authorships || []).map(item => plain(item.author?.display_name)).filter(Boolean);
  return {
    title: plain(row.title), journal: plain(source?.display_name), year: row.publication_year,
    author: authors[0] || '', authors,
    type: row.is_retracted ? 'retracted' : row.type === 'article' && source?.type === 'journal' ? 'journal-article' : row.type || '',
    abstract: indexedAbstract(row.abstract_inverted_index), abstractLocator: 'OpenAlex indexed abstract',
    doi: doi(row.doi?.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')), index: 'OpenAlex',
    journalInDoaj: source?.type === 'journal' && source.is_in_doaj === true
  };
}

function normalise(payload, index) {
  if (index === 'Crossref') {
    if (!Array.isArray(payload?.message?.items)) throw new Error('Unexpected index response');
    return payload.message.items.map(row => ({
      title: plain(row.title?.[0]), journal: plain(row['container-title']?.[0]),
      year: row.published?.['date-parts']?.[0]?.[0] || row.issued?.['date-parts']?.[0]?.[0] || row['published-online']?.['date-parts']?.[0]?.[0],
      author: plain(row.author?.[0]?.family || row.author?.[0]?.name),
      authors: (row.author || []).map(item => plain(item.name || [item.given, item.family].filter(Boolean).join(' '))).filter(Boolean),
      type: [row.type, row.subtype, ...(row['update-to'] || []).map(update => update.type)].filter(Boolean).join(' '),
      abstract: plain(row.abstract), abstractLocator: 'Crossref indexed abstract', doi: doi(row.DOI), issns: row.ISSN || [], index,
      reviewLink: Boolean(row.relation?.['has-review']?.some(review => review['id-type'] === 'doi' && doi(review.id)))
    }));
  }
  if (!Array.isArray(payload?.results)) throw new Error('Unexpected index response');
  return payload.results.map(fromOpenAlex);
}

export function screen(record, scope) {
  const commentaryTitle = /^(editorial\b|commentary\b|letter to the editor\b|response to\b|reply to\b|retraction\b|correction\b)/i;
  if (!record.title || !record.journal || !/journal.article/i.test(record.type) || excludedType.test(record.type) || commentaryTitle.test(record.title)) {
    return { status: 'excluded', reason: 'Publication type fails screening.' };
  }
  if (!(record.year >= scope.from && record.year <= scope.to)) return { status: 'excluded', reason: 'Publication year falls outside the scope.' };
  const text = `${record.title} ${record.abstract}`;
  const vocabulary = new Set(words(text));
  const matches = value => terms(value).every(word => vocabulary.has(word) || vocabulary.has(word + 's') || vocabulary.has(word.replace(/s$/, '')));
  const constraints = forecastScope(scope);
  const hasMacroContext = macroeconomic.test(text);
  if (constraints.macro && healthOutcome.test(record.title) && !macroeconomic.test(record.title)) {
    return { status: 'excluded', reason: 'The study forecasts a health outcome outside the macroeconomic scope.' };
  }
  if (constraints.horizon && oneStepOnly.test(text) && !multistep.test(text)) {
    return { status: 'excluded', reason: 'The study evaluates one-step forecasts only.' };
  }
  const factorMatches = matches(scope.factor);
  const outcomeMatches = matches(scope.outcome) || (constraints.accuracy && (forecastingAccuracy.test(text) || forecastMetrics.test(text)));
  if (!factorMatches || !outcomeMatches) {
    if (constraints.accuracy && constraints.macro && hasMacroContext && factorMatches && /\bforecast\w*\b/i.test(text)) {
      return { status: 'review', reason: 'Check whether the study evaluates forecast accuracy.' };
    }
    return record.abstract
      ? { status: 'excluded', reason: 'The title and abstract do not cover both search concepts.' }
      : { status: 'review', reason: 'The index supplies no abstract to verify both search concepts.' };
  }
  if (constraints.macro && !hasMacroContext) return { status: 'review', reason: 'Check whether the study forecasts macroeconomic time series.' };
  if (constraints.horizon && !multistep.test(text)) return { status: 'review', reason: 'Check whether evaluation covers multiple forecast horizons.' };
  if (constraints.nonstationary && !/\b(?:non[- ]?stationar\w*|unit roots?|integrated of order one)\b/i.test(text)) {
    return { status: 'review', reason: 'Check whether the study addresses non-stationarity.' };
  }
  const scopeTerms = terms(scope.problem).filter(word => !terms(scope.factor + ' ' + scope.outcome).includes(word));
  if (scopeTerms.length && !scopeTerms.some(word => vocabulary.has(word))) return { status: 'review', reason: 'Check relevance to the exact target problem.' };
  if (!record.abstract || !design.test(record.abstract) || !data.test(record.abstract) || !findings.test(record.abstract)) {
    return { status: 'review', reason: 'Check the study design, data and results in the full text.' };
  }
  if (!record.peerReview) return { status: 'review', reason: 'Check the peer-review policy for this article.' };
  return { status: 'retained', reason: 'The abstract reports empirical results and covers both search concepts.' };
}

async function json(url, fetcher) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(8000), headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error('Index unavailable');
  return response.json();
}

export async function recoverAbstract(record, scope, resolve) {
  const checked = await resolve({
    kind: 'doi', value: record.doi, confirmedDoi: record.doi, retrievePublisherAbstract: true,
    candidate: { doi: record.doi, title: record.title, journal: record.journal, author: record.author, year: record.year }
  });
  if (checked.doi !== record.doi || checked.canonical?.doi !== record.doi ||
      checked.verification_level !== 'fully_metadata_verified' || !checked.verification?.step_b_eligible ||
      checked.publication_status !== 'no_known_notice' || checked.evidence_level !== 'abstract_supported') {
    return { updated: false, message: checked.warnings?.[0] || 'No verified abstract was available. Upload an authorised copy to continue.' };
  }
  const block = checked.blocks.find(item => item.level === 'abstract_supported' && item.text?.trim());
  if (!block) return { updated: false, message: 'No verified abstract was available. Upload an authorised copy to continue.' };
  Object.assign(record, { abstract: block.text, abstractLocator: block.locator,
    metadataVerification: checked.verification_level, metadataSource: checked.verification.verification_source });
  Object.assign(record, screen(record, scope));
  record.originalReason = record.reason;
  return { updated: true, message: 'Verified abstract retrieved and screened.' };
}

export async function retrieve(scope, fetcher = fetch, openAlexKey = '') {
  const queries = plan(scope);
  const openAlexJson = url => {
    const request = new URL(url);
    if (openAlexKey) request.searchParams.set('api_key', openAlexKey);
    return json(request, fetcher);
  };
  const settled = await Promise.allSettled(queries.map(async query => normalise(
    await (query.index === 'OpenAlex' ? openAlexJson(query.url) : json(query.url, fetcher)), query.index
  )));
  const records = new Map();
  const indexes = settled.map((result, position) => {
    if (result.status === 'rejected') return { index: queries[position].index, status: 'unavailable', count: 0 };
    for (const record of result.value) {
      const key = record.doi || `${words(record.title).join(' ')}:${record.year}`;
      const previous = records.get(key);
      const longer = previous && previous.abstract.length >= record.abstract.length ? previous : record;
      records.set(key, previous ? {
        ...previous, abstract: longer.abstract, abstractLocator: longer.abstractLocator,
        authors: previous.authors.length >= record.authors.length ? previous.authors : record.authors,
        reviewLink: previous.reviewLink || record.reviewLink,
        journalInDoaj: previous.journalInDoaj || record.journalInDoaj,
        type: previous.type + ' ' + record.type, index: previous.index + ', ' + record.index
      } : record);
    }
    return { index: queries[position].index, status: 'available', count: result.value.length };
  });
  const candidates = [...records.values()];
  const needsLookup = candidates.filter(item => item.doi && (!item.abstract || (!item.reviewLink && !item.journalInDoaj)));
  const batchable = needsLookup.filter(item => !/[|,]/.test(item.doi));
  if (batchable.length) {
    const lookup = new URL('https://api.openalex.org/works');
    lookup.search = new URLSearchParams({ filter: 'doi:' + batchable.map(item => item.doi).join('|'), per_page: String(batchable.length) });
    const extra = await openAlexJson(lookup).then(data => normalise(data, 'OpenAlex')).catch(() => []);
    for (const item of extra) {
      const candidate = batchable.find(record => record.doi === item.doi);
      if (!candidate) continue;
      if (item.type === 'retracted') candidate.type += ' retracted';
      candidate.journalInDoaj ||= item.journalInDoaj;
      if (!candidate.abstract && item.abstract) {
        candidate.abstract = item.abstract;
        candidate.abstractLocator = item.abstractLocator;
      }
    }
  }
  const missing = candidates.filter(item => item.doi && !item.abstract);
  for (let offset = 0; offset < missing.length; offset += 8) {
    await Promise.all(missing.slice(offset, offset + 8).map(async record => {
      const url = new URL('https://api.crossref.org/works/' + encodeURIComponent(record.doi));
      const response = await json(url, fetcher).catch(() => null);
      if (doi(response?.message?.DOI) !== record.doi) return;
      const [extra] = normalise({ message: { items: [response.message] } }, 'Crossref');
      record.abstract = extra.abstract;
      record.abstractLocator = extra.abstractLocator;
      record.reviewLink ||= extra.reviewLink;
      if (excludedType.test(extra.type)) record.type += ' ' + extra.type;
    }));
  }
  const outcomes = candidates.map(record => {
    if (record.reviewLink) record.peerReview = 'Crossref links to a review record.';
    else if (record.journalInDoaj) record.peerReview = 'OpenAlex records the journal as listed in DOAJ.';
    record.abstractLookup = record.abstract ? 'available' : record.doi ? 'no_abstract_recovered' : 'doi_unavailable';
    return { ...record, ...screen(record, scope), url: record.doi ? 'https://doi.org/' + encodeURI(record.doi).replace(/[?#]/g, encodeURIComponent) : '' };
  });
  return { indexes, queries: queries.map(({ index, url }) => ({ index, url: url.href })), outcomes };
}
