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

const endpoint = '/api/references/validate';
const verifiedReference = 'Rivera, A., & Reed, C. (2024). Methods for survey calibration: An applied study. Journal of Applied Inquiry, 18(3), 20–34. https://doi.org/10.4444/reference-verified';
const conflictingReference = verifiedReference
  .replace('Journal of Applied Inquiry', 'Journal of Unrelated Topics')
  .replace('reference-verified', 'reference-conflict');
const unavailableReference = verifiedReference.replace('reference-verified', 'reference-outage');
const missingDoiReference = 'Chen, J. (2023). Response patterns in household surveys. Journal of Sampling Methods, 4(2), 17–29.';
const ambiguousReference = verifiedReference
  .replace('Methods for survey calibration: An applied study', 'Methods for survey calibration. An applied study')
  .replace('reference-verified', 'reference-ambiguous');

function installRegistryFixtures() {
  globalThis.fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : input);
    const pathname = decodeURIComponent(url.pathname);
    if (url.hostname === 'doi.org' && pathname.includes('reference-')) {
      if (pathname.endsWith('reference-outage')) return new Response(null, { status: 503 });
      return new Response(null, { status: 302, headers: { location: 'https://example.test/published' } });
    }
    if (url.hostname === 'api.crossref.org' && pathname.startsWith('/works/10.4444/reference-')) {
      if (pathname.endsWith('reference-outage')) return new Response(null, { status: 503 });
      return Response.json({
        message: {
          DOI: pathname.slice('/works/'.length),
          title: ['Methods for survey calibration: An applied study'],
          author: [{ given: 'Ana', family: 'Rivera' }, { given: 'Chris', family: 'Reed' }],
          published: { 'date-parts': [[2024]] },
          'container-title': ['Journal of Applied Inquiry'],
          volume: '18',
          issue: '3',
          page: '20-34',
        },
      });
    }
    if (url.hostname === 'api.datacite.org' || url.hostname === 'api.openalex.org') {
      return new Response(null, { status: 503 });
    }
    throw new Error('Unexpected outbound destination during reference checker test.');
  };
}

async function startStudio(t) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'evidential-reference-test-'));
  const socket = net.createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  const root = fileURLToPath(new URL('../', import.meta.url));
  const preload = 'data:text/javascript,' + encodeURIComponent('(' + installRegistryFixtures.toString() + ')()');
  const app = spawn(process.execPath, ['--import', preload, 'server.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: String(port),
      BASE_URL: base,
      DATA_DIR: temporary,
      ALLOW_DEV_LOGIN: '1',
      VERIFIER_URL: '',
      GOOGLE_CLIENT_ID: 'reference-checker-test',
      GOOGLE_CLIENT_SECRET: 'fixture-secret',
      GOOGLE_AUTH_URL: 'https://accounts.example.test/authorize',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let diagnostic = '';
  app.stderr.setEncoding('utf8').on('data', chunk => {
    diagnostic = (diagnostic + chunk).slice(-4_000);
  });
  t.after(async () => {
    if (app.exitCode === null && app.signalCode === null) {
      const exited = once(app, 'exit');
      app.kill();
      await exited;
    }
    assert.equal(path.resolve(path.dirname(temporary)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(temporary).startsWith('evidential-reference-test-'));
    await rm(temporary, { recursive: true, force: true });
  });
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(base + '/health');
      if (response.ok) return base;
    } catch {}
    if (app.exitCode !== null || app.signalCode !== null) break;
    await delay(50);
  }
  assert.fail('Studio did not start. ' + diagnostic);
}

test('Studio checks single references and batches with the TypeScript verifier', async t => {
  const base = await startStudio(t);
  const home = await fetch(base + '/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /href=["']\/references["']/);
  const page = await fetch(base + '/references');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(await page.text(), /check references/i);

  const validate = (text, headers = {}) => fetch(base + endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ text }),
  });
  const unauthenticated = await validate(verifiedReference);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json()).error.code, 'SIGN_IN_REQUIRED');

  const login = await fetch(base + '/api/dev-login', { method: 'POST' });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const missingCsrf = await validate(verifiedReference, { cookie });
  assert.equal(missingCsrf.status, 403);
  assert.equal((await missingCsrf.json()).error.code, 'CSRF');
  const me = await fetch(base + '/api/me', { headers: { cookie } }).then(response => response.json());
  const session = { cookie, 'x-csrf-token': me.csrf };
  assert.equal((await validate('', session)).status, 400);
  assert.equal((await validate(Array(21).fill(verifiedReference).join('\n\n'), session)).status, 413);

  const sessionsUrl = base + '/api/references/sessions';
  const save = text => fetch(sessionsUrl, { method: 'POST',
    headers: { ...session, 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
  assert.equal((await save(' ')).status, 422);
  const created = (await (await save(verifiedReference)).json()).session;
  assert.equal(created.state, 'incomplete');
  const readCheck = async id => (await (await fetch(sessionsUrl + '/' + id, { headers: session })).json()).session;
  const saveDraft = await fetch(sessionsUrl + '/' + created.id, { method: 'POST',
    headers: { ...session, 'content-type': 'application/json' }, body: JSON.stringify({ text: verifiedReference }) });
  assert.equal(saveDraft.status, 200);
  assert.deepEqual((await readCheck(created.id)).input, { text: verifiedReference });
  assert.equal((await readCheck(created.id)).result, null);

  const check = body => fetch(base + endpoint, { method: 'POST',
    headers: { ...session, 'content-type': 'application/json' }, body: JSON.stringify({ ...body, sessionId: created.id }) });
  const single = await check({ text: verifiedReference });
  assert.equal(single.status, 200);
  const result = await single.json();
  assert.equal(result.verifier, 'typescript');
  assert.equal(result.references.length, 1);
  const verified = result.references[0];
  assert.equal(verified.reference, verifiedReference);
  assert.equal(verified.doi, '10.4444/reference-verified');
  assert.equal(verified.status, 'verified');
  assert.equal(verified.source, 'Crossref');
  assert.equal(verified.fields.length, 5);
  assert.ok(verified.fields.every(field => field.status === 'match'));

  const fresh = (await (await save(missingDoiReference)).json()).session;
  assert.notEqual(fresh.id, created.id);
  assert.deepEqual(fresh.input, { text: missingDoiReference });
  const recorded = await readCheck(created.id);
  assert.equal(recorded.state, 'completed');
  assert.deepEqual(recorded.result.references, result.references);
  assert.deepEqual(await (await check({})).json(), result);
  const recent = await (await fetch(sessionsUrl, { headers: session })).json();
  assert.deepEqual(new Set(recent.sessions.map(item => item.id)), new Set([fresh.id, created.id]));
  assert.deepEqual((await (await fetch(base + '/api/jobs', { headers: session })).json()).jobs, []);

  const batch = await validate([conflictingReference, unavailableReference, missingDoiReference, ambiguousReference].join('\n\n'), session);
  assert.equal(batch.status, 200);
  const checked = await batch.json();
  assert.equal(checked.verifier, 'typescript');
  assert.deepEqual(checked.references.map(reference => reference.status), ['mismatch', 'unconfirmed', 'missing_doi', 'needs_review']);
  const [conflict, unavailable, missing, ambiguous] = checked.references;
  const venue = conflict.fields.find(field => field.label === 'Journal or venue');
  assert.equal(venue.status, 'mismatch');
  assert.equal(venue.submitted, 'Journal of Unrelated Topics');
  assert.equal(venue.registry, 'Journal of Applied Inquiry');
  assert.equal(conflict.fields.find(field => field.label === 'DOI').status, 'match');
  assert.ok(unavailable.fields.every(field => field.status === 'unconfirmed'));
  assert.equal(unavailable.source, null);
  assert.equal(missing.doi, '');
  assert.equal(missing.reference, missingDoiReference);
  assert.equal(ambiguous.fields.find(field => field.label === 'DOI').status, 'match');
  assert.equal(ambiguous.fields.find(field => field.label === 'Title').status, 'unconfirmed');
  assert.ok(ambiguous.fields.every(field => field.status !== 'mismatch'));
});

test('Google sign-in redirects back only to an allowed Studio page', async t => {
  const base = await startStudio(t);
  for (const [requested, redirect] of [
    ['/references', '/references?auth=google_cancelled'],
    ['https://outside.example.test/', '/?auth=google_cancelled'],
  ]) {
    const signIn = await fetch(base + '/auth/google?return_to=' + encodeURIComponent(requested), { redirect: 'manual' });
    assert.equal(signIn.status, 302);
    const state = new URL(signIn.headers.get('location')).searchParams.get('state');
    const cookie = signIn.headers.get('set-cookie').split(';')[0];
    const cancelled = await fetch(base + '/auth/google/callback?error=access_denied&state=' + encodeURIComponent(state), {
      redirect: 'manual',
      headers: { cookie },
    });
    assert.equal(cancelled.status, 302);
    assert.equal(cancelled.headers.get('location'), redirect);
  }
});
