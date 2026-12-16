import assert from 'node:assert/strict';
import test from 'node:test';
import { answerAjrPrompt, AJR_PROMPT_LIMITS } from '../ajr-prompt.mjs';

const source = text => ({
  id: 'S1', label: 'Study', coverage: 'full_text', verification: 'verified',
  blocks: [{ locator: 'PDF page 4', text }]
});

const submission = text => ({ prompt: 'Explain the findings.', sources: [source(text)] });
const modelResponse = (text, quote) => JSON.stringify({
  status: 'answered',
  sections: [{ heading: 'Findings', claims: [{ text, type: 'reported', evidence: [{ id: 'E1', quote }] }] }],
  limitations: []
});

test('rejects apparent quotes that cut a word, signed number, percentage or exponent', async () => {
  const input = submission('The study enrolled 120 participants. The difference was insignificant. ' +
    'The response changed −15%. The estimated p-value was 1.2e-3.');
  const cases = [
    ['The study enrolled 20 participants.', '20 participants.'],
    ['The difference was significant.', 'significant.'],
    ['The response changed 15%.', '15%. The estimated'],
    ['The response changed by 15.', 'The response changed −15'],
    ['The estimated p-value was 1.2.', 'The estimated p-value was 1.2']
  ];
  for (const [claim, quote] of cases) {
    let attempts = 0;
    const answer = await answerAjrPrompt(input, async () => {
      attempts++;
      return modelResponse(claim, quote);
    });
    assert.equal(answer.status, 'extractive_fallback');
    assert.deepEqual(answer.sections, []);
    assert.ok(answer.diagnostics.attempts.every(attempt => attempt.validation.rejected.some(item => item.reason === 'quotation')));
    assert.equal(attempts, AJR_PROMPT_LIMITS.attempts);
  }
});

test('keeps complete signed numbers and source locators in an evidence-linked answer', async () => {
  const quote = 'The response changed by −15%.';
  const answer = await answerAjrPrompt(submission('The study compared two groups. ' + quote), async () =>
    modelResponse('The study reports a change of -15%.', quote));
  assert.equal(answer.status, 'answered');
  assert.deepEqual(answer.sections[0].claims[0].evidence, [
    { sourceId: 'S1', label: 'Study', locator: 'PDF page 4', excerpt: quote }
  ]);
});

test('keeps useful passages following an oversized token without exposing a token fragment', async () => {
  const quote = 'The study used structured interviews.';
  const answer = await answerAjrPrompt(submission(quote + ' ' + 'x'.repeat(1_450) + ' The authors reported two themes.'),
    async (instructions, input) => {
      assert.ok(instructions.length + input.length <= AJR_PROMPT_LIMITS.inputCharacters);
      const { evidence } = JSON.parse(input);
      assert.deepEqual(evidence.map(item => item.text), [quote, 'The authors reported two themes.']);
      return modelResponse('The study used structured interviews.', quote);
    });
  assert.equal(answer.status, 'limited');
  assert.match(answer.limitations[0], /selected passages/);
});

test('a methods and limitations question retrieves late sections under the provider budget', async () => {
  const blocks = Array.from({ length: 60 }, (_, index) => ({
    locator: 'PDF page ' + (index + 1), section: 'Introduction',
    text: ('The background discusses a fictional context and explains the topic in broad terms. ').repeat(14)
  }));
  blocks.push(
    { locator: 'PDF page 61 (journal page 425), paragraph 2', section: 'Statistical analysis', text: 'The team used a multilevel model with 6000 bootstrap replications.' },
    { locator: 'PDF page 62, paragraph 3', section: 'Limitations', text: 'The cross-sectional design prevents causal conclusions.' },
    { locator: 'PDF page 63', section: 'References', text: 'The bibliography mentions 9000 replications in a different study.' }
  );
  let calls = 0;
  await answerAjrPrompt({ prompt: 'Explain the methodology, statistical analysis and principal limitations.',
    sources: [{ id: 'article-1', label: 'Synthetic study', verification: 'verified', coverage: 'full_text', blocks }] },
  async (_instructions, input) => {
    calls++;
    const { evidence } = JSON.parse(input);
    const analysis = evidence.find(item => item.section === 'Statistical analysis');
    const limitation = evidence.find(item => item.section === 'Limitations');
    assert.match(analysis.locator, /journal page 425/);
    assert.match(limitation.locator, /PDF page 62/);
    assert.ok(evidence.every(item => !item.text.includes('9000')));
    return JSON.stringify({ status: 'answered', limitations: [], sections: [{ heading: 'Methods and limitations',
      claims: [analysis, limitation].map(item => ({ type: 'reported', text: item.text,
        evidence: [{ id: item.id, quote: item.text }] })) }] });
  });
  assert.equal(calls, 1);
});

test('retains valid claims and targets repair at identifier and numerical failures', async () => {
  const quote = 'The study enrolled 120 participants.';
  const make = (text, id = 'E1') => ({ text, type: 'reported', evidence: [{ id, quote }] });
  const response = claims => JSON.stringify({ status: 'answered', sections: [{ heading: 'Methods', claims }], limitations: [] });
  let call = 0;
  const result = await answerAjrPrompt(submission(quote), async (_instructions, input) => {
    call++;
    if (call === 1) return response([make('The study enrolled participants.'), make('The study enrolled 99 participants.'), make('The study enrolled participants.', 'E999')]);
    const { repair } = JSON.parse(input);
    assert.deepEqual(repair.problems.map(item => item.reason), ['number absent from the cited passages', 'unknown or repeated evidence identifier']);
    return response([make('The study enrolled 120 participants.'), make('The study enrolled 99 participants.')]);
  });
  assert.equal(result.status, 'limited');
  assert.deepEqual(result.sections.flatMap(section => section.claims.map(claim => claim.text)),
    ['The study enrolled participants.', 'The study enrolled 120 participants.']);
  assert.equal(result.diagnostics.outcome, 'partial_response');
  assert.ok(!JSON.stringify(result.diagnostics).includes(quote));
  assert.equal(call, 2);
});

test('omits repeated paraphrases backed by the same passage while retaining a distinct finding', async () => {
  const quote = 'The classroom survey invited 80 adult volunteers, and 50 completed questionnaires.';
  const claim = text => ({ text, type: 'reported', evidence: [{ id: 'E1', quote }] });
  const result = await answerAjrPrompt(submission(quote), async () => JSON.stringify({ status: 'answered',
    sections: [{ heading: 'Findings', claims: [
      claim('The classroom survey invited 80 adult volunteers.'),
      claim('The survey invited 80 adult volunteers from the classroom.'),
      claim('The classroom survey had 50 completed questionnaires.')
    ] }], limitations: [] }));
  assert.deepEqual(result.sections[0].claims.map(item => item.text), [
    'The classroom survey invited 80 adult volunteers.',
    'The classroom survey had 50 completed questionnaires.'
  ]);
});

test('groups cited data sources separately and removes repeated methods across different passages', async () => {
  const blocks = [
    { locator: 'PDF page 3', section: 'Methodology', text: 'The team developed a hybrid waiting-time model for disease transmission within a renewal framework.' },
    { locator: 'PDF page 4', section: 'Methodology', text: 'The team developed a hybrid waiting-time renewal model for disease transmission.' },
    { locator: 'PDF page 5', section: 'Methodology', text: 'The study used weekly surveillance data from a public health agency.' },
    { locator: 'PDF page 8', section: 'Results', text: 'The hybrid model produced a closer fit than the baseline model.' }
  ];
  const answer = await answerAjrPrompt({ prompt: 'Identify the data sources, statistical methodology and findings.',
    sources: [{ id: 'S1', label: 'Synthetic model paper', coverage: 'full_text', verification: 'verified', blocks }] },
  async (_instructions, input) => {
    const { evidence } = JSON.parse(input);
    const cited = (text, quote) => ({ text, type: 'reported', evidence: [{
      id: evidence.find(item => item.text.includes(quote)).id, quote
    }] });
    return JSON.stringify({ status: 'answered', limitations: [], sections: [
      { heading: 'Statistical Methodology', claims: [
        cited('The authors developed a hybrid waiting-time model for disease transmission within a renewal framework.', blocks[0].text),
        cited('The team developed a hybrid waiting-time renewal model for disease transmission.', blocks[1].text),
        cited('The study used weekly surveillance data from a public health agency.', blocks[2].text)
      ] },
      { heading: 'Findings', claims: [cited('The hybrid model produced a closer fit than the baseline model.', blocks[3].text)] }
    ] });
  });
  assert.deepEqual(answer.sections.map(section => section.heading),
    ['Statistical Methodology', 'Data sources', 'Findings']);
  assert.equal(answer.sections[0].claims.length, 1);
  assert.equal(answer.sections[1].claims[0].evidence[0].locator, 'PDF page 5');
  assert.equal(answer.sections[2].claims[0].evidence[0].locator, 'PDF page 8');
});

test('rejects an unsupported claim that the article lacks a section', async () => {
  const text = 'The authors discuss a possible constraint on model fit.';
  let call = 0;
  const answer = await answerAjrPrompt(submission(text), async () => {
    call++;
    return modelResponse(call === 1
      ? 'The article does not explicitly list a limitations section.'
      : 'The authors discuss a possible constraint on model fit.', text);
  });
  assert.equal(call, 2);
  assert.equal(answer.diagnostics.attempts[0].validation.rejected[0].reason, 'unsupported_scope');
  assert.deepEqual(answer.sections[0].claims.map(claim => claim.text),
    ['The authors discuss a possible constraint on model fit.']);
});

test('rejects model functions mislabelled as instruments and repairs that component', async () => {
  const quote = 'The study develops a hybrid waiting-time model from weekly surveillance counts.';
  let calls = 0;
  const answer = await answerAjrPrompt({ prompt: 'Explain the measurement instruments and research design.',
    sources: [{ id: 'S1', label: 'Model study', coverage: 'full_text', verification: 'verified',
      blocks: [{ locator: 'PDF page 4', section: 'Methodology', text: quote }] }] }, async (_instructions, input) => {
    calls++;
    const { evidence } = JSON.parse(input);
    const claim = (text, type = 'reported') => ({ text, type, evidence: [{ id: evidence[0].id, quote }] });
    return JSON.stringify({ status: 'answered', limitations: [], sections: calls === 1 ? [
      { heading: 'Research design', claims: [claim('The study develops a hybrid waiting-time model.')] },
      { heading: 'Measurement instruments', claims: [claim('The primary measurement instrument is the hybrid model density and hazard functions.')] }
    ] : [{ heading: 'Measurement instruments', claims: [claim('The described design uses surveillance counts and a mathematical model rather than a participant measurement instrument.', 'analysis')] }] });
  });
  assert.equal(answer.diagnostics.attempts[0].validation.rejected[0].reason, 'category_mismatch');
  assert.equal(calls, 2);
  assert.equal(answer.sections.find(item => item.heading === 'Measurement instruments').claims[0].type, 'analysis');
});

test('deduplicates equivalent findings phrased differently while retaining opposite directions', async () => {
  const quote = 'The hybrid model produced more plausible R0 estimates than baseline models, while another model produced lower estimates.';
  const claim = text => ({ text, type: 'reported', evidence: [{ id: 'E1', quote }] });
  const answer = await answerAjrPrompt(submission(quote), async () => JSON.stringify({ status: 'answered', limitations: [],
    sections: [{ heading: 'Findings', claims: [
      claim('The model provides epidemiologically plausible R0 estimates for measles in Nigeria, outperforming standard exponential and Weibull models that yield implausibly high values.'),
      claim('The HEW model produces more epidemiologically plausible R0 estimates for measles in Nigeria than exponential or Weibull models, which yield implausibly large values.'),
      claim('Another model produced lower estimates for measles in Nigeria.')
    ] }] }));
  assert.equal(answer.sections[0].claims.length, 2);
});

test('an authentication failure returns inspected evidence without retrying or exposing the error', async () => {
  let calls = 0;
  const result = await answerAjrPrompt(submission('The study used structured interviews.'), async () => {
    calls++;
    throw Object.assign(new Error('private provider error'), { code: 'provider_authentication' });
  });
  assert.equal(result.status, 'extractive_fallback');
  assert.equal(result.passages[0].locator, 'PDF page 4');
  assert.equal(result.diagnostics.attempts[0].provider, 'provider_authentication');
  assert.ok(!JSON.stringify(result).includes('private provider error'));
  assert.equal(calls, 1);
});
