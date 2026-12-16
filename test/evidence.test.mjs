import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { recoverAbstract } from '../evidence.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { retrieve, screen, plan, validateScope } from '../evidence.mjs';

const input = {
  field: 'Education', subfield: 'Primary education',
  problem: 'Does tutoring affect mathematics achievement in primary schools?',
  factor: 'Tutoring', outcome: 'Mathematics achievement', from: 2021, to: 2025
};
const scope = validateScope(input, 2026);
const abstract = 'A regression tested tutoring and mathematics achievement in primary schools. Results cover 500 observations.';
const article = {
  type: 'journal-article', title: 'Tutoring and mathematics achievement',
  journal: 'Education Research', year: 2024, abstract
};

test('scope validation rejects missing concepts and invalid ranges', () => {
  assert.throws(() => validateScope({ ...input, from: 2026, to: 2023 }, 2026));
  assert.throws(() => validateScope({ ...input, problem: '   ' }, 2026));
  assert.throws(() => validateScope({ ...input, outcome: 'tutoring' }, 2026));
  assert.ok(Object.isFrozen(scope));
});

test('query plan encodes the concepts and locked publication window', () => {
  const [crossref, openAlex] = plan(scope);
  assert.match(crossref.url.searchParams.get('query.bibliographic'), /primary schools/i);
  assert.match(crossref.url.searchParams.get('filter'), /2021-01-01.*2025-12-31/);
  assert.match(openAlex.url.searchParams.get('filter'), /2021-01-01.*2025-12-31/);
});

test('screening rejects commentary, preprints and unrelated papers', () => {
  assert.equal(screen({ ...article, title: 'Editorial: tutoring' }, scope).status, 'excluded');
  assert.equal(screen({ ...article, type: 'journal article preprint' }, scope).status, 'excluded');
  assert.equal(screen({ ...article, abstract: 'Regression on sleep.', title: 'Sleep' }, scope).status, 'excluded');
});

test('screening separates unavailable methods, relevance and peer-review evidence', () => {
  assert.equal(screen({ ...article, abstract: '' }, scope).status, 'review');
  assert.equal(screen({ ...article, abstract: abstract.replace('primary schools', 'universities') }, scope).status, 'review');
  assert.equal(screen(article, scope).status, 'review');
  assert.equal(screen({ ...article, peerReview: 'DOAJ policy' }, scope).status, 'retained');
});

const crossrefRecord = {
  type: article.type, title: [article.title], 'container-title': [article.journal],
  author: [{ family: 'Smith' }],
  published: { 'date-parts': [[2024]] }, abstract, DOI: '10.1000/tutoring', ISSN: ['1234-5678']
};

test('DOI abstract lookup re-screens a matching public abstract without accepting conflicting metadata', async () => {
  const candidate = { ...article, doi: '10.1000/tutoring', abstract: '', status: 'review', peerReview: 'Journal policy' };
  const response = {
    doi: candidate.doi, canonical: { doi: candidate.doi },
    verification_level: 'fully_metadata_verified', verification: { step_b_eligible: true, verification_source: 'Crossref' },
    publication_status: 'no_known_notice', evidence_level: 'abstract_supported',
    blocks: [{ locator: 'Publisher article abstract', text: article.abstract, level: 'abstract_supported' }]
  };
  const conflict = await recoverAbstract(candidate, scope, async () => ({ ...response, canonical: { doi: '10.1000/wrong' } }));
  assert.equal(conflict.updated, false);
  assert.equal(candidate.abstract, '');
  const recovered = await recoverAbstract(candidate, scope, async request => {
    assert.equal(request.retrievePublisherAbstract, true);
    assert.equal(request.confirmedDoi, candidate.doi);
    return response;
  });
  assert.equal(recovered.updated, true);
  assert.equal(candidate.status, 'retained');
  assert.equal(candidate.abstractLocator, 'Publisher article abstract');
});

test('macroeconomic forecasting scope recognises outcome aliases and checks horizon and context', () => {
  const locked = validateScope({
    ...input, field: 'Statistics', subfield: 'Time series analysis', factor: 'Structural breaks',
    outcome: 'Forecasting accuracy',
    problem: 'How do structural breaks affect multi-step forecasting accuracy in non-stationary macroeconomic time series?'
  }, 2026);
  const study = {
    ...article, peerReview: 'Journal policy',
    title: 'Multi-horizon forecast errors after structural breaks in GDP',
    abstract: 'A regression on non-stationary GDP datasets compared structural breaks. Results report RMSE for multiple forecast horizons.'
  };
  assert.equal(screen(study, locked).status, 'retained');
  const health = { ...study, title: 'Density forecasting of conjunctivitis burden' };
  assert.match(screen(health, locked).reason, /health outcome/);
  assert.equal(screen(health, locked).status, 'excluded');
  const unclear = {
    ...study, title: 'Causal Machine Learning for Macroeconomic Forecasting Under Structural Breaks',
    abstract: 'We forecast GDP under structural breaks.'
  };
  assert.equal(screen(unclear, locked).status, 'review');
  assert.match(screen(unclear, locked).reason, /forecast accuracy/);
  const single = { ...study, title: 'GDP forecast errors after structural breaks',
    abstract: 'A regression on non-stationary GDP datasets evaluates only one-step forecasts after structural breaks. Results report RMSE.' };
  assert.equal(screen(single, locked).status, 'excluded');
  assert.match(screen({ ...single, abstract: single.abstract.replace('only one-step', 'short-term') }, locked).reason, /multiple forecast horizons/);
  assert.match(screen({ ...study, abstract: study.abstract.replace('non-stationary ', '') }, locked).reason, /non-stationarity/);
  assert.match(plan(locked)[1].url.searchParams.get('search'), /forecast accuracy.*GDP/);
});

test('recovers missing abstracts automatically from OpenAlex and Crossref by DOI', async () => {
  const second = { ...crossrefRecord, DOI: '10.1000/tutoring2', title: ['Tutoring and mathematics achievement in a replication'], abstract: '' };
  const inverted = {};
  for (const [position, word] of abstract.split(' ').entries()) (inverted[word] ??= []).push(position);
  const openAlexRecord = {
    doi: 'https://doi.org/' + crossrefRecord.DOI, title: article.title, publication_year: 2024, type: 'article',
    primary_location: { source: { display_name: article.journal, type: 'journal', is_in_doaj: true } }
  };
  const result = await retrieve(scope, async url => {
    if (url.hostname === 'api.crossref.org' && url.pathname === '/works') {
      return Response.json({ message: { items: [{ ...crossrefRecord, abstract: '' }, second] } });
    }
    if (url.hostname === 'api.crossref.org') return Response.json({ message: { ...second, abstract } });
    assert.equal(url.hostname, 'api.openalex.org');
    assert.equal(url.searchParams.get('api_key'), 'fixture-key');
    return Response.json({ results: [url.searchParams.get('search') ? openAlexRecord :
      { ...openAlexRecord, abstract_inverted_index: inverted }] });
  }, 'fixture-key');
  assert.equal(result.outcomes.length, 2);
  assert.equal(result.outcomes[0].status, 'retained');
  assert.equal(result.outcomes[0].index, 'Crossref, OpenAlex');
  assert.equal(result.outcomes[0].abstractLocator, 'OpenAlex indexed abstract');
  assert.equal(result.outcomes[1].abstractLocator, 'Crossref indexed abstract');
  assert.equal(result.outcomes[1].abstract, abstract);
  assert.ok(result.queries.every(query => !query.url.includes('fixture-key')));
});

test('a partial outage preserves results and a full outage identifies both indexes', async () => {
  const partial = await retrieve(scope, async url => {
    if (url.hostname !== 'api.crossref.org') throw new Error();
    return Response.json({ message: { items: [{
      ...crossrefRecord, relation: { 'has-review': [{ 'id-type': 'doi', id: '10.1000/review' }] }
    }] } });
  });
  assert.equal(partial.indexes[1].status, 'unavailable');
  assert.equal(partial.outcomes[0].status, 'retained');
  const total = await retrieve(scope, async () => { throw new Error(); });
  assert.ok(total.indexes.every(index => index.status === 'unavailable'));
  assert.equal(total.outcomes.length, 0);
});

test('Studio serves the page and enforces session, CSRF and scope integrity', { timeout: 15000 }, async t => {
  const data = await mkdtemp(join(tmpdir(), 'evidence-search-'));
  const requests = [];
  let titleScore = 99 / 100;
  const verifier = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const records = JSON.parse(Buffer.concat(chunks));
    requests.push(records);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'success', data: records.map(({ doi }) => ({
      doi, verification_source: 'Crossref', verification_level: 'fully_metadata_verified',
      title_match_score: titleScore, doi_exists_verified: true, author_verified: true,
      title_verified: true, journal_verified: true, year_verified: true, step_b_eligible: true
    })) }));
  });
  verifier.listen(0, '127.0.0.1');
  await once(verifier, 'listening');
  t.after(() => verifier.close());
  const preload = `
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, options) => {
      const url = new URL(input);
      if (url.hostname === '127.0.0.1') return realFetch(input, options);
      if (url.hostname === 'writer.test') {
        const { instructions, input } = JSON.parse(options.body);
        const data = JSON.parse(input);
        let result;
        if (instructions.includes('group empirical findings')) {
          result = { groups: [{ theme: 'Tutoring', agreement: 'Both studies test tutoring.',
            difference: 'The studies leave duration unresolved.',
            findings: data.sources.map(source => ({ source: source.id, quote: source.abstract, finding: 'The study tests tutoring.' })) }],
            gaps: [{ group: 1, description: 'The studies leave tutoring duration unresolved.' }] };
        } else if (instructions.includes('Define the selected gap')) {
          result = { statement: 'The studies leave duration unresolved [S1] [S2]. Comparing durations would address this gap.' };
        } else if (instructions.includes('Independently check')) {
          result = { checks: data.draft.objectives.map((_, i) => ({ objective: i + 1, testsProblem: true,
            alignsFramework: true, matchesObjective: true, reason: 'The question measures the specified outcome.' })) };
        } else {
          result = { framework: { name: 'Time on task', rationale: 'Practice time influences achievement.' },
            aim: 'Compare achievement across tutoring durations.', objectives: [
              { objective: 'Measure test scores after short tutoring.', question: 'What scores follow short tutoring?' },
              { objective: 'Compare test scores after longer tutoring.', question: 'How do scores differ after longer tutoring?' }
            ] };
        }
        return Response.json({ output: [{ content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
      }
      if (url.hostname === 'api.crossref.org') {
        const first = ${JSON.stringify({
          ...crossrefRecord, relation: { 'has-review': [{ 'id-type': 'doi', id: '10.1000/review' }] }
        })};
        return Response.json({ message: { items: [first, { ...first, title: ['Tutoring and mathematics achievement in a replication'], DOI: '10.1000/tutoring2' }] } });
      }
      if (url.hostname === 'api.openalex.org') return Response.json({ results: [] });
      return Response.json({ results: [] });
    };
  `;
  const app = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), 'server.mjs'], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, NODE_ENV: 'test', ALLOW_DEV_LOGIN: '1', HOST: '127.0.0.1', PORT: '0', DATA_DIR: data,
      VERIFIER_URL: 'http://127.0.0.1:' + verifier.address().port,
      LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'fixture', OPENAI_RESPONSES_URL: 'https://writer.test/responses' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(async () => {
    if (app.exitCode === null && app.signalCode === null) {
      const exited = once(app, 'exit');
      app.kill();
      await exited;
    }
    await rm(data, { recursive: true, force: true });
  });
  const [line] = await once(app.stdout, 'data');
  const base = String(line).trim().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(base, String(line));
  const page = await fetch(base + '/evidence-search');
  assert.equal(page.status, 200);
  assert.equal((await fetch(base + '/evidence')).status, 200);
  assert.match(await page.text(), /Field Scoping.*|Source Retrieval/);
  assert.match((await fetch(base + '/evidence.js')).headers.get('content-type'), /javascript/);
  assert.match(await (await fetch(base + '/')).text(), /href="\/evidence-search"/);
  const login = () => fetch(base + '/api/dev-login', { method: 'POST' });
  const cookie = (await login()).headers.get('set-cookie').split(';')[0];
  const { csrf } = await (await fetch(base + '/api/me', { headers: { Cookie: cookie } })).json();
  const post = (route, value, token = csrf, session = cookie) => fetch(base + route, {
    method: 'POST', headers: { Cookie: session, 'X-CSRF-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify(value)
  });
  assert.equal((await post('/api/evidence/scope', input, '', '')).status, 401);
  assert.equal((await post('/api/evidence/scope', input, 'wrong')).status, 403);
  assert.equal((await post('/api/evidence/scope', { ...input, problem: '' })).status, 400);
  const locked = await post('/api/evidence/scope', input);
  assert.equal(locked.status, 200);
  const { lock } = await locked.json();
  assert.equal((await post('/api/evidence/search', { lock: lock + 'a' })).status, 400);
  const secondCookie = (await login()).headers.get('set-cookie').split(';')[0];
  const second = await (await fetch(base + '/api/me', { headers: { Cookie: secondCookie } })).json();
  assert.equal((await post('/api/evidence/search', { lock }, second.csrf, secondCookie)).status, 400);
  const found = await post('/api/evidence/search', { lock, from: 1900 });
  assert.equal(found.status, 200);
  const result = await found.json();
  assert.match(result.queries[0].url, /2021-01-01/);
  assert.equal(requests[0][0].author, 'Smith');
  assert.equal(result.outcomes[0].status, 'retained');
  assert.equal(result.outcomes[0].metadataVerification, 'fully_metadata_verified');
  const run = result.workflow;
  assert.equal(run.count, 2);
  const workflow = '/api/evidence/workflow';
  assert.equal((await post(workflow, { id: run.id, action: 'identify' }, second.csrf, secondCookie)).status, 409);
  for (const [action, stage] of [['identify','gaps'], ['select','selected'], ['draft','statement'], ['approve','approved'], ['blueprint','complete']]) {
    const response = await post(workflow, { id: run.id, action, gapId: 1 });
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    assert.equal(data.stage, stage);
  }
  titleScore = 0.92;
  const partial = await (await post('/api/evidence/search', { lock })).json();
  assert.equal(partial.outcomes[0].status, 'review');
  assert.equal(partial.outcomes[0].metadataVerification, 'metadata_partially_verified');
  assert.equal(partial.workflow.count, 0);
  // A later search in the same browser session must not discard this tab's workflow.
  const refreshed = await (await post('/api/evidence/search', { lock })).json();
  assert.notEqual(refreshed.workflow.id, partial.workflow.id);
  const upload = '/api/evidence/upload?candidate=1&action=inspect&authorised=yes&id=' + partial.workflow.id;
  assert.equal((await post(upload, {}, second.csrf, secondCookie)).status, 409);
  assert.equal((await post(upload, {})).status, 422);
  const confirm = upload.replace('action=inspect', 'action=confirm');
  assert.equal((await post(confirm, { revision: 'made-up' })).status, 409);
});
