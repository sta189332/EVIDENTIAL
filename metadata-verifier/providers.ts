import type { BatchBudget, Metadata, Provider, ProviderTrace, Resolution, UpstreamResult } from './contracts.ts';
import type { Transport } from './transport.ts';

type ObjectValue = Record<string, unknown>;

function objectValue(value: unknown): ObjectValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as ObjectValue : {};
}

function firstObject(value: unknown): ObjectValue {
  return objectValue(Array.isArray(value) ? value[0] : value);
}

function text(value: unknown, maximum = 1_024): string {
  const single = Array.isArray(value) ? value[0] : value;
  if (typeof single !== 'string' || single.length > maximum) return '';
  return single.trim();
}

function publicationYear(value: unknown): number | null {
  const year = typeof value === 'string' && /^\d{4}$/.test(value) ? Number(value) : value;
  return typeof year === 'number' && Number.isInteger(year) && year >= 1_000 && year <= 3_000 ? year : null;
}

function crossrefYear(value: unknown): number | null {
  const parts = objectValue(value)['date-parts'];
  return Array.isArray(parts) && Array.isArray(parts[0]) ? publicationYear(parts[0][0]) : null;
}

function providerDoi(value: unknown): string {
  return text(value, 2_048)
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
    .replace(/^doi:/i, '')
    .trim();
}

function crossrefMetadata(record: ObjectValue, doi: string): Metadata {
  const author = firstObject(record.author);
  const container = text(record['container-title']);
  const shortContainer = text(record['short-container-title']);
  const print = crossrefYear(record['published-print']);
  const online = crossrefYear(record['published-online']);
  const dates = [
    ['published-print', print],
    ['published-online', online],
    ['published', crossrefYear(record.published)],
    ['issued', crossrefYear(record.issued)],
  ] as const;
  const publication = dates.find(([, year]) => year !== null);

  return {
    source: 'Crossref',
    doi,
    title: text(record.title, 4_096),
    author: text(author.family) || text(author.name),
    journal: container || shortContainer,
    alternateJournals: container && shortContainer && container !== shortContainer ? [shortContainer] : [],
    year: publication?.[1] ?? null,
    alternateYears: print !== null && online !== null && print !== online ? [online] : [],
    publisher: text(record.publisher),
    yearSource: publication?.[0] ?? null,
  };
}

function dataCiteMetadata(record: ObjectValue, doi: string): Metadata {
  const author = firstObject(record.creators);
  const directYear = publicationYear(record.publicationYear);
  const issuedEntries = Array.isArray(record.dates) ? record.dates : [];
  const issuedYears = new Set<number>();
  for (const value of issuedEntries) {
    const date = objectValue(value);
    if (date.dateType !== 'Issued') continue;
    const match = /^(\d{4})(?:-\d{2}(?:-\d{2})?)?$/.exec(text(date.date));
    const year = publicationYear(match?.[1]);
    if (year !== null) issuedYears.add(year);
  }
  const issued = issuedYears.size === 1 ? issuedYears.values().next().value ?? null : null;

  return {
    source: 'DataCite',
    doi,
    title: text(firstObject(record.titles).title, 4_096) || text(record.title, 4_096),
    author: text(author.familyName) || text(author.name),
    journal: text(objectValue(record.container).title),
    year: directYear ?? issued,
    alternateYears: [],
    publisher: text(record.publisher) || text(objectValue(record.publisher).name),
    yearSource: directYear !== null ? 'publicationYear' : issued === null ? null : 'dates.Issued',
  };
}

function openAlexMetadata(record: ObjectValue, doi: string): Metadata {
  const authorships = Array.isArray(record.authorships) ? record.authorships.map(objectValue) : [];
  const firstAuthor = authorships.find(value => value.author_position === 'first') ?? authorships[0] ?? {};
  const displayName = text(objectValue(firstAuthor.author).display_name)
    || text(firstAuthor['author.display_name']) || text(firstAuthor.author_display_name) || text(firstAuthor.display_name);
  const primarySource = objectValue(objectValue(record.primary_location).source);
  const journal = text(primarySource.display_name)
    || text(objectValue(record.host_venue).display_name) || text(objectValue(record.source).display_name);
  const year = publicationYear(record.publication_year);

  return {
    source: 'OpenAlex',
    doi,
    title: text(record.title, 4_096) || text(record.display_name, 4_096),
    author: displayName.split(/\s+/).at(-1) ?? '',
    journal,
    year,
    alternateYears: [],
    publisher: '',
    yearSource: year === null ? null : 'publication_year',
  };
}

const registries = [
  { id: 'crossref', name: 'Crossref' },
  { id: 'datacite', name: 'DataCite' },
  { id: 'openalex', name: 'OpenAlex' },
] as const;

type Registry = Exclude<Provider, 'doi'>;

function registryRecord(registry: Registry, body: unknown): { record: ObjectValue; identities: string[] } {
  const payload = objectValue(body);
  switch (registry) {
    case 'crossref': {
      const record = objectValue(payload.message);
      return { record, identities: [providerDoi(record.DOI)] };
    }
    case 'datacite': {
      const data = objectValue(payload.data);
      const record = objectValue(data.attributes);
      return { record, identities: [providerDoi(record.doi), providerDoi(data.id)] };
    }
    case 'openalex':
      return { record: payload, identities: [providerDoi(payload.doi), providerDoi(objectValue(payload.ids).doi)] };
  }
}

const extractors = { crossref: crossrefMetadata, datacite: dataCiteMetadata, openalex: openAlexMetadata };

function resolves(result: UpstreamResult): boolean {
  return result.status !== null && result.status >= 200 && result.status < 400;
}

export async function resolveMetadata(doi: string, transport: Transport, budget: BatchBudget): Promise<Resolution> {
  const trace: ProviderTrace[] = [];
  const head = await transport.request('doi', doi, 'HEAD', budget, trace);
  const proxyResult = resolves(head) ? head : await transport.request('doi', doi, 'GET', budget, trace);
  const proxy = { resolves: resolves(proxyResult), status: proxyResult.status };
  const errors: string[] = [];
  let status: number | null = null;
  let doiMismatch = false;

  for (const registry of registries) {
    const result = await transport.request(registry.id, doi, 'GET', budget, trace);
    if (result.status !== null) status = result.status;
    if (result.kind === 'invalid_payload') {
      errors.push(`${registry.name} returned malformed or oversized metadata.`);
      continue;
    }
    if (result.kind === 'rate_limited' && result.status === null) {
      errors.push(`${registry.name} lookup was rate limited.`);
      continue;
    }
    if (result.kind === 'budget') {
      errors.push(`${registry.name} lookup stopped at the outbound request limit.`);
      continue;
    }
    if (result.status === null) {
      errors.push(`Network connection dropped or timed out during ${registry.name} request.`);
      continue;
    }
    if (result.status !== 200) {
      errors.push(`${registry.name} returned status code: ${result.status}`);
      continue;
    }

    const { record, identities } = registryRecord(registry.id, result.body);
    const returnedDois = identities.filter(Boolean);
    const wrongIdentity = returnedDois.some(value => value.toLowerCase() !== doi.toLowerCase());
    const lastAttempt = trace.at(-1);
    if (!returnedDois.length || wrongIdentity) {
      doiMismatch ||= wrongIdentity;
      if (lastAttempt) lastAttempt.outcome = 'invalid_payload';
      errors.push(wrongIdentity
        ? `${registry.name} returned a different DOI.`
        : `${registry.name} returned no DOI for identity confirmation.`);
      continue;
    }

    const metadata = extractors[registry.id](record, returnedDois[0]);
    if (metadata.title) return { proxy, metadata, status, error: '', trace };
    if (lastAttempt) lastAttempt.outcome = 'invalid_payload';
    errors.push(`${registry.name} returned a response, but no title was found.`);
  }

  return { proxy, metadata: null, status, error: errors.join(' | '), trace, doiMismatch };
}
