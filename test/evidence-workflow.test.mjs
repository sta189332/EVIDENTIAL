import assert from 'node:assert/strict';
import { test } from 'node:test';
import { advanceEvidence } from '../evidence-workflow.mjs';

const sources = [
  { id: 1, abstract: 'Growth forecasts improved after breaks.' },
  { id: 2, abstract: 'Inflation forecasts worsened after breaks.' }
];
const initial = () => ({ stage: 'retrieved', sources, scope: { subfield: 'Forecasting' } });
const comparison = {
  groups: [{
    theme: 'Forecast stability', agreement: 'Both studies compare forecast accuracy.',
    difference: 'The studies find different effects.',
    findings: sources.map(({ id, abstract }) => ({ source: id, quote: abstract, finding: abstract }))
  }],
  gaps: [{ group: 1, description: 'The compared studies leave the role of forecast horizon unresolved.' }]
};
const statement = 'The compared studies report different forecast effects [S1] [S2]. A horizon comparison would test this disagreement.';
const blueprint = {
  framework: { name: 'Regime dependence', rationale: 'Structural breaks change the forecasting regime.' },
  aim: 'Compare errors across forecast horizons.',
  objectives: [
    { objective: 'Measure forecast errors at two horizons.', question: 'How do forecast errors differ across two horizons?' },
    { objective: 'Estimate error changes after breaks.', question: 'How do forecast errors change after breaks?' }
  ]
};
const review = (pass) => ({ checks: blueprint.objectives.map((_, i) => ({
  objective: i + 1, testsProblem: pass || i > 0, alignsFramework: true, matchesObjective: true, reason: 'Check the forecast error comparison.'
})) });
const reply = value => async () => JSON.stringify(value);

test('workflow locks one gap, revises and approves the statement, then repairs failed alignment', async () => {
  const run = initial();
  await assert.rejects(advanceEvidence(run, { action: 'blueprint' }, reply(blueprint)), { code: 'WORKFLOW_ORDER' });
  await advanceEvidence(run, { action: 'identify' }, reply(comparison));
  await assert.rejects(advanceEvidence(run, { action: 'select', gapId: 2 }, reply(null)), { code: 'WORKFLOW_ORDER' });
  await advanceEvidence(run, { action: 'select', gapId: 1 }, reply(null));
  await advanceEvidence(run, { action: 'draft' }, reply({ statement }));
  await advanceEvidence(run, { action: 'revise', feedback: 'Focus on horizon.' }, async (_, data) => {
    assert.equal(data.feedback, 'Focus on horizon.');
    assert.equal(data.previous, statement);
    return JSON.stringify({ statement: statement.replace('disagreement', 'gap') });
  });
  await advanceEvidence(run, { action: 'approve' }, reply(null));
  await assert.rejects(advanceEvidence(run, { action: 'revise' }, reply(null)), { code: 'WORKFLOW_ORDER' });
  const results = [blueprint, review(false), blueprint, review(true)];
  await advanceEvidence(run, { action: 'blueprint' }, async (_, data) => {
    if (results.length === 2) assert.equal(data.feedback.checks[0].testsProblem, false);
    return JSON.stringify(results.shift());
  });
  assert.equal(run.stage, 'complete');
  assert.equal(run.blueprint.objectives.length, 2);
  assert.equal(results.length, 0);
});

test('workflow rejects fabricated excerpts and refuses to compare one retained study', async () => {
  const run = initial();
  const malformed = structuredClone(comparison);
  malformed.groups[0].findings[0].quote = sources[1].abstract;
  await assert.rejects(advanceEvidence(run, { action: 'identify' }, reply(malformed)), { code: 'INVALID_BLUEPRINT' });
  assert.equal(run.stage, 'retrieved');
  await assert.rejects(advanceEvidence({ ...run, sources: sources.slice(0, 1) }, { action: 'identify' }, reply(comparison)), { code: 'INSUFFICIENT_EVIDENCE' });
});

test('failed alignment leaves the problem locked and stops after three attempts', async () => {
  const run = { ...initial(), ...comparison, stage: 'approved', gap: comparison.gaps[0], statement };
  let calls = 0;
  await assert.rejects(advanceEvidence(run, { action: 'blueprint' }, async () =>
    JSON.stringify(++calls % 2 ? blueprint : review(false))), { code: 'ALIGNMENT_FAILED' });
  assert.equal(calls, 6);
  assert.equal(run.stage, 'approved');
  assert.equal(run.blueprint, undefined);
});
