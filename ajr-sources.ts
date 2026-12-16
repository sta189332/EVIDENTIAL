import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { parseReferences } from './reference-input.mjs';
import { extractDocument, maxDocumentBytes } from './ajr-documents.mjs';
import { isDoi, normaliseDoi } from './metadata-verifier/policy.ts';
import { internalVerificationRequest } from './metadata-verifier/service.ts';
import { createTransport, readBytes } from './metadata-verifier/transport.ts';
import type { ProviderTrace, Verification } from './metadata-verifier/contracts.ts';

type Data = Record<string, unknown>;
type Candidate = { doi: string; title: string; author: string; journal: string; year: number | null };
type ContentBlock = { locator: string; text: string; page?: number; paragraph?: number; section?: string;
  printedPage?: number | null; method?: string };
type PageCoverage = { page: number; status: string; method: string; printedPage?: number | null;
  confidence?: number | null; uncertainNumericLines?: number; reason?: string | null };
type DocumentCoverage = { pageStatus?: PageCoverage[]; sections?: string[] };
const completePages = (coverage: DocumentCoverage, blocks: ContentBlock[], pages: number) =>
  pages > 0 && (coverage.pageStatus
    ? coverage.pageStatus.length === pages && coverage.pageStatus.every(page => page.status === 'readable')
    : new Set(blocks.map(block => block.page ?? block.locator)).size === pages);

type EvidenceLocator = ContentBlock & { level: 'abstract_supported' | 'full_text_supported' };
type Author = { family?: string; given?: string; literal?: string };
type FrontPage = Partial<Candidate> & { authors?: string[]; ambiguousDoi?: boolean; method?: 'text' | 'ocr' };
type FrontPageCheck = Candidate & {
  authors: string[];
  method: 'printed_doi' | 'title_search' | 'none';
  status: 'matched' | 'ambiguous' | 'no_match' | 'insufficient_details' | 'unavailable' | 'conflict';
};
type PublicationStatus = 'no_known_notice' | 'corrected' | 'expression_of_concern' | 'retracted' | 'withdrawn' | 'unknown';
type Notice = { status: PublicationStatus; doi: string | null; source: string; reported_type: string };
type Canonical = Candidate & {
  authors: Author[];
  volume: string;
  issue: string;
  page: string;
  articleNumber: string;
  provider: 'Crossref' | 'DataCite';
  type: string;
  abstract: string;
  url: string;
  publisher_url: string;
  relationships: { relation: string; doi: string }[];
};
type SourceInput = DocumentCoverage & {
  kind: 'doi' | 'citation' | 'url' | 'document';
  value: string;
  candidate?: Partial<Candidate>;
  confirmedDoi?: string;
  blocks?: ContentBlock[];
  pages?: number;
  frontPage?: FrontPage | null;
  coverAbstract?: string;
  retrievePublisherAbstract?: boolean;
  searchAccessible?: boolean;
  remainingPages?: number;
};

const maxLookupBytes = 1_048_576;
const maxWebpageBytes = 524_288;
const checkTimeout = 15_000;
const publisherAbstractTimeout = 3_000;
const listLimit = 30;
const doiLabel = /(?:\bdoi\s*:\s*|https?:\/\/(?:dx\.)?doi\.org\/)(10\.\d{4,}(?:\.\d+)*\/[^\s<>"“”]+)/giu;
class ArticleLinkError extends Error {
  restricted = false;
}

function object(value: unknown): Data {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown, maximum = 1_024): string {
  const item = Array.isArray(value) ? value[0] : value;
  return typeof item === 'string' && item.length <= maximum ? item.trim() : '';
}

function entities(value: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', nbsp: ' ', quot: '"', apos: "'" };
  return value.replace(/&(amp|lt|gt|nbsp|quot|apos|#\d{1,7}|#x[\da-f]{1,6});/giu, (entity, key: string) => {
    if (key[0] !== '#') return named[key.toLowerCase()] ?? entity;
    const point = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : entity;
  });
}

function plainText(value: string) {
  return entities(value.replace(/<[^<>]{1,2048}>/gu, ' ')).replace(/\s+/gu, ' ').trim();
}

function comparison(value: string) {
  return plainText(value).normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function titleWords(value: string) {
  return plainText(value).normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function indexedAbstract(value: unknown) {
  const words = Object.entries(object(value));
  if (!words.length || words.length > 2_000) return '';
  const ordered: string[] = [];
  let count = 0;
  for (const [word, places] of words) {
    if (!word || word.length > 100 || !Array.isArray(places)) return '';
    for (const position of places) {
      if (!Number.isInteger(position) || position < 0 || position >= 3_000 || ordered[position] !== undefined) return '';
      ordered[position] = word;
      count++;
    }
  }
  return ordered.length === count ? plainText(text(ordered.join(' '), 16_000)) : '';
}

function doiOf(value: unknown): string {
  const doi = normaliseDoi(text(value, 2_100)).toLowerCase();
  return isDoi(doi) ? doi : '';
}

function yearOf(value: unknown): number | null {
  const year = typeof value === 'string' && /^\d{4}$/u.test(value) ? Number(value) : value;
  return typeof year === 'number' && Number.isInteger(year) && year >= 1000 && year <= 3000 ? year : null;
}

function dateParts(value: unknown): number | null {
  return yearOf(list(list(object(value)['date-parts'])[0])[0]);
}

function authorList(values: unknown, familyKey: string, givenKey: string): Author[] {
  const authors = list(values);
  if (!authors.length || authors.length > 200) return [];
  const ordered: (Author | null)[] = authors.map(value => {
    const row = object(value);
    const family = text(row[familyKey]);
    const given = text(row[givenKey]);
    const literal = text(row.name);
    return family ? { family, ...(given && { given }) } : literal ? { literal } : null;
  });
  return ordered.every(author => author !== null) ? ordered : [];
}

function relatedDois(records: [string, unknown][]): { relation: string; doi: string }[] {
  return records.flatMap(([relation, value]) => {
    const doi = doiOf(value);
    return doi && /(?:version|supplement|preprint|update)/iu.test(relation) ? [{ relation, doi }] : [];
  }).slice(0, 30);
}

function crossref(body: Data, doi: string): Canonical {
  const authors = authorList(body.author, 'family', 'given');
  return {
    doi, authors, author: authors[0]?.family || authors[0]?.literal || '',
    title: text(body.title, 4_096),
    journal: text(body['container-title']) || text(body['short-container-title']),
    year: dateParts(body['published-print']) ?? dateParts(body['published-online']) ?? dateParts(body.published) ?? dateParts(body.issued),
    volume: text(body.volume, 100), issue: text(body.issue, 100), page: text(body.page, 100),
    articleNumber: text(body['article-number'], 100), type: text(body.type, 100),
    abstract: plainText(text(body.abstract, 16_000)), provider: 'Crossref', url: 'https://doi.org/' + doi,
    publisher_url: text(object(object(body.resource).primary).URL, 4_096),
    relationships: relatedDois(Object.entries(object(body.relation)).flatMap(([relation, records]) =>
      list(records).map(record => [relation, object(record).id]))),
  };
}

function datacite(body: Data, doi: string): Canonical {
  const authors = authorList(body.creators, 'familyName', 'givenName');
  const journal = object(body.container);
  const years = new Set(list(body.dates).filter(value => object(value).dateType === 'Issued')
    .map(value => yearOf(/^(\d{4})(?:-\d{2}(?:-\d{2})?)?$/u.exec(text(object(value).date))?.[1]))
    .filter(year => year !== null));
  const abstract = list(body.descriptions).find(value => object(value).descriptionType === 'Abstract');
  const firstPage = text(journal.firstPage, 100);
  const lastPage = text(journal.lastPage, 100);
  return {
    doi, authors, author: authors[0]?.family || authors[0]?.literal || '',
    title: text(object(list(body.titles)[0]).title, 4_096) || text(body.title, 4_096),
    journal: text(journal.title),
    year: yearOf(body.publicationYear) ?? (years.size === 1 ? years.values().next().value ?? null : null),
    volume: text(journal.volume, 100), issue: text(journal.issue, 100),
    page: firstPage && lastPage ? firstPage + '–' + lastPage : firstPage,
    articleNumber: '', type: text(object(body.types).resourceTypeGeneral, 100),
    abstract: plainText(text(object(abstract).description, 16_000)), provider: 'DataCite', url: 'https://doi.org/' + doi,
    publisher_url: text(body.url, 4_096),
    relationships: relatedDois(list(body.relatedIdentifiers).map(value => {
      const relation = object(value);
      return [text(relation.relationType, 100), relation.relatedIdentifier];
    })),
  };
}

function candidate(value: Partial<Candidate> | null | undefined): Candidate {
  return {
    doi: doiOf(value?.doi), title: text(value?.title, 4_096), author: text(value?.author),
    journal: text(value?.journal), year: yearOf(value?.year),
  };
}

function doiFromPath(url: URL) {
  try {
    const pathname = decodeURIComponent(url.pathname);
    if (['doi.org', 'dx.doi.org'].includes(url.hostname) && !url.search && !url.hash) return doiOf(pathname.slice(1));
    return '';
  } catch { return ''; }
}

function labelledDois(text: string) {
  return new Set([...text.matchAll(doiLabel)].map(match => {
    const token = match[1].replace(/[.,;]+$/u, '');
    const closes = token.match(/\)/gu)?.length ?? 0;
    const opens = token.match(/\(/gu)?.length ?? 0;
    return doiOf(closes > opens ? token.replace(/\)$/u, '') : token);
  }).filter(Boolean));
}

function citationConflict(citation: { authorText?: string; publicationDetails?: string } | null, canonical: Canonical) {
  if (!citation) return '';
  const presented = citation.authorText?.trim();
  if (presented && canonical.authors.length) {
    const formatted = /(?:^|,\s*|[&…]\s*|\.\.\.\s*)([^,;&…]+?),\s*((?:\p{L}\.\s*(?:-\s*)?)+)/gu;
    const names = [...presented.matchAll(formatted)].map(match => ({
      family: comparison(match[1]), initials: comparison(match[2]),
    }));
    const remainder = presented.replace(formatted, '').replace(/[,;.\s&…]/gu, '');
    if (names.length && !remainder && !/…|\.\.\./u.test(presented)) {
      const matches = names.length === canonical.authors.length && names.every((name, index) => {
        const author = canonical.authors[index];
        const initials = author.given?.match(/(?:^|[\s-])(\p{L})/gu)?.join('') ?? '';
        return name.family === comparison(author.family || author.literal || '') &&
          (!initials || comparison(initials) === name.initials);
      });
      if (!matches) return 'The submitted ordered author list conflicts with the authoritative record.';
    }
  }
  const details = /^(\d{1,4})(?:\s*\(([^()]+)\))?(?:\s*,\s*(.+))?$/u.exec(citation.publicationDetails?.trim() ?? '');
  if (details) {
    const normalise = (value: string) => value.trim().toLowerCase().replace(/\s+/gu, '').replace(/[–—]/gu, '-');
    const [, volume, issue, locator] = details;
    if ((canonical.volume && normalise(volume) !== normalise(canonical.volume)) ||
        (issue && canonical.issue && normalise(issue) !== normalise(canonical.issue)) ||
        (locator && (canonical.articleNumber || canonical.page) &&
          ![canonical.articleNumber, canonical.page].some(value => value &&
            normalise(locator.replace(/^article\s+/iu, '')) === normalise(value)))) {
      return 'The submitted volume, issue, pages or article number conflict with the authoritative record.';
    }
  }
  return '';
}

function samePrintedAuthors(printed: string[], canonical: Author[]) {
  if (printed.length !== canonical.length) return false;
  return printed.every((name, index) => {
    const marked = titleWords(name);
    const { given = '', family = '', literal = '' } = canonical[index];
    if (literal || !family || !given) return marked === titleWords(literal || family);
    const familyWords = titleWords(family);
    if (!marked.endsWith(' ' + familyWords)) return false;
    const first = marked.slice(0, -familyWords.length).trim().split(' ');
    const registered = titleWords(given).split(' ');
    return first.length <= registered.length && first.every((part, position) =>
      part === registered[position] || (part.length === 1 && registered[position].startsWith(part)) ||
      (registered[position].length === 1 && part.startsWith(registered[position])));
  });
}

const forbiddenAddresses = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) forbiddenAddresses.addSubnet(address, bits, 'ipv4');

export function validateAjrArticleUrl(value: string) {
  if (value.length > 4_096) throw new ArticleLinkError('The article link is too long.');
  let url: URL;
  try { url = new URL(value); } catch { throw new ArticleLinkError('Enter a public HTTPS article link.'); }
  const host = url.hostname;
  if (url.protocol !== 'https:' || url.username || url.password || url.port || isIP(host) ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu.test(host) || /\.(?:local|localhost|internal|test|invalid|onion)$/iu.test(host)) {
    throw new ArticleLinkError('Enter a public HTTPS article link with a named host.');
  }
  return url;
}

function boundedLookup(host: string, signal: AbortSignal) {
  return new Promise<{ address: string; family: number }[]>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.throwIfAborted();
    signal.addEventListener('abort', abort, { once: true });
    void lookup(host, { all: true }).then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

type Page = { finalUrl: string; html: string; pdf?: never } | { finalUrl: string; pdf: Uint8Array; html?: never };
type PageOptions = { publisherAbstractOnly?: boolean; boundLocation?: boolean };

function samePublisherLocation(recorded: URL, inspected: URL) {
  return recorded.origin === inspected.origin &&
    recorded.pathname.replace(/\/$/u, '') === inspected.pathname.replace(/\/$/u, '');
}

async function readPublicPage(initialUrl: URL, signal: AbortSignal, { publisherAbstractOnly = false, boundLocation = publisherAbstractOnly }: PageOptions = {}): Promise<Page> {
  let url = initialUrl;
  for (let hop = 0; hop <= 3; hop++) {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(checkTimeout)]);
    const addresses = (await boundedLookup(url.hostname, bounded)).filter(address => address.family === 4);
    bounded.throwIfAborted();
    // Pin the verified IPv4 address, disable pooling, and keep normal TLS hostname validation.
    if (!addresses.length || addresses.some(address => forbiddenAddresses.check(address.address, 'ipv4'))) {
      throw new ArticleLinkError('The article host does not expose a supported public address.');
    }
    const address = addresses[0].address;
    const result = await new Promise<{ redirect?: string; html?: string; pdf?: Uint8Array }>((resolve, reject) => {
      const req = request(url, {
        method: 'GET', agent: false, signal: bounded, maxHeaderSize: 16_384,
        headers: { Accept: publisherAbstractOnly ? 'text/html' : 'text/html, application/pdf', 'User-Agent': 'EVIDENTIAL-AJR/1.0' },
        lookup: (_host, options, callback) => {
          if (typeof options === 'object' && options.all) callback(null, [{ address, family: 4 }]);
          else callback(null, address, 4);
        },
      }, response => {
        const status = response.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && typeof response.headers.location === 'string') {
          resolve({ redirect: response.headers.location });
          response.destroy();
          return;
        }
        if ([401, 403, 451].includes(status)) {
          const error = new ArticleLinkError('Access to the article page is restricted.');
          error.restricted = true;
          reject(error);
          response.destroy();
          return;
        }
        const type = response.headers['content-type'] || '';
        const pdf = !publisherAbstractOnly && /^application\/pdf\b/iu.test(type);
        const maximum = pdf ? maxDocumentBytes : maxWebpageBytes;
        if (status !== 200 || (!pdf && !/^text\/html\b/iu.test(type)) ||
            Number(response.headers['content-length']) > maximum || response.headers['content-encoding']) {
          reject(new ArticleLinkError('The article page cannot be inspected. Try its DOI or an authorised upload.'));
          response.destroy();
          return;
        }
        const chunks: Uint8Array[] = [];
        let size = 0;
        response.on('data', (chunk: Uint8Array) => {
          size += chunk.byteLength;
          if (size > maximum) {
            reject(new ArticleLinkError('The article page exceeds the inspection limit.'));
            response.destroy();
          } else chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('aborted', () => reject(new ArticleLinkError('The article page could not be read completely.')));
        response.on('end', () => {
          const body = Buffer.concat(chunks);
          resolve(pdf ? { pdf: body } : { html: body.toString('utf8') });
        });
      });
      req.on('error', reject);
      req.end();
    });
    if (result.html !== undefined) return { finalUrl: url.href, html: result.html };
    if (result.pdf !== undefined) return { finalUrl: url.href, pdf: result.pdf };
    if (!result.redirect || hop === 3) throw new ArticleLinkError('The article page exceeded the redirect limit.');
    url = validateAjrArticleUrl(new URL(result.redirect, url).href);
    if (boundLocation && !samePublisherLocation(initialUrl, url)) {
      throw new ArticleLinkError('The registered publisher link redirected to a different location.');
    }
  }
  throw new ArticleLinkError('The article page could not be inspected.');
}

function pageMetadata(html: string, explicitAbstractTags = false): { value: Candidate; multipleDois: boolean; abstract: string } {
  const meta = new Map<string, string[]>();
  const head = html.split(/<\/head\s*>/iu)[0].replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, '');
  for (const element of head.matchAll(/<meta\s+((?:[^"'<>]|"[^"]*"|'[^']*')+)>/giu)) {
    const attrs = new Map([...element[1].matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gu)]
      .map(match => [match[1].toLowerCase(), entities(match[2] ?? match[3] ?? match[4])]));
    const name = (attrs.get('name') || attrs.get('property') || '').toLowerCase();
    const value = attrs.get('content')?.trim();
    if ((name.startsWith('citation_') || explicitAbstractTags && ['dc.description.abstract', 'dcterms.abstract'].includes(name)) && value) {
      const previous = meta.get(name);
      if (previous) previous.push(value);
      else meta.set(name, [value]);
    }
  }
  const first = (key: string) => meta.get(key)?.[0] || '';
  const dois = new Set((meta.get('citation_doi') ?? []).map(doiOf).filter(Boolean));
  const suppliedAuthor = first('citation_author');
  const primaryAuthor = suppliedAuthor.split(',')[0];
  const year = /^(\d{4})(?:[/-]|$)/u.exec(first('citation_publication_date') || first('citation_date'));
  const value = candidate({
    doi: dois.size === 1 ? [...dois][0] : '', title: first('citation_title'),
    author: suppliedAuthor.includes(',') ? primaryAuthor : '',
    journal: first('citation_journal_title'), year: yearOf(year?.[1]),
  });
  const abstract = first('citation_abstract') || first('dcterms.abstract') || first('dc.description.abstract');
  return { value, multipleDois: dois.size > 1, abstract: plainText(text(abstract, 16_000)) };
}

function publicationNotices(updates: unknown[], source: string, parentDoi?: string, noticeDoi?: string): Notice[] {
  return updates.flatMap(raw => {
    const update = object(raw);
    if (parentDoi && doiOf(update.DOI ?? update.doi) !== parentDoi) return [];
    const type = text(update.type ?? update['update-type'], 100).toLowerCase().replace(/[\s-]+/gu, '_');
    const states: Record<string, PublicationStatus> = {
      retraction: 'retracted', partial_retraction: 'retracted', withdrawal: 'withdrawn', removal: 'withdrawn',
      expression_of_concern: 'expression_of_concern', correction: 'corrected', corrigendum: 'corrected',
      erratum: 'corrected', clarification: 'corrected',
    };
    if (!Object.hasOwn(states, type)) return [];
    return [{
      status: states[type],
      doi: parentDoi ? (doiOf(noticeDoi) || null) : (doiOf(update.DOI ?? update.doi) || null),
      source: text(update.source, 100) || source,
      reported_type: type,
    }];
  });
}

function registryQueue() {
  let pending: Promise<void> = Promise.resolve();
  return async function run<T>(signal: AbortSignal, operation: () => Promise<T>) {
    const work = pending.then(() => {
      signal.throwIfAborted();
      return operation();
    });
    pending = work.then(() => {}, () => {});
    return work;
  };
}

export function createAjrSourceResolver(options: {
  verifyMetadata: (request: Request) => Promise<Response>;
  fetcher?: typeof fetch;
  contactEmail?: string;
  pace?: boolean;
  openAlexKey?: string;
  readPage?: (url: URL, signal: AbortSignal, options?: PageOptions) => Promise<Page>;
  extractPdf?: (bytes: Uint8Array, signal: AbortSignal) => Promise<DocumentCoverage & { blocks: ContentBlock[]; pages: number; warnings?: string[]; frontPage?: FrontPage | null; coverAbstract?: string }>;
}) {
  const transport = createTransport(options);
  const fetcher = options.fetcher ?? fetch;
  const contact = options.contactEmail?.trim() ?? '';
  const readPage = options.readPage ?? readPublicPage;
  const extractPdf = options.extractPdf ?? ((bytes, signal) => extractDocument({ name: 'article.pdf', bytes, signal }));
  const crossrefQueue = registryQueue();
  const dataciteQueue = registryQueue();
  let nextSearchAllowed = 0;

  function crossrefList(parameters: Record<string, string>, signal: AbortSignal) {
    return crossrefQueue(signal, () => requestCrossrefList(parameters, signal));
  }

  async function requestCrossrefList(parameters: Record<string, string>, signal: AbortSignal) {
    const failure = () => Object.assign(new Error('Crossref search is unavailable. Retry later.'),
      { status: 503, code: 'AJR_SEARCH_UNAVAILABLE' });
    const url = new URL('https://api.crossref.org/works');
    for (const [key, value] of Object.entries(parameters)) url.searchParams.set(key, value);
    if (contact) url.searchParams.set('mailto', contact);
    try {
      if (Date.now() < nextSearchAllowed) throw failure();
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(checkTimeout)]);
      const response = await fetcher(url, {
        method: 'GET', redirect: 'error', signal: deadline,
        headers: { Accept: 'application/json', 'User-Agent': contact ? `EVIDENTIAL-AJR/1.0 (mailto:${contact})` : 'EVIDENTIAL-AJR/1.0' },
      });
      if (!response.ok) {
        if (response.status === 429) {
          const retryAfter = response.headers.get('retry-after') ?? '';
          const when = /^\d+$/u.test(retryAfter) ? Date.now() + Number(retryAfter) * 1_000 : Date.parse(retryAfter);
          nextSearchAllowed = Math.min(Date.now() + 86_400_000, Number.isFinite(when) ? when : Date.now() + 1_000);
        }
        void response.body?.cancel().catch(() => {});
        throw failure();
      }
      const payload = JSON.parse(new TextDecoder().decode(await readBytes(response.body, maxLookupBytes, deadline)));
      const value = object(object(payload).message);
      if (!Array.isArray(value.items)) throw failure();
      return { items: value.items.slice(0, listLimit).map(object), total: value['total-results'] };
    } catch {
      signal.throwIfAborted();
      throw failure();
    }
  }

  async function discover(input: { query: string; fromYear?: number; toYear?: number; waiveWindow?: boolean; maximum?: number }, signal = AbortSignal.timeout(60_000)) {
    const query = text(input.query, 400);
    if (!query) throw new Error('Enter a search topic of up to 400 characters.');
    const from = yearOf(input.fromYear);
    const to = yearOf(input.toYear);
    if (!input.waiveWindow && (from === null || to === null || from > to)) throw new Error('Confirm a valid date range or explicitly waive it.');
    const limit = Number.isSafeInteger(input.maximum) ? Math.max(1, Math.min(listLimit, input.maximum!)) : listLimit;
    const filter = ['type:journal-article'];
    if (!input.waiveWindow) filter.push(`from-pub-date:${from}-01-01`, `until-pub-date:${to}-12-31`);
    const response = await crossrefList({ 'query.bibliographic': query, filter: filter.join(','), rows: String(limit),
      select: 'DOI,title,author,container-title,short-container-title,published-print,published-online,published,issued' }, signal);
    const items = new Map<string, Candidate>();
    for (const record of response.items) {
      const doi = doiOf(record.DOI);
      if (!doi || items.has(doi)) continue;
      const next = candidate(crossref(record, doi));
      if (next.title && next.author && next.journal && next.year !== null) items.set(doi, next);
    }
    return [...items.values()].slice(0, limit);
  }

  // A ranked search result is only a proposed DOI. The shared verifier must
  // still compare the independently read front-page fields to the primary record.
  async function searchFrontPage(printed: Candidate, signal: AbortSignal) {
    const result = await crossrefList({
      'query.title': printed.title.slice(0, 400), 'query.author': printed.author.slice(0, 140),
      filter: 'type:journal-article', rows: '5',
      select: 'DOI,title,author,container-title,short-container-title,published-print,published-online,published,issued',
    }, signal);
    const matches = new Map<string, Candidate>();
    for (const row of result.items.slice(0, 5)) {
      const doi = doiOf(row.DOI);
      if (!doi || matches.has(doi)) continue;
      const proposed = candidate(crossref(row, doi));
      if (titleWords(proposed.title) === titleWords(printed.title) && comparison(proposed.author) === comparison(printed.author)) {
        matches.set(doi, proposed);
      }
    }
    return [...matches.values()];
  }

  async function primaryLookup(doi: string, signal: AbortSignal) {
    const budget = { remaining: 4, signal };
    const attempts: ProviderTrace[] = [];
    const first = await crossrefQueue(signal, () => transport.request('crossref', doi, 'GET', budget, attempts));
    if (first.status === 200) {
      const record = object(object(first.body).message);
      const returned = doiOf(record.DOI);
      if (returned && returned !== doi) {
        return { attempts, canonical: null, record, identityConflict: true };
      }
      const canonical = crossref(record, doi);
      if (returned && canonical.title) return { attempts, canonical, record, identityConflict: false };
    }
    const second = await dataciteQueue(signal, () => transport.request('datacite', doi, 'GET', budget, attempts));
    const data = object(object(second.body).data);
    const record = object(data.attributes);
    const identities = [doiOf(record.doi), doiOf(data.id)].filter(Boolean);
    const conflict = identities.some(value => value !== doi);
    return { attempts, record, identityConflict: conflict,
      canonical: second.status === 200 && identities.length && !conflict ? datacite(record, doi) : null };
  }

  async function publication(doi: string, primary: Awaited<ReturnType<typeof primaryLookup>>, signal: AbortSignal) {
    let notices: Notice[] = primary.canonical?.provider === 'Crossref'
      ? publicationNotices(list(primary.record['updated-by']), 'Crossref work record') : [];
    let complete = false;
    // Commas delimit Crossref filters, so do not put a DOI containing a comma into this query.
    if (!doi.includes(',')) {
      try {
        const updates = await crossrefList({ filter: 'updates:' + doi, rows: String(listLimit), select: 'DOI,update-to' }, signal);
        for (const update of updates.items) {
          notices.push(...publicationNotices(list(update['update-to']), 'Crossref update search', doi, text(update.DOI, 2_048)));
        }
        complete = primary.canonical?.provider === 'Crossref' && typeof updates.total === 'number' &&
          updates.total === updates.items.length && updates.items.every(update => list(update['update-to']).some(
            connection => doiOf(object(connection).DOI ?? object(connection).doi) === doi));
      } catch {
        signal.throwIfAborted();
      }
    }
    notices = [...new Map(notices.map(notice => [JSON.stringify(notice), notice])).values()];
    const priority: PublicationStatus[] = ['withdrawn', 'retracted', 'expression_of_concern', 'corrected'];
    const status: PublicationStatus = priority.find(value => notices.some(notice => notice.status === value)) ?? (complete ? 'no_known_notice' : 'unknown');
    return { status, notices };
  }

  function matchesRecord(value: Candidate, canonical: Canonical) {
    return value.doi === canonical.doi && titleWords(value.title) === titleWords(canonical.title) &&
      (!value.author || !canonical.author || comparison(value.author) === comparison(canonical.author)) &&
      (!value.journal || !canonical.journal || comparison(value.journal) === comparison(canonical.journal)) &&
      (!value.year || !canonical.year || Math.abs(value.year - canonical.year) <= 1);
  }

  function publicProvenance(value: string) {
    const url = validateAjrArticleUrl(value);
    url.search = '';
    url.hash = '';
    return url.href;
  }

  async function alternativeEvidence(canonical: Canonical, signal: AbortSignal, remainingPages: number) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
    const providerSignal = AbortSignal.any([deadline, AbortSignal.timeout(2_500)]);
    const encoded = encodeURIComponent(canonical.doi);
    const unpaywall = new URL('https://api.unpaywall.org/v2/' + encoded);
    unpaywall.searchParams.set('email', contact);
    const semantic = new URL('https://api.semanticscholar.org/graph/v1/paper/DOI:' + encoded);
    semantic.searchParams.set('fields', 'externalIds,title,year,abstract,openAccessPdf,isOpenAccess,url');
    async function fetchRecord(url: URL) {
      const response = await fetcher(url, { redirect: 'error', signal: providerSignal, headers: { Accept: 'application/json' } });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404) return {};
        throw new Error('HTTP ' + response.status);
      }
      return object(JSON.parse(new TextDecoder().decode(await readBytes(response.body, maxLookupBytes, providerSignal))));
    }
    const [alex, unpay, scholar] = await Promise.allSettled([
      (async () => {
        const result = await transport.request('openalex', canonical.doi, 'GET', { remaining: 1, signal: providerSignal }, []);
        if (result.status === 404) return {};
        if (result.status !== 200) throw new Error('HTTP ' + result.status);
        return object(result.body);
      })(),
      contact ? fetchRecord(unpaywall) : Promise.resolve({} as Data),
      fetchRecord(semantic),
    ]);
    signal.throwIfAborted();
    let unsuccessful = [alex, unpay, scholar].some(result => result.status === 'rejected');
    type Location = { provider: string; url: string; pdf: boolean; licence: string };
    const locations: Location[] = [];
    const diagnostics: string[] = [];
    function failure(error: unknown) {
      if (error instanceof Error && /^HTTP \d{3}$/u.test(error.message)) return error.message;
      if (error instanceof Error && /abort|timeout/iu.test(error.name + ' ' + error.message)) return 'timeout';
      if (error instanceof Error && /ENOTFOUND|EAI_AGAIN|DNS/iu.test(error.message)) return 'DNS failure';
      return 'network or provider failure';
    }
    for (const [provider, response] of [['OpenAlex', alex], ['Unpaywall', unpay], ['Semantic Scholar', scholar]] as const) {
      if (provider === 'Unpaywall' && !contact) diagnostics.push('Unpaywall lookup was skipped because a contact email is unavailable.');
      else if (response.status === 'rejected') diagnostics.push(provider + ' lookup failed (' + failure(response.reason) + ').');
      else if (!Object.keys(response.value).length) diagnostics.push(provider + ' returned no article record.');
    }
    function addLocation(provider: string, landing: unknown, pdf: unknown, licence: unknown) {
      const licenseLabel = text(licence, 100).toLowerCase();
      const permittedPdf = /^(?:cc0(?:-1\.0)?|public[- ]domain|cc[- ]by(?:[- ]sa)?(?:[- ]\d\.\d)?)$/u.test(licenseLabel);
      if (pdf && permittedPdf) locations.push({ provider, url: text(pdf, 4096), pdf: true, licence: licenseLabel });
      else if (pdf) diagnostics.push(provider + ' listed a PDF without a licence that permits passage sharing; it was excluded.');
      if (landing) locations.push({ provider, url: text(landing, 4096), pdf: false, licence: licenseLabel });
    }
    const alexRecord: Data = alex.status === 'fulfilled' ? alex.value : {};
    const unpayRecord: Data = unpay.status === 'fulfilled' ? unpay.value : {};
    const semanticRecord: Data = scholar.status === 'fulfilled' ? scholar.value : {};
    const alexMatches = matchesRecord(candidate({ doi: doiOf(alexRecord.doi), title: text(alexRecord.title, 4096),
      year: yearOf(alexRecord.publication_year) }), canonical) &&
      (!object(alexRecord.ids).doi || doiOf(object(alexRecord.ids).doi) === canonical.doi);
    if (alexMatches) {
      for (const item of [alexRecord.best_oa_location, ...list(alexRecord.locations).slice(0, 12)]) {
        const row = object(item);
        if (row.is_oa === true) addLocation('OpenAlex', row.landing_page_url, row.pdf_url, row.license);
      }
      if (!alexRecord.abstract_inverted_index) diagnostics.push('OpenAlex supplied no abstract.');
    } else if (Object.keys(alexRecord).length) {
      diagnostics.push('OpenAlex record did not match the verified DOI and title.');
    }
    if (unpayRecord.is_oa === true && matchesRecord(candidate({ doi: doiOf(unpayRecord.doi), title: text(unpayRecord.title, 4096),
      year: yearOf(unpayRecord.year) }), canonical)) {
      for (const item of [unpayRecord.best_oa_location, ...list(unpayRecord.oa_locations).slice(0, 12)]) {
        const row = object(item);
        addLocation('Unpaywall', row.url_for_landing_page, row.url_for_pdf, row.license);
      }
    }
    const semanticMatches = matchesRecord(candidate({ doi: doiOf(object(semanticRecord.externalIds).DOI),
      title: text(semanticRecord.title, 4096), year: yearOf(semanticRecord.year) }), canonical);
    if (semanticMatches && semanticRecord.isOpenAccess === true) {
      const pdf = object(semanticRecord.openAccessPdf);
      addLocation('Semantic Scholar', null, pdf.url, pdf.license);
    }
    if (Object.keys(unpayRecord).length && unpayRecord.is_oa !== true) diagnostics.push('Unpaywall listed no open-access copy.');
    if (Object.keys(semanticRecord).length && !semanticMatches) diagnostics.push('Semantic Scholar record did not match the verified DOI and title.');
    const semanticAbstract = semanticMatches ? plainText(text(semanticRecord.abstract, 16_000)) : '';
    const abstract = (provider: string, url: string, value: string) => ({
      access_status: 'abstract_only', evidence_level: 'abstract_supported',
      evidence_source: { provider, url },
      blocks: [{ locator: provider + ' abstract', text: value, level: 'abstract_supported' as const }]
    });
    const semanticUrl = text(semanticRecord.url, 4096);
    const paperUrl = /^https:\/\/www\.semanticscholar\.org\/paper\//u.test(semanticUrl)
      ? publicProvenance(semanticUrl) : 'https://doi.org/' + canonical.doi;
    const alexAbstract = alexMatches ? indexedAbstract(alexRecord.abstract_inverted_index) : '';
    const alexId = text(alexRecord.id, 120);
    let fallback = semanticAbstract ? abstract('Semantic Scholar', paperUrl, semanticAbstract)
      : alexAbstract ? abstract('OpenAlex', /^https:\/\/openalex\.org\/W\d+$/u.test(alexId) ? alexId : canonical.url, alexAbstract) : null;
    let partial: { pages: number; blocks: EvidenceLocator[]; access_status: string; evidence_level: string;
      evidence_source: { provider: string; url: string; licence: string } } & DocumentCoverage | undefined;
    const visited = new Set<string>();
    for (const location of locations.sort((a, b) => Number(b.pdf) - Number(a.pdf))) {
      if (visited.size >= 4 || deadline.aborted) break;
      try {
        const url = validateAjrArticleUrl(location.url);
        if (visited.has(url.href) || ['doi.org', 'dx.doi.org'].includes(url.hostname)) continue;
        visited.add(url.href);
        const bounded = AbortSignal.any([deadline, AbortSignal.timeout(3_000)]);
        const page = await readPage(url, bounded, { publisherAbstractOnly: !location.pdf, boundLocation: true });
        bounded.throwIfAborted();
        const final = validateAjrArticleUrl(page.finalUrl);
        if (page.pdf && location.pdf && samePublisherLocation(url, final)) {
          const document = await extractPdf(page.pdf, signal);
          signal.throwIfAborted();
          const cover = document.frontPage;
          if (!cover || cover.ambiguousDoi || !matchesRecord(candidate(cover), canonical) ||
              (cover.authors?.length && canonical.authors.length && !samePrintedAuthors(cover.authors, canonical.authors))) {
            diagnostics.push(location.provider + ' PDF was excluded because its first-page identity did not match the verified article.');
            continue;
          }
          const blocks = document.blocks.filter(block => text(block.locator, 240) && text(block.text, 24_000));
          if (blocks.length && document.pages > 0 && document.pages <= remainingPages) {
            const evidence = { pages: document.pages, blocks: blocks.map(block => ({ ...block, level: 'full_text_supported' as const })),
              pageStatus: document.pageStatus, sections: document.sections,
              access_status: completePages(document, blocks, document.pages) ? 'full_text' : 'partial_text', evidence_level: 'full_text_supported',
              evidence_source: { provider: location.provider, url: publicProvenance(final.href), licence: location.licence } };
            if (evidence.access_status === 'full_text') return { evidence, unsuccessful, diagnostics };
            partial ??= evidence;
          }
        }
        if (page.html && !fallback && samePublisherLocation(url, final)) {
          const parsed = pageMetadata(page.html, true);
          if (!parsed.multipleDois && matchesRecord(parsed.value, canonical) && parsed.abstract) {
            fallback = abstract(location.provider + ' repository', publicProvenance(final.href), parsed.abstract);
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        unsuccessful = true;
        diagnostics.push(location.provider + ' article location could not be inspected (' + failure(error) + ').');
      }
    }
    return { evidence: partial ?? fallback, unsuccessful: unsuccessful || deadline.aborted, diagnostics };
  }

  async function resolve(input: SourceInput, signal = AbortSignal.timeout(60_000)) {
    signal.throwIfAborted();
    const warnings: string[] = [];
    let supplied = candidate(input.candidate);
    let requestedUrl: string | null = null;
    let finalUrl: string | null = null;
    let blocks = input.kind === 'document' && Array.isArray(input.blocks) ? input.blocks : [];
    let documentCoverage: DocumentCoverage = { pageStatus: input.pageStatus, sections: input.sections };
    let expectedPages = input.kind === 'document' && Number.isInteger(input.pages) ? input.pages! : 0;
    let frontPage = input.kind === 'document' ? input.frontPage : undefined;
    let coverAbstract = input.kind === 'document' ? text(input.coverAbstract, 16_000) : '';
    let publisherAbstract = '';
    let publisherTitle = '';
    let citation: { authorText?: string; publicationDetails?: string } | null = null;
    let identityConflict = false;
    let inspectedPageWithoutDoi = false;
    let doiLink = false;
    if (input.kind === 'citation' && input.value.trim()) {
      try {
        const parsed = parseReferences(input.value);
        if (parsed.length !== 1) {
          warnings.push('Enter one scholarly citation per source.');
          identityConflict = true;
        }
        else {
          citation = parsed[0];
          const parsedDoi = doiOf(parsed[0].doi);
          const parsedRecord = candidate(parsed[0]);
          identityConflict = !!parsedDoi && !!supplied.doi && parsedDoi !== supplied.doi;
          supplied = candidate({
            doi: parsedDoi || supplied.doi,
            title: parsedRecord.title || supplied.title, author: parsedRecord.author || supplied.author,
            journal: parsedRecord.journal || supplied.journal, year: parsedRecord.year ?? supplied.year,
          });
          if (parsed[0].parseMessage) {
            warnings.push(parsed[0].parseMessage);
            if (/more than one DOI|could not be read|at the end/iu.test(parsed[0].parseMessage)) identityConflict = true;
          }
        }
      } catch {
        warnings.push('The submitted citation could not be parsed.');
        identityConflict = true;
      }
    } else if (input.kind === 'doi') {
      const doi = doiOf(input.value);
      identityConflict = !!supplied.doi && doi !== supplied.doi;
      supplied.doi = doi;
      if (!doi) warnings.push('The supplied DOI format is invalid.');
    } else if (input.kind === 'url') {
      try {
        const url = validateAjrArticleUrl(input.value);
        requestedUrl = url.href;
        if (['doi.org', 'dx.doi.org'].includes(url.hostname)) {
          const doi = doiFromPath(url);
          if (!doi) throw new ArticleLinkError('The DOI link is invalid.');
          if (supplied.doi && supplied.doi !== doi) throw new ArticleLinkError('The supplied DOI and article link identify different records.');
          supplied.doi = doi;
          doiLink = true;
        } else {
          const page = await readPage(url, signal);
          finalUrl = validateAjrArticleUrl(page.finalUrl).href;
          if (page.pdf) {
            const parsed = await extractPdf(page.pdf, signal);
            blocks = parsed.blocks;
            expectedPages = parsed.pages;
            documentCoverage = { pageStatus: parsed.pageStatus, sections: parsed.sections };
            frontPage = parsed.frontPage;
            coverAbstract = text(parsed.coverAbstract, 16_000);
            warnings.push(...(parsed.warnings ?? []));
          } else {
            const parsed = pageMetadata(page.html, input.retrievePublisherAbstract);
            if (parsed.multipleDois) throw new ArticleLinkError('The page contains more than one article identifier. Enter the intended DOI separately.');
            if (!parsed.value.doi) {
              inspectedPageWithoutDoi = Boolean(parsed.value.title) && !supplied.doi;
              throw new ArticleLinkError('The page does not identify an article DOI. Enter its DOI or supply an authorised copy.');
            }
            if (supplied.doi && supplied.doi !== parsed.value.doi) throw new ArticleLinkError('The supplied DOI and article page identify different records.');
            supplied = candidate({
              doi: parsed.value.doi, title: parsed.value.title || supplied.title, author: parsed.value.author || supplied.author,
              journal: parsed.value.journal || supplied.journal, year: parsed.value.year ?? supplied.year,
            });
            publisherTitle = parsed.value.title;
            publisherAbstract = parsed.abstract;
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        warnings.push(error instanceof ArticleLinkError ? error.message : 'The article link could not be inspected. Try its DOI or an authorised upload.');
        supplied.doi = '';
      }
    }
    const frontMatter = blocks.slice(0, 8).map(block => text(block.text, 24_000)).join('\n')
      .slice(0, 6_000).split(/\b(?:references|bibliography)\s*\n/iu)[0];
    let coverCheck: FrontPageCheck | undefined;
    if (frontPage !== undefined) {
      const expectedDoi = supplied.doi;
      supplied = candidate(frontPage);
      if (expectedDoi && supplied.doi && expectedDoi !== supplied.doi) identityConflict = true;
      coverCheck = { ...supplied, authors: frontPage?.authors ?? [], method: 'none', status: 'insufficient_details' };
    } else if (blocks.length) {
      const dois = labelledDois(frontMatter);
      if (dois.size === 1 && !supplied.doi) supplied.doi = [...dois][0];
      if (dois.size > 1 || (dois.size === 1 && !dois.has(supplied.doi))) {
        warnings.push('The document contains competing article identifiers. Confirm the intended article or replace the file.');
        supplied.doi = '';
      }
    }

    const blank = {
      doi: supplied.doi, submitted: supplied, canonical: null as Canonical | null, verification: null as Verification | null,
      verification_level: 'rejected_or_unverified', publication_status: 'unknown' as PublicationStatus, publication_notices: [] as Notice[],
      publication_checked_at: null as string | null, access_status: 'unavailable', evidence_level: 'substantive_evidence_unavailable',
      blocks: [] as EvidenceLocator[], candidates: [] as Candidate[], warnings, checked_at: new Date().toISOString(),
      requested_url: requestedUrl, final_url: finalUrl, metadata_attempts: [] as ProviderTrace[], missing_doi: false,
      pages: expectedPages,
      ...documentCoverage,
      ...(coverCheck && { front_page_lookup: coverCheck }),
    };

    const selected = doiOf(input.confirmedDoi);
    if (input.confirmedDoi?.trim() && !selected) {
      if (coverCheck) coverCheck.status = 'conflict';
      warnings.push('The supplied DOI is invalid. Correct it before verifying this source.');
      return blank;
    }
    if (identityConflict || selected && supplied.doi && selected !== supplied.doi) {
      if (coverCheck) coverCheck.status = 'conflict';
      warnings.push('The selected DOI conflicts with the submitted DOI. Revise the source before retrying.');
      return blank;
    }
    if (coverCheck) {
      if (frontPage?.ambiguousDoi) {
        coverCheck.status = 'ambiguous';
        warnings.push('The first page contains competing DOIs. Supply the intended article separately.');
        return blank;
      }
      if (!supplied.title || !supplied.author) {
        warnings.push('The first page did not identify the article title, lead author, journal and publication year together. Add the article DOI or a clearer copy.');
        return { ...blank, missing_doi: !supplied.doi };
      }
      coverCheck.method = supplied.doi ? 'printed_doi' : 'title_search';
      if (!supplied.doi) {
        let matches: Candidate[];
        try {
          matches = await searchFrontPage(supplied, signal);
        } catch {
          signal.throwIfAborted();
          coverCheck.status = 'unavailable';
          warnings.push('Crossref could not search the first-page details. Retry later or enter the article DOI.');
          return blank;
        }
        if (selected && !matches.some(match => match.doi === selected)) {
          coverCheck.status = 'conflict';
          warnings.push('The selected DOI does not match a first-page search result.');
          return blank;
        }
        if (!matches.length) {
          coverCheck.status = 'no_match';
          warnings.push('Crossref found no matching title and lead author among the first five results. Check the article DOI.');
          return { ...blank, missing_doi: true };
        }
        if (matches.length > 1 && !selected) {
          coverCheck.status = 'ambiguous';
          warnings.push('Several Crossref records match the first-page title and lead author. Confirm the intended DOI before using the article.');
          return { ...blank, candidates: matches };
        }
        supplied.doi = selected || matches[0].doi;
      }
      coverCheck.doi = supplied.doi;
      if (!supplied.journal || supplied.year === null) {
        warnings.push('The first page does not identify both the journal and the publication year. The article needs a manual identity check.');
        return { ...blank, doi: supplied.doi };
      }
    }
    if (!supplied.doi && input.kind === 'citation' && supplied.title && supplied.author && supplied.year !== null) {
      if (!selected) {
        const found = await discover({
          query: [supplied.title, supplied.author, supplied.year].join(' ').slice(0, 400),
          fromYear: Math.max(1000, supplied.year - 1), toYear: Math.min(3000, supplied.year + 1), maximum: 5,
        }, signal);
        warnings.push('Confirm a candidate DOI before this article can be verified.');
        return { ...blank, candidates: found, missing_doi: found.length === 0 };
      }
      supplied.doi = selected;
    }
    if (!supplied.doi) {
      const missingDoi = !selected && (inspectedPageWithoutDoi || (!warnings.length && input.kind !== 'doi'));
      if (!warnings.length) warnings.push('Add the article DOI to verify scholarly identity.');
      return { ...blank, missing_doi: missingDoi };
    }
    if (input.kind === 'citation' && (!supplied.title || !supplied.author || !supplied.journal || supplied.year === null)) {
      warnings.push('Confirm the title, primary author, journal and publication year before validating this citation.');
      return { ...blank, doi: supplied.doi };
    }
    const primary = await primaryLookup(supplied.doi, signal);
    if (primary.identityConflict) {
      if (coverCheck) coverCheck.status = 'conflict';
      warnings.push('The primary registry returned a different DOI. The source requires review.');
      return { ...blank, doi: supplied.doi, metadata_attempts: primary.attempts };
    }
    const canonical = primary.canonical;
    const verificationInput = coverCheck ? supplied : {
      doi: supplied.doi,
      title: supplied.title || canonical?.title || '',
      author: supplied.author || canonical?.author || '',
      journal: supplied.journal || canonical?.journal || '',
      year: supplied.year ?? canonical?.year ?? null,
    };
    let verification: Verification;
    try {
      const response = await options.verifyMetadata(new Request(internalVerificationRequest(JSON.stringify([verificationInput])), { signal }));
      if (!response.ok) throw new Error();
      const data = await response.json();
      const checked = Array.isArray(data?.data) && data.data.length === 1 ? data.data[0] as Verification : null;
      if (data?.status !== 'success' || !checked || doiOf(checked.doi) !== supplied.doi) throw new Error();
      verification = checked;
    } catch {
      signal.throwIfAborted();
      if (!coverCheck) throw Object.assign(new Error('The shared metadata verifier is unavailable. Retry later.'), { status: 503, code: 'AJR_VERIFIER_UNAVAILABLE' });
      coverCheck.status = 'unavailable';
      warnings.push('The metadata verifier could not complete the first-page check. Retry later.');
      return { ...blank, doi: supplied.doi, metadata_attempts: primary.attempts };
    }
    const bibliographicRecord = canonical || verification.registry_title;
    const final = {
      ...blank, doi: supplied.doi, canonical, verification, verification_level: verification.verification_level,
      metadata_attempts: primary.attempts,
      access_status: bibliographicRecord ? 'metadata_only' : blank.access_status,
      evidence_level: bibliographicRecord ? 'metadata_only' : blank.evidence_level,
    };
    const full = canonical && verification.verification_level === 'fully_metadata_verified' && verification.step_b_eligible &&
      verification.verification_source === canonical.provider && doiOf(verification.registry_doi) === supplied.doi;
    if (!full) {
      if (coverCheck) {
        const unavailable = primary.attempts.some(attempt => attempt.outcome !== 'http' || attempt.status === 429 || (attempt.status ?? 0) >= 500);
        coverCheck.status = canonical ? 'conflict' : unavailable ? 'unavailable' : 'no_match';
        warnings.unshift(canonical ? 'The first-page details could not be confirmed against the primary record.'
          : unavailable ? 'The primary registry is unavailable. Retry the first-page check later.' : 'No primary record confirmed the article identified on the first page.');
      }
      warnings.push('The article cannot support a verified review until the shared verifier confirms its primary metadata.');
      return { ...final, verification_level: verification.verification_level === 'fully_metadata_verified' ? 'rejected_or_unverified' : verification.verification_level };
    }
    const citationDiscrepancy = citationConflict(citation, canonical);
    if (citationDiscrepancy) {
      warnings.push(citationDiscrepancy);
      return { ...final, verification_level: 'rejected_or_unverified' };
    }
    if (coverCheck && frontPage?.authors?.length && !samePrintedAuthors(frontPage.authors, canonical.authors)) {
      coverCheck.status = 'conflict';
      warnings.push('The author list on the first page could not be reconciled with the ordered authors in the primary record. Check the article copy.');
      return { ...final, verification_level: 'rejected_or_unverified' };
    }
    if (coverCheck) coverCheck.status = 'matched';
    if (!canonical.authors.length) warnings.push('The authoritative record did not supply a complete ordered author list.');
    const status = await publication(supplied.doi, primary, signal);
    if (status.status === 'no_known_notice') warnings.push('Crossref returned no known notice. Publisher coverage may be incomplete.');
    else if (status.status === 'unknown') warnings.push('Publication status could not be confirmed. Inspect the publisher record or acknowledge this limitation.');
    const checked = { ...final, publication_status: status.status, publication_notices: status.notices, publication_checked_at: new Date().toISOString() };
    if (blocks.length) {
      const title = titleWords(canonical.title);
      const documentMatch = coverCheck?.status === 'matched' || (title.length >= 10 && ` ${titleWords(frontMatter)} `.includes(` ${title} `) &&
        labelledDois(frontMatter).has(supplied.doi));
      if (documentMatch) {
        warnings.push('Text locators refer to the supplied copy. Confirm its version and check numerical claims against the original.');
        const located = blocks.filter(block => text(block.locator, 240) && text(block.text, 24_000))
          .map(block => ({ ...block, level: 'full_text_supported' as const }));
        if (located.length) return { ...checked, blocks: located,
          ...(finalUrl && { evidence_source: { provider: 'Article link', url: publicProvenance(finalUrl) } }),
          access_status: completePages(documentCoverage, located, expectedPages) ? 'full_text' : 'partial_text', evidence_level: 'full_text_supported' };
      } else warnings.push('The supplied file could not be tied to the verified DOI and title. Check the first page or replace the copy.');
    }
    const canSearch = input.searchAccessible === true && (status.status === 'no_known_notice' || status.status === 'unknown');
    let fallback: { blocks: EvidenceLocator[]; access_status: string; evidence_level: string;
      final_url?: string; evidence_source?: { provider: string; url: string } } | undefined;
    function rememberAbstract(provider: string, url: string, locator: string, value: string) {
      fallback ??= { access_status: 'abstract_only', evidence_level: 'abstract_supported',
        evidence_source: { provider, url }, blocks: [{ locator, text: value, level: 'abstract_supported' }] };
    }
    if (canonical.abstract) rememberAbstract(canonical.provider, canonical.url, canonical.provider + ' abstract', canonical.abstract);
    if (!fallback && coverCheck?.status === 'matched' && coverAbstract) {
      warnings.push('The abstract was read from the first page. Check quotations and numbers against the original page image.');
      const locator = frontPage?.method === 'ocr' ? 'PDF page 1, abstract (OCR)' : 'PDF page 1, abstract';
      rememberAbstract('Supplied PDF', finalUrl ? publicProvenance(finalUrl) : '', locator, coverAbstract);
    }
    if (!fallback && publisherAbstract && finalUrl && titleWords(publisherTitle) === titleWords(canonical.title)) {
      try {
        const recorded = validateAjrArticleUrl(canonical.publisher_url);
        if (samePublisherLocation(recorded, new URL(finalUrl))) {
          rememberAbstract('Publisher', publicProvenance(finalUrl), 'Publisher article abstract', publisherAbstract);
        }
      } catch { /* No bound publisher location is available. */ }
    }
    if (!fallback && input.retrievePublisherAbstract && (input.kind === 'doi' || doiLink || coverCheck?.status === 'matched') &&
        canonical.publisher_url && (status.status === 'no_known_notice' || status.status === 'unknown')) {
      try {
        const recorded = validateAjrArticleUrl(canonical.publisher_url);
        if (!['doi.org', 'dx.doi.org'].includes(recorded.hostname)) {
          const bounded = AbortSignal.any([signal, AbortSignal.timeout(publisherAbstractTimeout)]);
          const page = await readPage(recorded, bounded, { publisherAbstractOnly: true });
          bounded.throwIfAborted();
          const inspected = validateAjrArticleUrl(page.finalUrl);
          if (page.html && samePublisherLocation(recorded, inspected)) {
            const parsed = pageMetadata(page.html, true);
            if (!parsed.multipleDois && parsed.value.doi === canonical.doi && parsed.abstract &&
                plainText(parsed.value.title).normalize('NFC').toLowerCase() === plainText(canonical.title).normalize('NFC').toLowerCase()) {
              rememberAbstract('Publisher', publicProvenance(inspected.href), 'Publisher article abstract', parsed.abstract);
              fallback = { ...fallback!, final_url: inspected.href };
            }
          }
        }
        if (!fallback) warnings.push('The recorded publisher page did not supply an abstract tied to this article.');
      } catch (error) {
        signal.throwIfAborted();
        warnings.push(error instanceof ArticleLinkError && error.restricted
          ? 'Publisher access is restricted.' : 'The recorded publisher page could not be inspected for an abstract.');
      }
    }
    if (canSearch) {
      const { evidence, unsuccessful, diagnostics } = await alternativeEvidence(canonical, signal, input.remainingPages ?? 200);
      if (evidence && (evidence.access_status !== 'abstract_only' || !fallback)) return { ...checked, ...evidence,
        ...(evidence.access_status === 'abstract_only' && { warnings: [...warnings, ...diagnostics] }) };
      warnings.push(...diagnostics);
      if (!evidence) warnings.push(unsuccessful ? 'Alternative evidence could not be retrieved. Some locations were temporarily unavailable.'
        : 'The scholarly indexes did not provide an independently verified accessible copy.');
    }
    if (fallback) return { ...checked, ...fallback };
    warnings.push('The registry supplied metadata only. Upload an authorised article copy for substantive appraisal.');
    return checked;
  }

  return { resolve, discover };
}
