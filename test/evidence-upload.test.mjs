import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractEvidenceDocument, inspectEvidenceUpload, markdownBlocks } from '../evidence-upload.mjs';
import { advanceEvidence } from '../evidence-workflow.mjs';

const title = 'Multi-step forecasts after structural breaks';
const doi = '10.1000/forecast';
const result = 'The study reported lower forecast errors at two horizons.';
const bytes = Buffer.from(`# ${title}\r\nSmith\r\nDOI: ${doi}\r\n\r\n## Results\r\n${result}\r\n`);
const record = { title, doi, author: 'Smith', peerReview: 'Journal policy' };
const scope = { problem: 'How do structural breaks affect multi-step macroeconomic forecasts?', outcome: 'Forecast accuracy' };
const verified = (input, overrides = {}) => ({
  canonical: { title, doi }, doi, publication_status: 'no_known_notice',
  access_status: 'partial_text', evidence_level: 'full_text_supported',
  verification_level: 'fully_metadata_verified', verification: { step_b_eligible: true }, blocks: input.blocks,
  ...overrides
});
const inspect = (overrides = {}) => inspectEvidenceUpload({
  record, scope, name: 'article.md', bytes, resolve: async input => verified(input),
  generate: async (_, { criteria, passages }) => JSON.stringify({
    checks: criteria.map(([id]) => ({ id, supported: true,
      passages: [{ id: passages.find(block => block.locator.startsWith('Results')).id, quote: result }] }))
  }), ...overrides
});

test('Markdown preserves physical lines and assessment returns versioned evidence', async () => {
  assert.equal(markdownBlocks(bytes)[1].locator, 'Results, lines 5–7');
  assert.throws(() => markdownBlocks(Buffer.from([0xff])), { code: 'MARKDOWN_ENCODING' });
  const assessment = await inspect();
  assert.equal(assessment.eligible, true);
  assert.match(assessment.version, /^[a-f0-9]{64}$/);
  assert.equal(assessment.criteria.find(check => check.id === 'forecast_horizons').excerpts[0].locator, 'Results, lines 5–7');
});

test('unclear identity, publication flags, and fabricated excerpts cannot qualify', async () => {
  const mismatch = await inspect({ resolve: async input => verified(input, { doi: '10.1000/different' }) });
  assert.equal(mismatch.eligible, false);
  const retracted = await inspect({ resolve: async input => verified(input, { publication_status: 'retracted' }) });
  assert.equal(retracted.eligible, false);
  const unsupported = await inspect({ generate: async (_, data) => JSON.stringify({
    checks: data.criteria.map(([id]) => ({ id, supported: true, passages: [{ id: 1, quote: 'Invented and unsupported results.' }] }))
  }) });
  assert.equal(unsupported.eligible, false);
  assert.ok(unsupported.criteria.every(item => !item.supported));
});

test('gap comparison blends full-text and abstract passages with source locators', async () => {
  const uploaded = await inspect();
  const run = { stage: 'retrieved', scope, sources: [
    { id: 1, passages: uploaded.criteria.find(item => item.id === 'findings').excerpts,
      version: uploaded.version, evidenceLevel: uploaded.evidenceLevel, accessStatus: uploaded.accessStatus },
    { id: 2, abstract: 'Average forecast error fell in the second study.' }
  ] };
  await advanceEvidence(run, { action: 'identify' }, async () => JSON.stringify({
    groups: [{ theme: 'Forecast error', agreement: 'Both studies report lower forecast error.',
      difference: 'The studies report different measures.',
      findings: [{ source: 1, quote: result, finding: 'Error fell.' },
        { source: 2, quote: run.sources[1].abstract, finding: 'Error fell.' }] }], gaps: []
  }));
  assert.equal(run.groups[0].findings[0].locator, 'Results, lines 5–7');
  assert.equal(run.groups[0].findings[0].version, uploaded.version);
  assert.equal(run.groups[0].findings[1].evidenceLevel, 'abstract_supported');
});

test('extracts source text with locators without verification or a writing provider', async () => {
  const extracted = await extractEvidenceDocument({ name: 'article.md', bytes });
  assert.equal(extracted.blocks[1].locator, markdownBlocks(bytes)[1].locator);
  assert.ok(extracted.blocks[1].text.includes(result));
  await assert.rejects(extractEvidenceDocument({ name: 'binary.exe', bytes }), { code: 'DOCUMENT_TYPE' });
});
