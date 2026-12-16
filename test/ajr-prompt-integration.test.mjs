import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { makeAjrExport } from '../ajr-export.mjs';

const endpoint = '/api/v1/ajr/answer';
const doi = '10.4444/ajr-prompt-http';
const pdfText = 'The PDF describes structured classroom observations.';
const wordText = 'The Word article describes interviews with teachers.';
const pastedText = 'The pasted article describes a survey of school leaders.';
const abstract = 'The registered article abstract describes analysis of attendance records.';
const prompt = 'Compare how the studies collected evidence.';

async function installFixtures(values) {
  globalThis.fetch = async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const pathname = decodeURIComponent(url.pathname);
    if (url.hostname === 'doi.org' && pathname === '/' + values.doi) {
      return new Response(null, { status: 302, headers: { location: 'https://publisher.example.test/article' } });
    }
    if (url.hostname === 'api.crossref.org' && pathname === '/works/' + values.doi) {
      return Response.json({ message: {
        DOI: values.doi, title: ['Controlled journal article'], author: [{ family: 'Rivera', given: 'Alex' }],
        'container-title': ['Journal of Exemplar Studies'], published: { 'date-parts': [[2024]] },
        abstract: values.abstract
      } });
    }
    if (url.hostname === 'api.crossref.org' && pathname === '/works' && url.searchParams.get('filter') === 'updates:' + values.doi) {
      return Response.json({ message: { items: [], 'total-results': 0 } });
    }
    if (url.hostname === 'writing.example.test' && pathname === '/v1beta/models/fixture-model:generateContent') {
      const request = JSON.parse(options.body);
      const raw = request.contents[0].parts[0].text;
      const modelInput = JSON.parse(raw);
      if (modelInput.prompt !== values.prompt || request.generationConfig.maxOutputTokens > 3_000) {
        throw new Error('The provider request did not respect the prompt contract.');
      }
      const claims = values.expected.map(quote => {
        const passage = modelInput.evidence.find(item => item.text.includes(quote));
        if (!passage) throw new Error('An expected source did not reach the fixture provider.');
        return { text: quote, type: 'reported', evidence: [{ id: passage.id, quote }] };
      });
      return Response.json({
        candidates: [{ finishReason: 'STOP', content: { parts: [
          { text: JSON.stringify({ status: 'answered', sections: [{ heading: 'Methods', claims }], limitations: [] }) }
        ] } }]
      });
    }
    throw new Error('The Journal Review test received an unexpected outbound request.');
  };
}

function pdf() {
  const stream = 'BT /F1 12 Tf 30 150 Td (' + pdfText + ') Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 200] /Contents 5 0 R /Resources << /Font << /F1 4 0 R >> >> >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
  ];
  let contents = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = contents.length;
    contents += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return offset;
  });
  const xref = contents.length;
  contents += 'xref\n0 6\n0000000000 65535 f \n';
  for (const offset of offsets) contents += String(offset).padStart(10, '0') + ' 00000 n \n';
  return Buffer.from(contents + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');
}

function word() {
  return makeAjrExport({
    brief: { title: 'A controlled article' },
    sources: [],
    draft: { validation: { passed: true }, rendered: {
      body: wordText, citedIds: [], referenceHeading: 'References', referenceEntries: []
    } }
  }, 'docx');
}

async function startStudio(t, expected) {
  const temporary = await mkdtemp(join(tmpdir(), 'evidential-ajr-http-test-'));
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  const values = { doi, abstract, prompt, expected };
  const preload = 'data:text/javascript,' + encodeURIComponent('await (' + installFixtures.toString() + ')(' + JSON.stringify(values) + ');');
  const app = spawn(process.execPath, ['--import', preload, 'server.mjs'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: {
      ...process.env, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: String(port), BASE_URL: base,
      DATA_DIR: temporary, ALLOW_DEV_LOGIN: '1', AJR_ENABLED: '1', VERIFIER_URL: '',
      LLM_PROVIDER: 'gemini', GEMINI_API_KEY: 'fixture-key', GEMINI_MODEL: 'fixture-model',
      GEMINI_API_URL: 'https://writing.example.test/v1beta', AJR_REQUIRE_MALWARE_SCAN: '0'
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let diagnostic = '';
  app.stderr.setEncoding('utf8').on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-4_000); });
  t.after(async () => {
    if (app.exitCode === null && app.signalCode === null) {
      const exited = once(app, 'exit');
      app.kill();
      await exited;
    }
    assert.equal(resolve(dirname(temporary)), resolve(tmpdir()));
    assert.ok(basename(temporary).startsWith('evidential-ajr-http-test-'));
    await rm(temporary, { recursive: true, force: true });
  });
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      const response = await fetch(base + '/health');
      if (response.ok) return path => base + path;
    } catch {}
    if (app.exitCode !== null || app.signalCode !== null) break;
    await delay(50);
  }
  assert.fail('Studio did not start. ' + diagnostic);
}

test('Journal Review returns evidence-located answers through the signed-in HTTP workflow', async t => {
  const qpdf = spawnSync('qpdf', ['--version'], { windowsHide: true }).status === 0;
  const poppler = spawnSync('pdftotext', ['-v'], { windowsHide: true }).status === 0;
  const includePdf = qpdf && poppler;
  if (!includePdf) t.diagnostic('PDF tools are unavailable on this host. Run this fixture in the Studio container to include PDF.');
  const expected = [abstract, wordText, pastedText, ...(includePdf ? [pdfText] : [])];
  const studio = await startStudio(t, expected);
  assert.equal((await fetch(studio('/ajr'))).status, 200);

  const sources = [
    { kind: 'link', value: 'https://doi.org/' + doi },
    { kind: 'file', name: 'study.docx', content: word().toString('base64') },
    { kind: 'text', name: 'Pasted article', text: pastedText },
    ...(includePdf ? [{ kind: 'file', name: 'study.pdf', content: pdf().toString('base64') }] : []),
  ];
  const submit = (data, headers = {}) => fetch(studio(endpoint), {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data)
  });
  const payload = { prompt, provider: 'Gemini', sources };
  assert.equal((await submit(payload)).status, 401);
  const login = await fetch(studio('/api/dev-login'), { method: 'POST' });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];
  assert.equal((await submit(payload, { cookie })).status, 403);
  const { csrf } = await (await fetch(studio('/api/me'), { headers: { cookie } })).json();
  const headers = { cookie, 'x-csrf-token': csrf };
  const settings = await (await fetch(studio(endpoint), { headers })).json();
  assert.equal(settings.provider, 'Gemini');
  assert.equal(settings.limits.sources, 5);

  const rejected = await submit({ ...payload, provider: 'Other provider' }, headers);
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).error.code, 'AJR_ASSISTANCE_PROVIDER_CHANGED');
  const unsafe = await submit({ ...payload, sources: [{ kind: 'link', value: 'https://127.0.0.1/article' }] }, headers);
  assert.equal(unsafe.status, 422);
  assert.equal((await unsafe.json()).error.code, 'AJR_URL');

  const created = await fetch(studio(endpoint + '/sessions'), { method: 'POST', headers });
  assert.equal(created.status, 422);
  const session = { id: 'a'.repeat(32) };
  const response = await submit({ ...payload, provider: settings.provider, sessionId: session.id }, headers);
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const answer = await response.json();
  assert.equal(answer.status, 'limited');
  assert.equal(answer.sources.length, expected.length);
  assert.equal(answer.sources[0].doi, doi);
  assert.equal(answer.sources[0].verification, 'verified');
  assert.equal(answer.sources[0].coverage, 'abstract_only');
  assert.ok(answer.sources.slice(1).every(source => source.verification === 'unconfirmed' && !source.blocks));
  const claims = answer.sections.flatMap(section => section.claims);
  assert.deepEqual(claims.map(claim => claim.text), expected);
  assert.deepEqual(claims.map(claim => claim.evidence[0].excerpt), expected);
  assert.deepEqual(claims.map(claim => claim.evidence[0].locator), [
    'Crossref abstract', 'DOCX section 1, paragraph 2', 'Pasted passage 1', ...(includePdf ? ['PDF page 1'] : []),
  ]);
  const history = await (await fetch(studio('/api/v1/ajr/reviews'), { headers })).json();
  assert.equal(history.reviews.length, 1);
  assert.equal(history.reviews[0].mode, 'answer');
  assert.equal(history.reviews[0].articleCount, expected.length);
  assert.equal(history.reviews[0].state, 'completed');
  const detail = await fetch(studio(endpoint + '/sessions/' + session.id), { headers });
  const { session: reopened } = await detail.json();
  assert.equal(reopened.input.prompt, prompt);
  assert.deepEqual(reopened.result.sections, answer.sections);
  assert.ok(!JSON.stringify(reopened).includes(sources[1].content));
  const replay = await submit({ sessionId: session.id }, headers);
  assert.deepEqual(await replay.json(), answer);
});
