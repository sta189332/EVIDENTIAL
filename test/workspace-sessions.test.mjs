import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Server } from 'node:http';
import { Readable, Writable } from 'node:stream';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createWorkspaceSessions } from '../workspace-sessions.mjs';

const newId = () => randomUUID().replaceAll('-', '');

test('saved workspace records survive a database reopen and are scoped by owner and feature', t => {
  const directory = mkdtempSync(join(tmpdir(), 'evidential-workspace-test-'));
  const path = join(directory, 'app.sqlite');
  const first = new DatabaseSync(path);
  first.exec("CREATE TABLE users (id TEXT PRIMARY KEY); INSERT INTO users VALUES ('alice'), ('bob');");
  let store = createWorkspaceSessions(first);

  const completed = { id: newId() };
  const draft = { id: newId() };
  const legacyId = newId();
  first.prepare(`INSERT INTO workspace_sessions VALUES (?,'alice','references','incomplete','New reference check',0,NULL,NULL,?,?)`)
    .run(legacyId, new Date().toISOString(), new Date().toISOString());
  first.prepare(`INSERT INTO workspace_sessions VALUES (?,'alice','ajr_answer','incomplete','Article question',0,NULL,NULL,?,?)`)
    .run(newId(), new Date().toISOString(), new Date().toISOString());
  assert.deepEqual(store.list('alice', 'ajr_answer'), []);
  assert.deepEqual(store.list('alice', 'references'), []);
  assert.ok(store.get('alice', 'references', legacyId));
  assert.ok(!store.start('alice', 'references', newId(), { title: 'Empty', count: 0, input: { text: '  ' } }));
  const check = { input: { text: 'Submitted references' }, title: 'Submitted references', count: 1 };
  assert.ok(store.start('alice', 'references', completed.id, check));
  completed.createdAt = store.get('alice', 'references', completed.id).createdAt;
  assert.ok(!store.start('alice', 'references', completed.id, check));
  store.finish('alice', 'references', completed.id, { references: [{ status: 'verified' }] });
  assert.ok(store.start('alice', 'references', draft.id, { ...check, count: 0 }, 'incomplete'));
  assert.ok(!store.start('alice', 'references', completed.id, check, 'incomplete'));

  const answer = { id: newId() };
  const question = { input: { prompt: 'How was the data collected?' }, title: 'Methods', count: 1 };
  assert.ok(store.start('alice', 'ajr_answer', answer.id, question));
  assert.equal(store.get('alice', 'ajr_answer', answer.id).state, 'processing');
  first.close();

  const second = new DatabaseSync(path);
  t.after(() => {
    second.close();
    rmSync(directory, { recursive: true, force: true });
  });
  store = createWorkspaceSessions(second);
  const reopened = store.get('alice', 'references', completed.id);
  assert.deepEqual(reopened.result, { references: [{ status: 'verified' }] });
  assert.equal(reopened.state, 'completed');
  assert.equal(reopened.createdAt, completed.createdAt);
  assert.equal(store.get('alice', 'references', draft.id).input.text, check.input.text);
  assert.equal(store.get('alice', 'references', draft.id).state, 'incomplete');
  assert.equal(store.get('alice', 'ajr_answer', answer.id).state, 'failed');
  assert.deepEqual(store.get('alice', 'ajr_answer', answer.id).input, question.input);
  assert.ok(store.start('alice', 'ajr_answer', answer.id, question));
  assert.equal(store.get('bob', 'references', completed.id), undefined);
  assert.equal(store.get('alice', 'ajr_answer', completed.id), undefined);
  assert.ok(!store.start('bob', 'references', draft.id, check));
  assert.deepEqual(store.list('bob', 'references'), []);
  assert.deepEqual(new Set(store.list('alice', 'references').map(item => item.id)), new Set([draft.id, completed.id]));
  assert.deepEqual(store.list('alice', 'ajr_answer').map(item => item.id), [answer.id]);
});

test('all three pages use the responsive workspace sidebar and wrapping navigation', () => {
  const publicFile = name => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
  for (const [page, newLabel, historyLabel] of [
    ['index.html', 'New review', 'Recent reviews'],
    ['references.html', 'New reference check', 'Recent reference checks'],
    ['ajr.html', 'New journal review', 'Recent journal reviews']
  ]) {
    const markup = publicFile(page);
    assert.match(markup, /<meta name="viewport"/);
    assert.match(markup, /class="layout"/);
    const navigation = markup.match(/<nav class="workspace-nav"[^>]*>([\s\S]*?)<\/nav>/)?.[1];
    assert.ok(navigation, page);
    assert.ok(navigation.includes('>' + newLabel + '</button>'), page);
    assert.ok(navigation.includes('>' + historyLabel + '</button>'), page);
    assert.match(navigation, /class="nav active"/);
  }
  const ajr = publicFile('ajr.html');
  assert.match(ajr, /id="ajrAsk"[^>]*>Ask about articles<\/button>/);
  assert.match(ajr, /id="ajrNewReview"[^>]*>Structured review<\/button>/);
  assert.match(ajr, /id="ajrPromptFiles" type="file"/);
  assert.match(ajr, /id="ajrPromptTexts"/);
  assert.doesNotMatch(ajr, /id="ajrPromptLinks"|id="ajrSearchAccessible"/);
  const css = publicFile('style.css');
  assert.match(css, /@media\s*\(max-width:\s*800px\)\s*\{(?:[^{}]+\{[^}]*\})*\s*\.layout\s*\{\s*grid-template-columns:\s*1fr/);
  assert.match(css, /\.workspace-nav\s*\{[^}]*flex-wrap:\s*wrap/);
});

test('authenticated route handlers reopen saved checks and AJR intake after server startup', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'evidential-route-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = { DATA_DIR: directory, NODE_ENV: 'test', ALLOW_DEV_LOGIN: '1', AJR_ENABLED: '1',
    BASE_URL: 'http://localhost:3000', LLM_PROVIDER: 'gemini', GEMINI_API_KEY: 'fixture-key',
    GEMINI_API_URL: 'https://writer.example.test/v1beta', GEMINI_MODEL: 'fixture-model' };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  let writerCalls = 0;
  const passage = 'The study used classroom interviews to collect observations.';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    assert.match(String(input), /^https:\/\/writer\.example\.test\//);
    writerCalls++;
    const providerInput = JSON.parse(JSON.parse(options.body).contents[0].parts[0].text);
    const [evidence] = providerInput.evidence;
    assert.ok(evidence.text.includes(passage));
    const result = { status: 'answered', sections: [{ heading: 'Method', claims: [
      { text: passage, type: 'reported', evidence: [{ id: evidence.id, quote: passage }] }
    ] }], limitations: [] };
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(result) }] } }] });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  async function start(instance) {
    let handler;
    const listen = Server.prototype.listen;
    // Exercise the real request handler without opening a socket or contacting providers.
    Server.prototype.listen = function () {
      handler = this.listeners('request')[0];
      return this;
    };
    try {
      await import('../server.mjs?workspace-test=' + instance);
    } finally {
      Server.prototype.listen = listen;
    }
    assert.equal(typeof handler, 'function');
    return async (url, { method = 'GET', body, headers = {} } = {}) => {
      const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]),
        { url, method, headers });
      const chunks = [];
      const res = new Writable({ write(chunk, _encoding, next) { chunks.push(chunk); next(); } });
      let status;
      let responseHeaders;
      res.writeHead = (code, fields) => {
        status = code;
        responseHeaders = fields;
        res.headersSent = true;
      };
      const finished = once(res, 'finish');
      await handler(req, res);
      await finished;
      const text = Buffer.concat(chunks).toString();
      return { status, headers: responseHeaders,
        data: responseHeaders?.['Content-Type']?.startsWith('application/json') ? JSON.parse(text) : text };
    };
  }

  let request = await start('initial');
  for (const [route, title] of [['/', 'New review'], ['/references', 'New reference check'], ['/ajr', 'New journal review']]) {
    const page = await request(route);
    assert.equal(page.status, 200);
    assert.ok(page.data.includes(title));
  }
  async function signIn() {
    const response = await request('/api/dev-login', { method: 'POST' });
    assert.equal(response.status, 200);
    const cookie = response.headers['Set-Cookie'].split(';')[0];
    const me = await request('/api/me', { headers: { cookie } });
    return { cookie, 'x-csrf-token': me.data.csrf };
  }

  let headers = await signIn();
  const list = '/api/references/sessions';
  const checks = '/api/references/validate';
  const ajr = '/api/v1/ajr/reviews';
  const call = (url, method, body) => request(url, { method, body, headers });
  assert.equal((await call(list, 'POST')).status, 422);
  assert.equal((await call(list, 'POST', { text: '  ' })).status, 422);
  assert.equal((await call(checks, 'POST', { text: '  ' })).status, 400);
  assert.deepEqual((await call(list)).data.sessions, []);
  const first = { id: newId() };
  const text = 'Chen, J. (2023). Response patterns in household surveys. Journal of Sampling Methods, 4(2), 17–29.';
  const completed = await call(checks, 'POST', { sessionId: first.id, text });
  assert.equal(completed.status, 200);
  assert.equal(completed.data.references[0].status, 'missing_doi');
  const draft = { id: newId() };
  assert.equal((await call(list + '/' + draft.id, 'POST', { text })).status, 200);

  const answerPath = '/api/v1/ajr/answer/sessions';
  assert.equal((await call(answerPath, 'POST')).status, 422);
  assert.equal((await call('/api/v1/ajr/answer', 'POST', { provider: 'Gemini', prompt: ' ', sources: [] })).status, 422);
  assert.equal((await call(ajr, 'POST', {})).status, 422);
  assert.deepEqual((await call(ajr)).data.reviews, []);
  const answer = { id: newId() };
  const prompt = 'How did the study collect data?';
  const output = await call('/api/v1/ajr/answer', 'POST',
    { sessionId: answer.id, prompt, provider: 'Gemini', sources: [{ kind: 'text', text: passage }] });
  assert.equal(output.status, 200, JSON.stringify(output.data));
  assert.equal(writerCalls, 1);
  const created = await call(ajr, 'POST', { title: 'Methodology review', audience: 'Graduate readers', text: 'Compare the research methods.' });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.review.state, 'draft_intake');
  const reviewId = created.data.review.id;

  await call('/api/logout', 'POST');
  assert.equal((await call(list)).status, 401);
  request = await start('reopened');
  headers = await signIn();
  const references = (await call(list)).data.sessions;
  assert.deepEqual(new Set(references.map(item => item.id)), new Set([first.id, draft.id]));
  assert.deepEqual((await call(list + '/' + first.id)).data.session.result.references, completed.data.references);
  assert.deepEqual((await call(checks, 'POST', { sessionId: first.id })).data, completed.data);
  assert.equal((await call(list + '/' + draft.id)).data.session.input.text, text);
  const restoredAnswer = (await call(answerPath + '/' + answer.id)).data.session;
  assert.equal(restoredAnswer.input.prompt, prompt);
  assert.deepEqual(restoredAnswer.result.sections, output.data.sections);
  assert.deepEqual((await call('/api/v1/ajr/answer', 'POST', { sessionId: answer.id })).data, output.data);
  assert.equal(writerCalls, 1);
  assert.deepEqual((await call(ajr + '/' + reviewId)).data.review, created.data.review);
  assert.deepEqual(new Set((await call(ajr)).data.reviews.map(item => item.id)), new Set([answer.id, reviewId]));
  assert.deepEqual((await call('/api/jobs')).data.jobs, []);

  const db = new DatabaseSync(join(directory, 'app.sqlite'));
  const secondToken = 'second-account-fixture';
  db.prepare('INSERT INTO users(id, google_sub, created_at) VALUES (?,?,?)').run('second', 'second-google', new Date().toISOString());
  db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(
    createHash('sha256').update(secondToken).digest('hex'), 'second', 'csrf-fixture', Date.now() + 60000);
  db.close();
  headers = { cookie: 'sid=' + secondToken, 'x-csrf-token': 'csrf-fixture' };
  assert.deepEqual((await call(list)).data.sessions, []);
  assert.deepEqual((await call(ajr)).data.reviews, []);
  for (const path of [list + '/' + first.id, answerPath + '/' + answer.id, ajr + '/' + reviewId]) {
    assert.equal((await call(path)).status, 404);
  }
});
