import assert from 'node:assert/strict';
import test from 'node:test';
import { answerAjrPrompt } from '../ajr-prompt.mjs';

const input = { prompt: 'Explain the method.', sources: [{ id: 'S1', label: 'Synthetic source',
  verification: 'verified', coverage: 'full_text', blocks: [
    { locator: 'PDF page 4', text: 'The study used a cross-sectional survey of 120 participants.' }
  ] }] };
const claim = { text: 'The study used a cross-sectional survey.', type: 'reported',
  evidence: [{ id: 'E1', quote: 'The study used a cross-sectional survey' }] };

test('answered response keeps supported claims when limitations is null', async () => {
  const result = await answerAjrPrompt(input, async () => JSON.stringify({ status: 'answered',
    sections: [{ heading: 'Method', claims: [claim] }], limitations: null }));
  assert.equal(result.sections.length, 1);
  assert.equal(result.sections[0].claims.length, 1);
  assert.equal(result.sections[0].claims[0].evidence[0].locator, 'PDF page 4');
});

test('limited response without a limitation remains rejected', async () => {
  const result = await answerAjrPrompt(input, async () => JSON.stringify({ status: 'limited',
    sections: [{ heading: 'Method', claims: [claim] }], limitations: null }));
  assert.equal(result.status, 'extractive_fallback');
  assert.equal(result.sections.length, 0);
});

test('a changed quotation still fails even when answered limitations is null', async () => {
  const result = await answerAjrPrompt(input, async () => JSON.stringify({ status: 'answered',
    sections: [{ heading: 'Method', claims: [{ ...claim, evidence: [{ id: 'E1', quote: 'The study used a longitudinal survey' }] }] }],
    limitations: null }));
  assert.equal(result.status, 'extractive_fallback');
  assert.equal(result.sections.length, 0);
});

test('uncited model statements about missing analyses are not shown as evidence limitations', async () => {
  const result = await answerAjrPrompt(input, async () => JSON.stringify({ status: 'answered',
    sections: [{ heading: 'Method', claims: [claim] }],
    limitations: ['The source provides no formal sensitivity analysis of its priors.'] }));
  assert.equal(result.sections.length, 1);
  assert.ok(result.limitations.every(note => !/sensitivity analysis/i.test(note)));
});

test('repair focuses on missing sampling and findings and merges heading case', async () => {
  const sources = [{ id: 'S1', label: 'Synthetic source', verification: 'verified', coverage: 'full_text', blocks: [
    { locator: 'PDF page 4', section: 'Methodology', text: 'The study used a cross-sectional survey.' },
    { locator: 'PDF page 4', section: 'Methodology', text: 'The team invited 100 employees and received 70 responses.' },
    { locator: 'PDF page 6', section: 'Results', text: 'The analysis found an association between leadership and motivation.' },
  ] }];
  let calls = 0;
  let designId;
  const result = await answerAjrPrompt({ prompt: 'Explain the research design, sampling, and results.', sources }, async (_instructions, input) => {
    calls++;
    const request = JSON.parse(input);
    const design = request.evidence.find(item => item.text.includes('cross-sectional'));
    if (calls === 1) {
      designId = design.id;
      return JSON.stringify({ status: 'answered', limitations: [], sections: [
      { heading: 'Research Design', claims: [{ text: 'The study used a cross-sectional survey.', type: 'reported',
        evidence: [{ id: design.id, quote: design.text }] }] },
      { heading: 'Sampling', claims: [{ text: 'The team received 70 responses.', type: 'reported',
        evidence: [{ id: 'E999', quote: 'received 70 responses' }] }] },
    ] });
    }
    assert.deepEqual(request.repair.targetComponents, ['Sampling', 'Findings']);
    assert.ok(request.evidence.some(item => item.text.includes('invited 100 employees')));
    assert.ok(request.evidence.some(item => item.section === 'Results'));
    const sample = request.evidence.find(item => item.text.includes('invited 100 employees'));
    const finding = request.evidence.find(item => item.section === 'Results');
    return JSON.stringify({ status: 'answered', limitations: [], sections: [
      { heading: 'research design', claims: [{ text: 'The study used a cross-sectional survey.', type: 'reported',
        evidence: [{ id: designId, quote: 'The study used a cross-sectional survey.' }] }] },
      { heading: 'Sampling', claims: [{ text: 'The team received 70 responses.', type: 'reported',
        evidence: [{ id: sample.id, quote: sample.text }] }] },
      { heading: 'Results', claims: [{ text: 'The analysis found an association.', type: 'reported',
        evidence: [{ id: finding.id, quote: finding.text }] }] },
    ] });
  });
  assert.equal(calls, 2);
  assert.deepEqual(result.sections.map(section => section.heading), ['Research Design', 'Sampling', 'Results']);
});

test('unvalidated sampling claim becomes a clearly labeled exact source excerpt', async () => {
  const source = { id: 'S1', label: 'Synthetic source', verification: 'verified', coverage: 'partial_text', blocks: [
    { locator: 'PDF page 4', section: 'Methodology', text: 'The team used a cross-sectional survey.' },
    { locator: 'PDF page 4', section: 'Sampling and participants', text: 'The team used convenience sampling to recruit employees.' },
  ] };
  const answer = await answerAjrPrompt({ prompt: 'Explain the study design and sampling.', sources: [source] },
    async (_instructions, input) => {
      const design = JSON.parse(input).evidence.find(item => item.section === 'Methodology');
      return JSON.stringify({ status: 'answered', limitations: [], sections: [
        ...(design ? [{ heading: 'Research design', claims: [{ text: design.text, type: 'reported',
          evidence: [{ id: design.id, quote: design.text }] }] }] : []),
        { heading: 'Sampling', claims: [{ text: 'The team sampled employees.', type: 'reported',
          evidence: [{ id: 'E999', quote: 'The team sampled employees.' }] }] },
      ] });
    });
  const excerpt = answer.sections.find(section => section.heading === 'Sampling (inspected source excerpt)');
  assert.ok(excerpt);
  assert.equal(excerpt.claims[0].text, excerpt.claims[0].evidence[0].excerpt);
  assert.equal(excerpt.claims[0].evidence[0].locator, 'PDF page 4');
  assert.match(answer.limitations.join(' '), /Check OCR against the page image/);
});

