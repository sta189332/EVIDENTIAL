import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function until(read, accepted) {
  for (let turn = 0; turn < 120; turn += 1) {
    try {
      const result = await read();
      if (accepted(result)) return result;
    } catch {}
    await delay(50);
  }
  throw new Error('Studio did not reach the expected state.');
}

function installFixtures() {
  const records = ['one', 'two', 'conflict'].map((name, i) => ({
    DOI: '10.4444/embedded-' + name,
    title: ['Methods for interpreting model evidence in longitudinal work ' + name],
    author: [{ family: 'Author' + name, given: 'Taylor' }],
    published: { 'date-parts': [[2024 + i]] },
    'container-title': ['Journal of Controlled Verification'],
    abstract: 'This abstract describes a controlled study of review methods and reports observations about longitudinal research across several settings.',
    type: 'journal-article',
    volume: '3',
    page: '1-8',
  }));
  const studies = new Map(records.map(record => [record.DOI, record]));
  globalThis.fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === 'doi.org') return new Response(null, { status: 302 });
    if (url.hostname === 'api.crossref.org') {
      if (url.pathname === '/works') return Response.json({ message: { items: records } });
      const doi = decodeURIComponent(url.pathname.slice('/works/'.length));
      const record = studies.get(doi);
      if (!record) return new Response(null, { status: 404 });
      const metadata = doi.endsWith('conflict') ? { ...record, title: ['A separate and unrelated scholarly object'] } : record;
      return Response.json({ message: metadata });
    }
    if (url.hostname === 'api.openai.com') {
      const text = 'The available abstracts describe longitudinal methods in several settings [S1] [S2]. The observations remain limited to the approved studies [S1] [S2].';
      return Response.json({ output: [{ content: [{ type: 'output_text', text }] }] });
    }
    throw new Error('Unexpected outbound destination in the Studio test.');
  };
}

test('Studio uses the embedded TypeScript verifier and waits for both approval stages', async () => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'evidential-ts-test-'));
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const preload = 'data:text/javascript,' + encodeURIComponent('(' + installFixtures.toString() + ')()');
  const app = spawn(process.execPath, ['--import', preload, 'server.mjs'], {
    cwd: root,
    env: {
      ...process.env, NODE_ENV: 'test', VERIFIER_URL: '', DATA_DIR: temporary, BASE_URL: base,
      PORT: String(port), HOST: '127.0.0.1', ALLOW_DEV_LOGIN: '1', STUDIO_TEST_BILLING_BYPASS: '1',
      LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'test', OPENAI_RESPONSES_URL: 'https://api.openai.com/v1/responses',
      CROSSREF_WORKS_URL: 'https://api.crossref.org/works',
    },
    stdio: 'ignore',
  });
  try {
    await until(() => fetch(base + '/health'), response => response.ok);
    const login = await fetch(base + '/api/dev-login', { method: 'POST' });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const me = await fetch(base + '/api/me', { headers: { cookie } }).then(response => response.json());
    const call = (route, body) => fetch(base + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { cookie, 'x-csrf-token': me.csrf, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const response = await call('/api/jobs', {
      topic: 'Longitudinal evidence', discipline: 'Research methods', from_year: 2018, to_year: 2026,
      output_format: 'docx', n_requested: 4,
    });
    assert.equal(response.status, 202);
    const job = '/api/jobs/' + (await response.json()).job_id;
    const detail = () => call(job).then(reply => reply.json());
    const sources = await until(detail, state => state.job.state === 'step_a_ready');
    assert.equal(sources.sources.length, 2);
    assert.ok(sources.sources.every(source => source.verification_level === 'fully_metadata_verified'));
    assert.equal(sources.review, null);
    const audit = await call(job + '/audit').then(reply => reply.json());
    assert.ok(audit.sources.some(item => item.verification?.verification_level === 'rejected_or_unverified'));
    assert.equal((await call(job + '/approve-review', { revision: 1 })).status, 409);
    const approveSources = await call(job + '/approve-sources', {
      revision: sources.job.source_revision,
      source_ids: sources.sources.map(source => source.id),
    });
    assert.equal(approveSources.status, 202);
    const draft = await until(detail, state => state.job.state === 'review_ready');
    assert.ok(draft.review.body);
    assert.equal(draft.review.references, null);
    const approved = await call(job + '/approve-review', { revision: draft.job.review_revision });
    assert.equal(approved.status, 200);
    const completed = await detail();
    assert.equal(completed.job.state, 'completed');
    assert.ok(completed.review.references.includes('10.4444/embedded-one'));
    assert.ok(completed.review.references.includes('10.4444/embedded-two'));
    assert.ok(!completed.review.references.includes('10.4444/embedded-conflict'));
  } finally {
    if (app.exitCode === null && app.signalCode === null) {
      const exited = once(app, 'exit');
      app.kill();
      await exited;
    }
    await rm(temporary, { recursive: true, force: true });
  }
});
