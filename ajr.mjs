import { createWorkspaceSessions, workspaceId } from './workspace-sessions.mjs';
import { createHash, randomBytes } from 'node:crypto';
import {
  AJR_LIMITS, ajrError, ajrText, assertEvidence, buildDraft, initialEvidence,
  isScholarly, normalizeBrief, normalizeEvidence, phases, preflight, prepareDraft, sourceBlocker
} from './ajr-domain.mjs';
import { ajrFormats, makeAjrExport } from './ajr-export.mjs';
import { extractDocument } from './ajr-documents.mjs';
import { AJR_DRAFT_LIMITS, generateAjrDraft } from './ajr-drafting.mjs';
import { AJR_PROMPT_LIMITS, answerAjrPrompt } from './ajr-prompt.mjs';
import { createAjrSourceResolver, validateAjrArticleUrl } from './ajr-sources.ts';
import { isDoi, normaliseDoi } from './metadata-verifier/policy.ts';

const basePath = '/api/v1/ajr/reviews';
export const ajrAnswerPath = '/api/v1/ajr/answer';
const answerLimits = { sources: AJR_PROMPT_LIMITS.sources, fileBytes: AJR_LIMITS.fileBytes, textCharacters: 220_000,
  promptCharacters: AJR_PROMPT_LIMITS.promptCharacters };
const reviewPath = /^\/([a-f\d]{32})(?:\/([\w-]+)(?:\/([\w-]+))?)?$/;
const roles = ['target_article', 'supporting_article', 'module_material', 'assignment_brief', 'context_material'];
const kinds = ['doi', 'citation', 'url', 'document', 'text'];
const pendingStates = { sources: 'processing_sources', evidence: 'building_evidence', draft: 'drafting', export: 'exporting' };
const nextState = { sources: 'awaiting_ajr1', evidence: 'awaiting_ajr2', draft: 'awaiting_ajr3', export: 'completed' };
const id = () => randomBytes(16).toString('hex');
const digest = input => createHash('sha256').update(input).digest('hex');
const timestamp = () => new Date().toISOString();
const plain = value => JSON.stringify(value);
const day = 86_400_000;
const maximumExportRetries = 2;
const publicError = (error, correlationId) => ({
  error: { code: error.status ? error.code || 'AJR_ERROR' : 'AJR_PROCESSING_FAILED',
    message: error.status ? error.message : 'Studio could not finish this AJR operation.',
    retryable: [429, 503, 504].includes(error.status), correlationId,
    nextAction: error.status === 409 ? 'Refresh the review or resolve the evidence gap.' : 'Review the input or retry the stage.' }
});
const missing = () => ajrError(404, 'AJR_NOT_FOUND', 'This AJR review or file is unavailable.');
const stale = () => ajrError(409, 'AJR_STALE_SNAPSHOT', 'The review has changed. Refresh before continuing.');
const wrongState = () => ajrError(409, 'AJR_STATE', 'This action is unavailable at the current stage.');

async function uploadInput(req, maximum = Math.ceil(AJR_LIMITS.fileBytes / 3) * 4 + 100_000) {
  const chunks = [];
  let length = 0;
  if (Number(req.headers['content-length']) > maximum) throw ajrError(413, 'AJR_FILE_SIZE', 'This submission is too large. Keep files to 25 MiB in total.');
  for await (const chunk of req) {
    length += chunk.length;
    if (length > maximum) throw ajrError(413, 'AJR_FILE_SIZE', 'This submission is too large. Keep files to 25 MiB in total.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw ajrError(400, 'AJR_JSON', 'Submit valid review data.'); }
}

function sourceInput(input, review) {
  const role = input.role;
  const kind = input.kind;
  if (!roles.includes(role) || !kinds.includes(kind)) throw ajrError(422, 'AJR_SOURCE_INPUT', 'Choose a supported source role and input type.');
  const scholarly = isScholarly({ role });
  if (scholarly && kind === 'text' || !scholarly && !['text', 'document'].includes(kind)) {
    throw ajrError(422, 'AJR_SOURCE_INPUT', 'Use a citation, DOI, URL or file for articles. Use text or a file for course materials.');
  }
  if (role === 'supporting_article' && review.brief.supportPolicy === 'selected') throw ajrError(422, 'AJR_SUPPORT_POLICY', 'Enable supporting articles in the brief first.');
  const max = role === 'target_article' ? AJR_LIMITS.targets : role === 'supporting_article' ? AJR_LIMITS.supporting : 8;
  if (review.sources.filter(item => item.role === role).length >= max || review.sources.length >= 14) {
    throw ajrError(413, 'AJR_SOURCE_LIMIT', 'This review has reached its source limit.');
  }
  const value = kind === 'document' ? '' : ajrText(input.value, kind === 'text' ? 80_000 : 8_192, 'source input', true);
  if (kind === 'url') {
    let url;
    try { url = new URL(value); } catch {}
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.port) throw ajrError(422, 'AJR_URL', 'Use a public HTTPS article URL.');
  }
  const name = kind === 'document' ? ajrText(input.name, 255, 'file name', true) : '';
  const doi = ajrText(input.doi, 2_048, 'DOI');
  let bytes;
  if (kind === 'document') {
    if (typeof input.data !== 'string' || input.data.length > Math.ceil(AJR_LIMITS.fileBytes / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.data)) {
      throw ajrError(413, 'AJR_FILE_SIZE', 'Upload a PDF or DOCX up to 25 MiB.');
    }
    bytes = Buffer.from(input.data, 'base64');
    if (bytes.length > AJR_LIMITS.fileBytes || bytes.toString('base64') !== input.data) throw ajrError(422, 'AJR_FILE_ENCODING', 'The file could not be read. Select it again.');
    const pdf = /\.pdf$/i.test(name) && bytes.subarray(0, 5).toString() === '%PDF-';
    const docx = /\.docx$/i.test(name) && bytes.subarray(0, 4).toString('hex') === '504b0304';
    if (!pdf && !docx) throw ajrError(422, 'AJR_FILE_TYPE', 'Use a PDF or DOCX. Convert legacy Word or macro-enabled files first.');
  }
  return { source: { id: id(), kind, role, value, name, doi, confirmedDoi: doi || null, attempts: 0, consecutiveFailures: 0, blocks: [], warnings: [] }, bytes };
}

function parsePromptSources(sources) {
  if (!Array.isArray(sources) || !sources.length || sources.length > answerLimits.sources) {
    throw ajrError(422, 'AJR_ANSWER_SOURCE_LIMIT', 'Add between one and five articles.');
  }
  const seen = new Set();
  let totalBytes = 0;
  let totalCharacters = 0;
  return sources.map((item, index) => {
    const sourceId = `article-${index + 1}`;
    let entry;
    let identity;
    if (item?.kind === 'file') {
      const { source, bytes } = sourceInput({ kind: 'document', role: 'target_article', name: item.name, data: item.content }, { sources: [] });
      totalBytes += bytes.length;
      if (totalBytes > answerLimits.fileBytes) throw ajrError(413, 'AJR_FILE_SIZE', 'Keep files to 25 MiB in total.');
      entry = { id: sourceId, kind: 'document', label: source.name, bytes };
      identity = 'file:' + digest(bytes);
    } else if (item?.kind === 'text') {
      const value = ajrText(item.text, answerLimits.textCharacters, 'article text', true);
      totalCharacters += value.length;
      if (totalCharacters > answerLimits.textCharacters) throw ajrError(413, 'AJR_ANSWER_TEXT_LIMIT', 'Keep pasted article text to 220,000 characters in total.');
      const label = ajrText(item.name, 255, 'article title') || `Pasted article ${index + 1}`;
      entry = { id: sourceId, kind: 'document', label, pasted: value };
      identity = 'text:' + digest(value.replace(/\s+/gu, ' '));
    } else if (item?.kind === 'link') {
      const value = ajrText(item.value, 2_048, 'article link or DOI', true);
      const doi = normaliseDoi(value).toLowerCase();
      if (isDoi(doi)) {
        entry = { id: sourceId, kind: 'doi', label: doi, value: doi };
        identity = 'doi:' + doi;
      } else {
        let url;
        try { url = validateAjrArticleUrl(value); }
        catch { throw ajrError(422, 'AJR_URL', 'Each article identifier needs a DOI or a public HTTPS URL.'); }
        url.hash = '';
        entry = { id: sourceId, kind: 'url', label: `Article link ${index + 1}`, value: url.href };
        identity = 'url:' + url.href;
      }
    } else {
      throw ajrError(422, 'AJR_SOURCE_INPUT', 'Use a PDF, DOCX, article link, DOI or pasted text.');
    }
    if (seen.has(identity)) throw ajrError(422, 'AJR_DUPLICATE_SOURCE', 'Each article input can appear only once.');
    seen.add(identity);
    return entry;
  });
}

function pastedPassages(text) {
  const passages = [];
  for (const paragraph of text.split(/\r?\n\s*\r?\n/u)) {
    let rest = paragraph.trim();
    while (rest) {
      const boundary = rest.length <= 4_000 ? rest.length : Math.max(rest.lastIndexOf(' ', 4_000), 2_000);
      passages.push({ locator: `Pasted passage ${passages.length + 1}`, text: rest.slice(0, boundary) });
      rest = rest.slice(boundary).trimStart();
    }
  }
  return passages;
}

function deduplicatePromptSources(sources) {
  const bestCopies = new Map();
  const blockedCopies = new Map();
  const quality = { full_text: 3, partial_text: 2, abstract_only: 1 };
  for (const source of sources) {
    if (!source.doi) continue;
    if (source.verification === 'blocked') blockedCopies.set(source.doi, source);
    const previous = bestCopies.get(source.doi);
    if (!previous || (quality[source.coverage] ?? 0) > (quality[previous.coverage] ?? 0)) bestCopies.set(source.doi, source);
  }
  return sources.map(source => {
    if (!source.doi) return source;
    const blocked = blockedCopies.get(source.doi);
    if (blocked) return { ...source, coverage: 'unavailable', verification: 'blocked', publicationStatus: blocked.publicationStatus,
      blocks: [], note: blocked.note };
    if (bestCopies.get(source.doi) === source) return source;
    return { ...source, coverage: 'duplicate', blocks: [], note: 'Another submitted source identifies the same article. Studio uses the copy with greater coverage.' };
  });
}

export function createAjr({ db, workspaceSessions = createWorkspaceSessions(db), verifyMetadata, contactEmail, openAlexKey, fetcher, resolver: suppliedResolver, extractor = extractDocument, draftAssistance = null, exporter = makeAjrExport }) {
  const resolver = suppliedResolver ?? createAjrSourceResolver({ verifyMetadata, contactEmail, openAlexKey, fetcher });
  const answerFeature = 'ajr_answer';
  const answerSessionPath = ajrAnswerPath + '/sessions';
  const answerRequests = new Set();
  const extractedUploads = new Map();

  async function extractPromptUpload(owner, entry, signal) {
    const key = owner + ':' + entry.label.toLowerCase().split('.').at(-1) + ':' + digest(entry.bytes);
    const now = Date.now();
    for (const [id, item] of extractedUploads) {
      if (item.expires <= now) extractedUploads.delete(id);
    }
    const cached = extractedUploads.get(key);
    if (cached) return cached.document;
    const document = await extractor({ name: entry.label, bytes: entry.bytes, signal });
    signal.throwIfAborted();
    if (document.blocks?.length && (!document.pageStatus || document.pageStatus.every(page => !page.reason))) {
      if (extractedUploads.size >= 8) extractedUploads.delete(extractedUploads.keys().next().value);
      const entry = { document, expires: Date.now() + 600_000 };
      extractedUploads.set(key, entry);
      setTimeout(() => {
        if (extractedUploads.get(key) === entry) extractedUploads.delete(key);
      }, 600_000).unref();
    }
    return document;
  }

  async function resolvePromptSource(owner, entry, signal, remainingPages, searchAccessible) {
    const source = { id: entry.id, label: entry.label, coverage: 'unavailable', verification: 'unconfirmed',
      ...(entry.bytes && { uploadName: entry.label }),
      publicationStatus: 'unknown', pages: 0, blocks: [] };
    let document;
    const started = Date.now();
    let extractionMs;
    try {
      document = entry.bytes ? await extractPromptUpload(owner, entry, signal) : null;
      extractionMs = Date.now() - started;
      if (document && document.pages > remainingPages) {
        throw ajrError(413, 'AJR_SOURCE_LIMIT', 'The uploaded documents exceed 200 pages in total.');
      }
      const blocks = document?.blocks ?? (entry.pasted ? pastedPassages(entry.pasted) : undefined);
      const result = await resolver.resolve({ kind: entry.kind, value: entry.value ?? '', blocks, pages: document?.pages,
        frontPage: document?.frontPage, coverAbstract: document?.coverAbstract, pageStatus: document?.pageStatus, sections: document?.sections, searchAccessible, remainingPages,
        retrievePublisherAbstract: entry.kind === 'doi' || entry.kind === 'url' || !!document?.frontPage }, signal);
      const pages = document?.pages ?? result.pages ?? 0;
      if (pages > remainingPages) throw ajrError(413, 'AJR_SOURCE_LIMIT', 'The requested documents exceed 200 pages in total.');
      const verified = result.verification_level === 'fully_metadata_verified' && result.verification?.step_b_eligible === true && !!result.canonical;
      const publicationStatus = result.publication_status ?? 'unknown';
      const allowed = ['unknown', 'no_known_notice'].includes(publicationStatus);
      const common = { ...source, inspection: { extractionMs, identityMs: Date.now() - started - extractionMs,
        extractedBlocks: blocks?.length ?? 0, eligibleBlocks: allowed ? result.blocks?.length ?? 0 : 0,
        identity: allowed ? verified ? 'verified' : 'unconfirmed' : 'publication_notice' }, label: verified ? result.canonical.title ?? source.label : source.label,
        ...(result.evidence_source && { evidenceSource: result.evidence_source }),
        ...(result.front_page_lookup && { front_page_lookup: result.front_page_lookup }),
        warnings: [...(document?.warnings ?? []), ...(result.warnings ?? [])],
        publicationStatus, pages,
        ...((document?.pageStatus ?? result.pageStatus) && { pageStatus: document?.pageStatus ?? result.pageStatus }),
        ...((document?.sections ?? result.sections) && { sections: document?.sections ?? result.sections }), ...(verified && result.doi ? { doi: result.doi } : {}) };
      if (!allowed) return { ...common, verification: 'blocked', note: 'A publication notice requires review before this article can support an answer.' };
      if (verified && result.blocks?.length) {
        const scannedAbstract = result.blocks.some(block => block.locator === 'PDF page 1, abstract (OCR)');
        const note = scannedAbstract ? 'Studio identified this article and read only the abstract from its scanned first page. Check quotes and numbers against page 1.'
          : result.access_status === 'abstract_only' ? 'An abstract is available. No full text was retrieved.'
          : publicationStatus === 'unknown' ? 'Publication status could not be confirmed.' : undefined;
        return { ...common, coverage: result.access_status, verification: 'verified', blocks: result.blocks, note };
      }
      if (entry.kind === 'document' && blocks?.length && result.missing_doi) {
        const readablePages = pages > 0 && document?.pageStatus?.length === pages &&
          document.pageStatus.every(page => page.status === 'readable');
        return { ...common, coverage: readablePages ? 'full_text' : 'partial_text', blocks,
          note: 'Analysis uses the supplied passages. Scholarly identity remains unconfirmed.' };
      }
      const note = verified
        ? searchAccessible
          ? 'Article identified, but no readable text was retrieved. Add an authorised copy or paste relevant passages.'
          : 'Article identified, but no readable text was available from the primary record. Searching alternative locations requires your consent.'
        : result.warnings?.[0] || 'Article identity or text could not be confirmed. Check the DOI or supply an authorised copy.';
      return { ...common, ...(verified ? { verification: 'verified', coverage: 'metadata_only' } : {}), note };
    } catch (error) {
      if (error.code === 'AJR_SOURCE_LIMIT') throw error;
      const extractionFailed = entry.bytes && !document;
      return { ...source,
        ...(extractionFailed && { extractionFailed: true }),
        ...(document && { pages: document.pages, pageStatus: document.pageStatus, sections: document.sections }),
        inspection: { extractionMs: extractionMs ?? Date.now() - started, extractedBlocks: document?.blocks?.length ?? 0,
          identity: extractionFailed ? 'not_attempted' : 'unavailable',
          failure: signal.aborted ? 'source_timeout' : extractionFailed ? 'extraction_failed' : 'identity_or_retrieval_failed' },
        note: error.status && error.code?.startsWith('AJR_')
        ? error.message : 'This article could not be read. Check the link or supply an authorised PDF, DOCX or pasted text.' };
    }
  }

  async function servePrompt({ req, res, owner, send }) {
    if (req.method === 'GET') {
      send(res, 200, { provider: draftAssistance?.provider ?? null, limits: answerLimits });
      return;
    }
    if (req.method !== 'POST') throw missing();
    if (answerRequests.has(owner) || answerRequests.size >= 2) {
      throw ajrError(429, 'AJR_ANSWER_BUSY', 'Studio is processing an article question. Wait and try again.');
    }
    answerRequests.add(owner);
    const connection = new AbortController();
    const abortOnClose = () => { if (!res.writableEnded) connection.abort(); };
    res.once?.('close', abortOnClose);
    const signal = AbortSignal.any([connection.signal, AbortSignal.timeout(330_000)]);
    const sourceDeadline = AbortSignal.timeout(230_000);
    let processingId;
    try {
      const maximum = Math.ceil(answerLimits.fileBytes / 3) * 4 + answerLimits.textCharacters * 6 + 50_000;
      const input = await uploadInput(req, maximum);
      const sessionId = input?.sessionId ?? id();
      if (!workspaceId(sessionId)) throw missing();
      const record = workspaceSessions.get(owner, answerFeature, sessionId);
      if (record?.state === 'completed') {
        send(res, 200, { ...record.result, sessionId });
        return;
      }
      if (input?.provider !== (draftAssistance?.provider ?? null)) {
        throw ajrError(409, 'AJR_ASSISTANCE_PROVIDER_CHANGED', 'Confirm the named writing provider before sending article passages.');
      }
      const prompt = ajrText(input.prompt, answerLimits.promptCharacters, 'your prompt', true);
      const entries = parsePromptSources(input.sources);
      const searchAccessible = input.searchAccessible === true;
      const savedSources = entries.map(entry => ({
        id: entry.id, label: entry.label, kind: entry.kind,
        ...(entry.bytes ? { uploadName: entry.label } : {}),
        ...(entry.pasted ? { text: entry.pasted } : {}),
        ...(entry.kind === 'doi' ? { value: entry.value } : {}),
        ...(entry.kind === 'url' ? { value: entry.value.split('?')[0], reenterLink: entry.value.includes('?') } : {})
      }));
      if (!workspaceSessions.start(owner, answerFeature, sessionId,
        { title: prompt.slice(0, 100), count: entries.length, input: { prompt, sources: savedSources, searchAccessible } })) throw wrongState();
      processingId = sessionId;
      const sources = [];
      let remainingPages = AJR_LIMITS.pages;
      for (const entry of entries) {
        signal.throwIfAborted();
        const lookupSignal = AbortSignal.any([signal, sourceDeadline, AbortSignal.timeout(entry.bytes || entry.kind === 'url' || searchAccessible ? 145_000 : 18_000)]);
        let source;
        try {
          lookupSignal.throwIfAborted();
          source = await resolvePromptSource(owner, entry, lookupSignal, remainingPages, searchAccessible);
        } catch (error) {
          if (!lookupSignal.aborted || signal.aborted) throw error;
          source = { id: entry.id, label: entry.label, coverage: 'unavailable', verification: 'unconfirmed',
            ...(entry.bytes && { uploadName: entry.label, extractionFailed: true }),
            publicationStatus: 'unknown', pages: 0, blocks: [], inspection: { failure: 'source_timeout' }, note: 'Article processing reached its time limit. Try a smaller authorised copy or paste relevant passages.' };
        }
        sources.push(source);
        remainingPages -= source.pages;
      }
      const selected = deduplicatePromptSources(sources);
      const result = await answerAjrPrompt({ prompt, sources: selected }, draftAssistance?.writer, signal);
      signal.throwIfAborted();
      const savedResult = { ...result, diagnostics: { ...result.diagnostics, searchAccessible }, sources: selected.map(({ blocks, ...summary }) => summary) };
      workspaceSessions.finish(owner, answerFeature, processingId, savedResult);
      processingId = null;
      send(res, 200, { ...savedResult, sessionId });
    } catch (error) {
      if (connection.signal.aborted) return;
      if (signal.aborted) throw ajrError(504, 'AJR_ANSWER_TIMEOUT', 'Studio reached the processing time limit. Try fewer articles or a more focused question.');
      throw error;
    } finally {
      if (processingId) workspaceSessions.finish(owner, answerFeature, processingId, null);
      res.removeListener?.('close', abortOnClose);
      answerRequests.delete(owner);
    }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS ajr_reviews (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES users(id), state TEXT NOT NULL,
      revision INTEGER NOT NULL, hash TEXT NOT NULL, payload TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ajr_reviews_owner ON ajr_reviews(owner, updated_at);
    CREATE TABLE IF NOT EXISTS ajr_files (
      review_id TEXT NOT NULL REFERENCES ajr_reviews(id) ON DELETE CASCADE, source_id TEXT NOT NULL,
      sha TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(review_id,source_id)
    );
    CREATE TABLE IF NOT EXISTS ajr_jobs (
      id TEXT PRIMARY KEY, review_id TEXT NOT NULL REFERENCES ajr_reviews(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL, phase TEXT NOT NULL, input_hash TEXT NOT NULL, state TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(review_id,revision,phase)
    );
    CREATE TABLE IF NOT EXISTS ajr_approvals (
      review_id TEXT NOT NULL REFERENCES ajr_reviews(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL, stage INTEGER NOT NULL, owner TEXT NOT NULL,
      hash TEXT NOT NULL, snapshot TEXT NOT NULL, acknowledged INTEGER NOT NULL, approved_at TEXT NOT NULL,
      PRIMARY KEY(review_id,revision,stage)
    );
    CREATE TABLE IF NOT EXISTS ajr_exports (
      review_id TEXT NOT NULL REFERENCES ajr_reviews(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
      format TEXT NOT NULL, hash TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(review_id,revision,format)
    );
    UPDATE ajr_jobs SET state='interrupted' WHERE state='running';
  `);
  const run = (query, ...args) => db.prepare(query).run(...args);
  const get = (query, ...args) => db.prepare(query).get(...args);
  const all = (query, ...args) => db.prepare(query).all(...args);
  const active = new Map();
  const toReview = row => {
    const payload = JSON.parse(row.payload);
    return { ...payload, id: row.id, state: row.state, hash: row.hash, revision: row.revision,
      updatedAt: row.updated_at };
  };
  const find = (reviewId, owner) => {
    const row = get('SELECT * FROM ajr_reviews WHERE id=? AND owner=?', reviewId, owner);
    if (!row) throw missing();
    return toReview(row);
  };
  const cleanPayload = ({ id: key, state, hash, revision, updatedAt, ...fields }) => fields;
  function mutate(review, updates, state = review.state, revision = review.revision) {
    const payload = plain({ ...cleanPayload(review), ...updates });
    const hash = digest(plain([review.id, state, revision, payload]));
    const updatedAt = timestamp();
    const changed = run('UPDATE ajr_reviews SET state=?,revision=?,hash=?,payload=?,updated_at=? WHERE id=? AND hash=?',
      state, revision, hash, payload, updatedAt, review.id, review.hash);
    if (!changed.changes) throw stale();
    return { ...JSON.parse(payload), id: review.id, state, revision, hash, updatedAt };
  }
  function transaction(callback) {
    db.exec('BEGIN IMMEDIATE');
    try { const value = callback(); db.exec('COMMIT'); return value; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function publicReview(review) {
    const { draft, sources, ...rest } = review;
    const articles = review.state === 'blocked' && review.brief.mode === 'guided'
      ? sources.flatMap((source, index) => source.unverifiedReading && source.role === 'target_article' && !source.doi
        ? [{ sourceId: source.id, label: source.name || source.submitted?.title || `Target article ${index + 1}`, excerpts: source.unverifiedReading }]
        : [])
      : [];
    const unverifiedWorksheet = articles.length ? {
      title: 'Private guided reading worksheet · Unverified',
      notice: 'Use these prompts for private reading. Approval and export require a verified article.',
      prompts: [
        'Where does the article state its research question?',
        'Which study methods does the article describe?',
        'Which limitations does the article identify?',
        'Where can you confirm the publication details or find a version with a DOI?'
      ],
      articles
    } : null;
    const retryExport = review.state === 'failed' && review.errorCode !== 'AJR_STATUS_EXPIRED' && (review.exportRetries ?? 0) < maximumExportRetries &&
      !!get("SELECT 1 FROM ajr_jobs WHERE review_id=? AND revision=? AND phase='export' AND state IN ('failed','interrupted')",
        review.id, review.revision);
    return { ...rest, sources: sources.map(({ unverifiedReading, ...source }) => source),
      draft_assistance: draftAssistance?.writer && review.brief.mode !== 'guided' && !review.brief.guidedOnly
        ? { provider: draftAssistance.provider, ...AJR_DRAFT_LIMITS } : null,
      retry_export: retryExport,
      ...(unverifiedWorksheet ? { unverifiedWorksheet } : {}),
      draft: draft ? { sections: draft.sections, preview: draft.preview, wordCount: draft.wordCount, validation: draft.validation } : null,
      approvals: all('SELECT stage,hash,approved_at AS approvedAt FROM ajr_approvals WHERE review_id=? AND revision=? ORDER BY stage', review.id, review.revision),
      validation: draft?.validation ?? null };
  }
  for (const row of all(`SELECT r.*,j.phase AS interrupted_phase FROM ajr_reviews r JOIN ajr_jobs j ON j.review_id=r.id AND j.revision=r.revision
    AND j.input_hash=r.hash WHERE j.state='interrupted'`)) {
    const error = row.interrupted_phase === 'export'
      ? 'Studio restarted before the files were ready. You can retry export from the approved review.'
      : 'Processing stopped when Studio restarted. Start a new revision of the interrupted stage.';
    mutate(toReview(row), { error }, 'failed');
  }

  function create(owner, input) {
    const reviewId = input?.sessionId ?? id();
    if (typeof reviewId !== 'string' || !/^[a-f0-9]{32}$/.test(reviewId)) throw ajrError(422, 'AJR_SESSION_ID', 'Start a new journal review and try again.');
    if (get('SELECT 1 FROM ajr_reviews WHERE id=?', reviewId)) return find(reviewId, owner);
    const total = get('SELECT COUNT(*) AS n FROM ajr_reviews WHERE owner=?', owner).n;
    if (total >= 20) throw ajrError(429, 'AJR_REVIEW_LIMIT', 'Delete an unused AJR review before creating another.');
    const brief = normalizeBrief(input);
    const createdAt = timestamp();
    const payload = plain({ brief, sources: [], evidence: [], outline: [], coverage: [], appraisals: [], draft: null, preflight: null, error: null,
      warnings: [], createdAt, specification: 'AJR-1.0', verificationPolicy: 'v4.6-strict-typescript' });
    const hash = digest(plain([reviewId, 1, payload]));
    run('INSERT INTO ajr_reviews VALUES(?,?,?,?,?,?,?)', reviewId, owner, 'draft_intake', 1, hash, payload, createdAt);
    return find(reviewId, owner);
  }

  function enqueue(review, phase, fields = {}) {
    const changed = mutate(review, { error: null, ...fields }, pendingStates[phase]);
    const jobId = id();
    run('INSERT INTO ajr_jobs VALUES(?,?,?,?,?,?,?)', jobId, review.id, review.revision, phase, changed.hash, 'queued', timestamp());
    return { review: changed, job_id: jobId };
  }
  const queued = () => get(`SELECT j.*,r.owner FROM ajr_jobs j JOIN ajr_reviews r ON r.id=j.review_id
      WHERE j.state='queued' ORDER BY j.updated_at LIMIT 1`);

  async function runSource(review, source, signal) {
    signal.throwIfAborted();
    // Resume settled source versions without repeating provider calls unless intake is revised.
    if (source.verification_level === 'fully_metadata_verified' && source.checked_at && Date.now() - Date.parse(source.checked_at) < 7 * day) return source;
    if (source.attempts >= 5 || source.consecutiveFailures >= 3) {
      return { ...source, warnings: [...(source.warnings || []).slice(0, 4), 'Verification attempt limit reached. Replace this source to resolve it.'] };
    }
    let document = null;
    if (source.kind === 'document') {
      const file = get('SELECT bytes,sha FROM ajr_files WHERE review_id=? AND source_id=?', review.id, source.id);
      if (!file) throw ajrError(409, 'AJR_FILE_MISSING', 'Upload this source again.');
      document = await extractor({ name: source.name, bytes: Buffer.from(file.bytes), signal });
      source = { ...source, contentHash: file.sha, pages: document.pages, extractionFormat: document.format };
    }
    if (!isScholarly(source)) {
      return { ...source, blocks: document?.blocks ?? [{ locator: 'Submitted text', text: source.value }],
        warnings: document?.warnings ?? [], access_status: document ? document.blocks.length ? 'partial_text' : 'unavailable' : 'full_text' };
    }
    const { missing_doi: missingDoi, ...result } = await resolver.resolve({ kind: source.kind, value: source.value, confirmedDoi: source.confirmedDoi,
      blocks: document?.blocks, pages: document?.pages, pageStatus: document?.pageStatus, sections: document?.sections, frontPage: document?.frontPage, coverAbstract: document?.coverAbstract,
      retrievePublisherAbstract: !!document?.frontPage }, signal);
    const verified = result.verification_level === 'fully_metadata_verified';
    const unverifiedReading = missingDoi && !verified && !source.confirmedDoi && source.role === 'target_article' && review.brief.mode === 'guided'
      ? (document?.blocks ?? []).slice(0, 3).map(({ locator, text }) => ({ locator, text: text.slice(0, 400) }))
      : null;
    return { ...source, ...result, doi: result.doi || source.doi, attempts: source.attempts + 1,
      unverifiedReading, consecutiveFailures: verified ? 0 : source.consecutiveFailures + 1,
      warnings: [...(document?.warnings || []), ...(result.warnings || [])] };
  }

  async function processSources(review, signal, checkpoint) {
    let current = review;
    for (const source of review.sources) {
      let result;
      try { result = await runSource(current, source, signal); }
      catch (error) {
        signal.throwIfAborted();
        result = { ...source, attempts: source.attempts + 1, consecutiveFailures: source.consecutiveFailures + 1,
          access_status: 'processing_failed', warnings: [error.status ? error.message : 'The source could not be processed. Check the input and retry.'] };
      }
      const sources = current.sources.map(item => item.id === source.id ? result : item);
      current = checkpoint(current, { sources });
      if (sources.reduce((total, item) => total + (item.pages || 0), 0) > AJR_LIMITS.pages) {
        return { current, error: 'The files exceed 200 pages. Remove or replace one of them before continuing.' };
      }
    }
    return { current, error: sourceBlocker(current) };
  }

  async function processJob(job) {
    const abort = new AbortController();
    active.set(job.review_id, abort);
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(300_000)]);
    let review = find(job.review_id, job.owner);
    try {
      if (review.hash !== job.input_hash || review.state !== pendingStates[job.phase]) throw stale();
      const checkpoint = (current, fields) => transaction(() => {
        signal.throwIfAborted();
        const snapshot = mutate(current, fields);
        run('UPDATE ajr_jobs SET input_hash=?,updated_at=? WHERE id=?', snapshot.hash, timestamp(), job.id);
        return snapshot;
      });
      let updates = {};
      let state = nextState[job.phase];
      if (job.phase === 'sources') {
        const processed = await processSources(review, signal, (current, fields) => {
          review = checkpoint(current, fields);
          return review;
        });
        review = processed.current;
        if (processed.error) { updates.error = processed.error; state = 'blocked'; }
      } else if (job.phase === 'evidence') {
        updates = initialEvidence(review);
      } else if (job.phase === 'draft') {
        if (review.draftProvider) {
          const writer = review.draftProvider === draftAssistance?.provider ? draftAssistance.writer : null;
          updates = await generateAjrDraft(review, writer, signal);
        } else {
          updates.draft = buildDraft(review, prepareDraft(review));
        }
      } else if (job.phase === 'export') {
        signal.throwIfAborted();
        assertFreshPublicationStatus(review);
        const formats = Object.keys(ajrFormats).map(format => ({ format, bytes: exporter(review, format) }));
        transaction(() => {
          for (const file of formats) run('INSERT INTO ajr_exports VALUES(?,?,?,?,?)', review.id, review.revision, file.format, digest(file.bytes), file.bytes);
          mutate(review, {}, state);
          run("UPDATE ajr_jobs SET state='done',updated_at=? WHERE id=?", timestamp(), job.id);
        });
        return;
      }
      signal.throwIfAborted();
      transaction(() => {
        mutate(review, updates, state);
        run("UPDATE ajr_jobs SET state='done',updated_at=? WHERE id=?", timestamp(), job.id);
      });
    } catch (error) {
      transaction(() => {
        if (!abort.signal.aborted && get('SELECT hash FROM ajr_reviews WHERE id=?', review.id)?.hash === review.hash) {
          const expired = error.code === 'AJR_STATUS_EXPIRED';
          const message = expired ? error.message : job.phase === 'export'
            ? ((review.exportRetries ?? 0) < maximumExportRetries
              ? 'Studio could not prepare the files. You can retry export from the approved review.'
              : 'Studio could not prepare the files after two retries.')
            : signal.aborted ? 'The stage reached its time limit. Start a revision with a smaller input.'
              : error.status ? error.message : 'The stage could not finish. Start a revision and retry.';
          mutate(review, { error: message, errorCode: expired ? error.code : null }, 'failed');
        }
        run("UPDATE ajr_jobs SET state='failed',updated_at=? WHERE id=? AND state='running'", timestamp(), job.id);
      });
    } finally {
      active.delete(job.review_id);
      schedule();
    }
  }

  let scheduled = false;
  function schedule() {
    if (scheduled || active.size) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      if (active.size) return;
      const job = queued();
      if (job && run("UPDATE ajr_jobs SET state='running',updated_at=? WHERE id=? AND state='queued'", timestamp(), job.id).changes) {
        processJob(job).catch(() => console.error('AJR job could not recover.'));
      }
    });
  }
  schedule();

  function assertFreshPublicationStatus(review) {
    if (review.sources.filter(isScholarly).some(source => !Number.isFinite(Date.parse(source.publication_checked_at)) ||
      Date.now() - Date.parse(source.publication_checked_at) > day)) {
      throw ajrError(409, 'AJR_STATUS_EXPIRED', 'Check publication status again before approving or exporting this review.');
    }
  }

  function assertApproval(review, stage, input) {
    if (review.state !== phases[stage]) throw wrongState();
    if (stage === 1) {
      const reason = sourceBlocker(review);
      if (reason) throw ajrError(409, 'AJR_IDENTITY_OR_ACCESS', reason);
    }
    if (stage === 2) {
      assertEvidence(review);
      if (input.generateDraft === true && (review.brief.mode === 'guided' || review.brief.guidedOnly || !draftAssistance?.writer)) {
        throw ajrError(409, 'AJR_ASSISTANCE_UNAVAILABLE', 'Draft assistance is unavailable for this review. Approve the evidence to continue without it.');
      }
      if (input.generateDraft === true && input.draftProvider !== draftAssistance.provider) {
        throw ajrError(409, 'AJR_ASSISTANCE_PROVIDER_CHANGED', 'Refresh the review and confirm which writing service may receive the approved material.');
      }
    }
    if (stage === 3) {
      if (input.acknowledge !== true) throw ajrError(422, 'AJR_ACKNOWLEDGEMENT', 'Confirm you inspected all claims, evidence and publication-status limitations.');
      const validation = buildDraft(review, review.draft?.sections ?? []);
      if (!validation.validation.passed) throw ajrError(409, 'AJR_DRAFT_INVALID', validation.validation.problems[0]);
      const required = review.brief.mode === 'guided' ? [] : validation.sections.flatMap((section, sectionIndex) =>
        section.claims.flatMap((claim, claimIndex) =>
          ['reported_fact', 'reported_interpretation'].includes(claim.type) ? [] : [`${sectionIndex}:${claimIndex}`]));
      const confirmed = input.confirmedClaims ?? [];
      if (!Array.isArray(confirmed) || confirmed.length !== required.length ||
        new Set(confirmed).size !== required.length || confirmed.some(key => !required.includes(key))) {
        throw ajrError(422, 'AJR_CLAIM_CONFIRMATION', 'Inspect the approved evidence and confirm each interpretation, comparison, or application.');
      }
      assertFreshPublicationStatus(review);
      return required;
    }
  }

  function revise(review, stage) {
    if (![1, 2, 3].includes(stage) || Object.values(pendingStates).includes(review.state)) throw wrongState();
    const revision = review.revision + 1;
    const updates = { error: null, errorCode: null, warnings: [], draft: null, exportRetries: 0,
      ...(stage < 3 ? { draftProvider: null, generation: null } : {}) };
    if (stage === 1) {
      const sources = review.sources.map(source => ({ ...source, checked_at: null, unverifiedReading: null }));
      return mutate(review, { ...updates, sources, preflight: null, discoveryUsed: false, discoveryQuery: null,
        evidence: [], coverage: [], outline: [], appraisals: [] }, 'draft_intake', revision);
    }
    const needed = stage === 2 ? [1] : [1, 2];
    const saved = all('SELECT * FROM ajr_approvals WHERE review_id=? AND revision=?', review.id, review.revision);
    if (needed.some(value => !saved.some(record => record.stage === value))) throw ajrError(409, 'AJR_REVISION_SCOPE', 'Revise from the earliest unapproved stage.');
    return transaction(() => {
      for (const record of saved.filter(item => needed.includes(item.stage))) run('INSERT INTO ajr_approvals VALUES(?,?,?,?,?,?,?,?)',
        review.id, revision, record.stage, record.owner, record.hash, record.snapshot, record.acknowledged, record.approved_at);
      if (stage === 3) updates.draft = review.draft ?? buildDraft(review, prepareDraft(review));
      return mutate(review, updates, phases[stage], revision);
    });
  }

  async function serve({ req, res, url, owner, send, body }) {
    const correlationId = id();
    const reply = (status, review, extra = {}) => send(res, status, { review: publicReview(review), ...extra });
    try {
      if (url.pathname === ajrAnswerPath) {
        await servePrompt({ req, res, owner, send });
        return;
      }
      if (url.pathname === answerSessionPath && req.method === 'POST') {
        throw ajrError(422, 'AJR_EMPTY_SESSION', 'Submit a question and at least one article to save a session.');
      }
      if (url.pathname.startsWith(answerSessionPath + '/') && req.method === 'GET') {
        const record = workspaceSessions.get(owner, answerFeature, url.pathname.slice(answerSessionPath.length + 1));
        if (!record) throw missing();
        send(res, 200, { session: record }); return;
      }
      const suffix = url.pathname.startsWith(basePath) ? url.pathname.slice(basePath.length) : '/invalid';
      const method = req.method;
      if (!suffix && method === 'GET') {
        const reviews = all('SELECT * FROM ajr_reviews WHERE owner=? ORDER BY updated_at DESC', owner).map(row => {
          const review = toReview(row);
          return { id: review.id, title: review.brief.title, mode: review.brief.mode, state: review.state, updatedAt: review.updatedAt, createdAt: review.createdAt ?? null,
            articleCount: review.sources.filter(source => ['target_article','supporting_article'].includes(source.role)).length };
        });
        reviews.push(...workspaceSessions.list(owner, answerFeature).map(({ itemCount, ...item }) =>
          ({ ...item, articleCount: itemCount, mode: 'answer' })));
        reviews.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        send(res, 200, { enabled: true, reviews }); return;
      }
      if (!suffix && method === 'POST') { reply(201, create(owner, await body(req))); return; }
      const route = reviewPath.exec(suffix);
      if (!route) throw missing();
      const [, reviewId, action, detail] = route;
      let review = find(reviewId, owner);
      if (method === 'GET') {
        if (!action || action === 'evidence') {
          if (action === 'evidence') send(res, 200, { evidence: review.evidence, hash: review.hash });
          else reply(200, review);
          return;
        }
        if (action === 'exports' && Object.hasOwn(ajrFormats, detail || '') && review.state === 'completed') {
          const file = get('SELECT bytes,hash FROM ajr_exports WHERE review_id=? AND revision=? AND format=?', review.id, review.revision, detail);
          if (!file) throw missing();
          const bytes = Buffer.from(file.bytes);
          if (digest(bytes) !== file.hash) throw ajrError(503, 'AJR_EXPORT_INTEGRITY', 'The export could not be verified.');
          const { extension, mime } = ajrFormats[detail];
          res.writeHead(200, { 'Content-Type': mime, 'Content-Disposition': `attachment; filename="ajr-${review.id}.${extension}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
          res.end(bytes); return;
        }
        throw missing();
      }
      if (method === 'DELETE') {
        if (url.searchParams.get('hash') !== review.hash) throw stale();
        if (!action) {
          active.get(review.id)?.abort();
          transaction(() => {
            for (const table of ['ajr_exports', 'ajr_files', 'ajr_approvals', 'ajr_jobs']) run(`DELETE FROM ${table} WHERE review_id=?`, review.id);
            run('DELETE FROM ajr_reviews WHERE id=? AND owner=?', review.id, owner);
          });
          send(res, 200, { deleted: true }); return;
        }
        if (action !== 'sources' || review.state !== 'draft_intake' || !review.sources.some(source => source.id === detail)) throw wrongState();
        review = transaction(() => {
          run('DELETE FROM ajr_files WHERE review_id=? AND source_id=?', review.id, detail);
          return mutate(review, { sources: review.sources.filter(source => source.id !== detail), preflight: null });
        });
        reply(200, review); return;
      }
      if (!['POST', 'PATCH'].includes(method)) throw missing();
      const input = action === 'sources' && method === 'POST' ? await uploadInput(req) : await body(req);
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw ajrError(400, 'AJR_JSON', 'Submit a review data object.');
      review = find(reviewId, owner);
      if (input.hash !== review.hash) {
        if (action === 'approvals' && method === 'POST' && get('SELECT 1 FROM ajr_approvals WHERE review_id=? AND revision=? AND stage=? AND hash=?',
          review.id, review.revision, Number(input.stage), String(input.hash))) { reply(200, review); return; }
        throw stale();
      }
      if (action === 'brief' && method === 'PATCH' && review.state === 'draft_intake') {
        reply(200, mutate(review, { brief: normalizeBrief(input), preflight: null })); return;
      }
      if (action === 'sources' && method === 'POST' && review.state === 'draft_intake') {
        const { source, bytes } = sourceInput(input, review);
        review = transaction(() => {
          if (bytes) {
            const sha = digest(bytes);
            if (get('SELECT 1 FROM ajr_files WHERE review_id=? AND sha=?', review.id, sha)) throw ajrError(409, 'AJR_DUPLICATE_FILE', 'This file already belongs to the review.');
            const used = get('SELECT COALESCE(SUM(length(f.bytes)),0) AS bytes FROM ajr_files f JOIN ajr_reviews r ON r.id=f.review_id WHERE r.owner=?', owner).bytes;
            if (used + bytes.length > 125 * 1024 * 1024) throw ajrError(413, 'AJR_STORAGE_LIMIT', 'Remove unused documents before uploading more.');
            run('INSERT INTO ajr_files VALUES(?,?,?,?)', review.id, source.id, sha, bytes);
          }
          return mutate(review, { sources: [...review.sources, source], preflight: null });
        });
        reply(201, review); return;
      }
      if (action === 'sources' && method === 'PATCH' && ['draft_intake', 'blocked'].includes(review.state)) {
        const source = review.sources.find(item => item.id === detail);
        if (!source || !isScholarly(source)) throw missing();
        const confirmedDoi = ajrText(input.confirmedDoi, 2_048, 'a DOI', true);
        const offered = source.candidates?.find(candidate => candidate.doi === confirmedDoi);
        if (!offered) throw ajrError(422, 'AJR_DOI_CONFIRMATION', 'Choose a DOI from the displayed options or replace the source.');
        const updated = { ...source, confirmedDoi, checked_at: null };
        const reviseIntake = review.state === 'blocked';
        reply(200, mutate(review, { sources: review.sources.map(item => item.id === detail ? updated : item), preflight: null, error: null,
          ...(reviseIntake ? { discoveryUsed: false, discoveryQuery: null } : {}) },
          'draft_intake', reviseIntake ? review.revision + 1 : review.revision));
        return;
      }
      if (action === 'preflight' && method === 'POST' && review.state === 'draft_intake') {
        const estimate = preflight(review);
        reply(200, mutate(review, { preflight: estimate }), { preflight: estimate }); return;
      }
      if (action === 'discover' && method === 'POST' && review.state === 'draft_intake' && review.brief.supportPolicy === 'discovery') {
        if (review.discoveryUsed) throw ajrError(429, 'AJR_DISCOVERY_BUDGET', 'The supporting search allowance for this revision is used.');
        const query = ajrText(input.query, 250, 'supporting search query', true);
        review = mutate(review, { discoveryUsed: true, discoveryQuery: query });
        const candidates = await resolver.discover({ query, fromYear: review.brief.fromYear, toYear: review.brief.toYear, waiveWindow: review.brief.waiveWindow }, AbortSignal.timeout(15_000));
        reply(200, review, { candidates }); return;
      }
      if (action === 'jobs' && method === 'POST' && review.state === 'draft_intake' && input.phase === 'sources') {
        if (input.confirmed !== true || !review.preflight) throw ajrError(409, 'AJR_PREFLIGHT_REQUIRED', 'Check the preflight and confirm processing first.');
        const result = transaction(() => enqueue(review, 'sources'));
        schedule(); reply(202, result.review, { job_id: result.job_id }); return;
      }
      if (action === 'jobs' && method === 'POST' && review.state === 'failed' && input.phase === 'export') {
        const job = get("SELECT id FROM ajr_jobs WHERE review_id=? AND revision=? AND phase='export' AND state IN ('failed','interrupted')",
          review.id, review.revision);
        const approved = get('SELECT 1 FROM ajr_approvals WHERE review_id=? AND revision=? AND stage=3',
          review.id, review.revision);
        if (!job || !approved) throw wrongState();
        const retries = review.exportRetries ?? 0;
        if (retries >= maximumExportRetries) throw ajrError(409, 'AJR_EXPORT_RETRY_LIMIT', 'This approved review has reached its export retry limit.');
        assertFreshPublicationStatus(review);
        const changed = transaction(() => {
          const snapshot = mutate(review, { error: null, exportRetries: retries + 1 }, 'exporting');
          run("UPDATE ajr_jobs SET input_hash=?,state='queued',updated_at=? WHERE id=?", snapshot.hash, timestamp(), job.id);
          return snapshot;
        });
        schedule(); reply(202, changed, { job_id: job.id }); return;
      }
      if (action === 'approvals' && method === 'POST') {
        const stage = Number(input.stage);
        const confirmedClaims = assertApproval(review, stage, input);
        const draftFields = stage === 2
          ? { draftProvider: input.generateDraft === true ? draftAssistance.provider : null, generation: null }
          : stage === 3 ? { exportRetries: 0 } : {};
        const result = transaction(() => {
          const snapshot = { ...cleanPayload(review), ...draftFields, ...(confirmedClaims ? { confirmedClaims } : {}) };
          run('INSERT INTO ajr_approvals VALUES(?,?,?,?,?,?,?,?)', review.id, review.revision, stage, owner, review.hash,
            plain(snapshot), Number(input.acknowledge === true), timestamp());
          return enqueue(review, ['evidence', 'draft', 'export'][stage - 1], draftFields);
        });
        schedule(); reply(202, result.review, { job_id: result.job_id }); return;
      }
      if (action === 'evidence' && method === 'PATCH' && review.state === 'awaiting_ajr2') {
        reply(200, mutate(review, normalizeEvidence(review, input))); return;
      }
      if (action === 'draft' && method === 'PATCH' && review.state === 'awaiting_ajr3') {
        reply(200, mutate(review, { draft: buildDraft(review, input.sections) })); return;
      }
      if (action === 'revisions' && method === 'POST') {
        reply(200, revise(review, Number(input.stage))); return;
      }
      if (action === 'cancel' && method === 'POST' && review.state !== 'completed') {
        active.get(review.id)?.abort();
        review = transaction(() => {
          run("UPDATE ajr_jobs SET state='cancelled',updated_at=? WHERE review_id=? AND state IN ('queued','running')", timestamp(), review.id);
          return mutate(review, { error: null }, 'cancelled');
        });
        reply(200, review); return;
      }
      throw wrongState();
    } catch (error) {
      send(res, error.status || 500, publicError(error, correlationId));
    }
  }
  return { serve };
}
