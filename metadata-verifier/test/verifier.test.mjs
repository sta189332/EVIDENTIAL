import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { limits, route } from '../contracts.ts';
import { createMetadataVerifier, internalVerificationRequest } from '../service.ts';
import { handler } from '../lambda.mjs';

const fixtures = JSON.parse(await readFile(new URL('./fixtures.json', import.meta.url)));
const reference = JSON.parse(await readFile(new URL('./r-baseline.json', import.meta.url)));
const matching = fixtures.find(item => item.id === 'full-match');
const hosts = new Map([
  ['doi.org', ['doi', '/']],
  ['api.crossref.org', ['crossref', '/works/']],
  ['api.datacite.org', ['datacite', '/dois/']],
  ['api.openalex.org', ['openalex', '/works/doi:']],
]);

function mockFetcher(fixture, calls) {
  const counts = new Map();
  return async (url, options) => {
    const [provider, prefix] = hosts.get(url.hostname) ?? [];
    assert.ok(provider, 'Only the configured scholarly hosts may receive requests');
    assert.equal(url.protocol, 'https:');
    assert.equal(options.redirect, 'manual');
    assert.ok(url.pathname.startsWith(prefix));
    const doi = decodeURIComponent(url.pathname.slice(prefix.length)).toLowerCase();
    const method = options.method;
    calls.push({ provider, doi, method });
    const key = [provider, method, doi].join(':');
    const attempt = counts.get(key) ?? 0;
    const registered = fixture.responses[provider]?.[doi];
    const replies = provider === 'doi' ? registered?.[method] : registered;
    const reply = replies?.[Math.min(attempt, replies.length - 1)] ?? { status: 404 };
    counts.set(key, attempt + 1);
    if (reply.error) throw new DOMException('Synthetic transport error.', reply.error === 'timeout' ? 'TimeoutError' : 'NetworkError');
    const body = method === 'HEAD' || reply.status === 204 ? null
      : reply.bodyText ?? (reply.body === undefined ? null : JSON.stringify(reply.body));
    return new Response(body, { status: reply.status, headers: reply.headers });
  };
}

const differences = {
  'wrong-author': ['rejected_or_unverified'],
  'wrong-venue': ['rejected_or_unverified'],
  'wrong-year': ['rejected_or_unverified'],
  'malformed-json': 400,
  'multiple-mixed-records': ['fully_metadata_verified', 'rejected_or_unverified', 'rejected_or_unverified'],
  'unexpected-metadata-shape': ['doi_exists_only'],
  'openalex-fallback': ['metadata_partially_verified'],
  'title-prefix-review-conflict': ['rejected_or_unverified'],
  'title-high-similarity-conflict': ['rejected_or_unverified'],
  'returned-doi-disagrees': ['rejected_or_unverified'],
  'crossref-administration-fields': ['metadata_partially_verified'],
  'print-online-year-difference': ['fully_metadata_verified'],
  'openalex-only-full-fields': ['metadata_partially_verified'],
};

const decisionFields = [
  'doi', 'doi_resolves', 'doi_proxy_resolves', 'doi_registry_verified', 'doi_exists_verified',
  'metadata_found', 'verified', 'verification_source', 'title_verified', 'author_verified',
  'journal_verified', 'year_verified', 'verification_level', 'manual_confirmation_required', 'step_b_eligible',
];

test('controlled TypeScript and recorded original R HTTP cases agree except for explicitly listed changes', async t => {
  for (const fixture of fixtures) {
    await t.test(fixture.id, async () => {
      const entry = reference.cases[fixture.id];
      assert.ok(entry, 'A controlled R result is required');
      const calls = [];
      const verify = createMetadataVerifier({ fetcher: mockFetcher(fixture, calls), pace: false });
      const response = await verify(internalVerificationRequest(fixture.request));
      const result = await response.json();
      const expected = differences[fixture.id];
      assert.equal(response.status, typeof expected === 'number' ? expected : expected ? 200 : entry.status);
      if (response.status !== 200) return;
      assert.equal(result.status, 'success');
      assert.equal(result.total_processed, result.data.length);
      assert.equal(result.verified_count, result.data.filter(item => item.verified).length);
      assert.equal(result.step_b_eligible_count, result.data.filter(item => item.step_b_eligible).length);
      assert.deepEqual(result.data.map(item => item.verification_level), expected ?? entry.body.data.map(item => item.verification_level));
      for (const [index, item] of result.data.entries()) {
        const original = entry.body.data?.[index];
        if (original) for (const field of Object.keys(original)) assert.ok(Object.hasOwn(item, field), field);
        if (!expected && original) for (const field of decisionFields) assert.deepEqual(item[field], original[field], field);
        assert.equal(item.step_b_eligible, item.verification_level === 'fully_metadata_verified');
        assert.equal(item.manual_confirmation_required, !item.step_b_eligible);
        if (item.step_b_eligible) {
          for (const field of ['doi_exists_verified', 'title_verified', 'author_verified', 'journal_verified', 'year_verified']) {
            assert.equal(item[field], true, field);
          }
          assert.notEqual(item.verification_source, 'OpenAlex');
        }
      }
      if (fixture.id === 'sixty-record-batch') assert.equal(calls.length, 120);
      if (fixture.id === 'openalex-fallback') assert.equal(result.data[0].author_verified, true);
      if (fixture.id === 'title-prefix-review-conflict' || fixture.id === 'title-high-similarity-conflict') {
        assert.equal(result.data[0].verification_status, 'manual_review_only');
      }
    });
  }
});

test('deduplicates DOI lookups without reusing a candidate decision, then refreshes after cache expiry', async () => {
  const calls = [];
  let time = 0;
  const verify = createMetadataVerifier({ fetcher: mockFetcher(matching, calls), now: () => time, pace: false });
  const [row] = JSON.parse(matching.request);
  const other = { ...row, doi: 'https://doi.org/10.5555/FULL-MATCH', title: 'Another publication' };
  const run = records => verify(internalVerificationRequest(JSON.stringify(records))).then(response => response.json());
  const first = await run([row, other]);
  assert.deepEqual(first.data.map(item => item.step_b_eligible), [true, false]);
  assert.equal(calls.length, 2);
  await run([row]);
  assert.equal(calls.length, 2);
  time = limits.cacheTtlMs + 1;
  await run([row]);
  assert.equal(calls.length, 4);
});

test('rejects unsupported methods, missing service auth and oversized valid batches before contacting providers', async () => {
  const calls = [];
  const events = [];
  const token = 'test-only-secret-with-more-than-32-characters';
  const verify = createMetadataVerifier({ fetcher: mockFetcher(matching, calls), token, log: event => events.push(event) });
  const url = `http://localhost${route}`;
  assert.equal((await verify(new Request(url))).status, 405);
  assert.equal((await verify(internalVerificationRequest(matching.request))).status, 401);
  const headers = new Headers({ authorization: `Bearer ${token}` });
  assert.equal((await verify(new Request(url, { method: 'POST', headers, body: ' '.repeat(limits.bodyBytes + 1) }))).status, 413);
  const rows = JSON.parse(matching.request);
  const body = JSON.stringify(Array.from({ length: limits.batchSize + 1 }, () => rows[0]));
  assert.equal((await verify(new Request(url, { method: 'POST', headers, body }))).status, 413);
  assert.equal(calls.length, 0);
  assert.ok(!JSON.stringify(events).includes(token));
  assert.ok(!JSON.stringify(events).includes(rows[0].title));
});

test('bounds rate-limit retries and never follows a DOI redirect', async () => {
  const calls = [];
  const [row] = JSON.parse(matching.request);
  const fixture = {
    responses: {
      ...matching.responses,
      crossref: { [row.doi]: [{ status: 429, headers: { 'retry-after': '60' } }] },
    },
  };
  const verify = createMetadataVerifier({ fetcher: mockFetcher(fixture, calls) });
  const response = await verify(internalVerificationRequest(matching.request));
  const result = await response.json();
  assert.equal(result.data[0].verification_level, 'doi_exists_only');
  assert.equal(calls.filter(call => call.provider === 'crossref').length, 1);
  assert.equal(calls.filter(call => call.provider === 'doi').length, 1);
});

test('deadline returns an explicit failure without publishing a partial batch', async () => {
  const fetcher = (_, options) => new Promise((_, reject) => {
    const fallback = setTimeout(() => reject(new Error('Request was not cancelled.')), 500);
    options.signal.addEventListener('abort', () => {
      clearTimeout(fallback);
      reject(options.signal.reason);
    }, { once: true });
  });
  const verify = createMetadataVerifier({ fetcher, deadlineMs: 25, pace: false });
  const response = await verify(internalVerificationRequest(matching.request));
  assert.equal(response.status, 504);
  assert.ok(!Object.hasOwn(await response.json(), 'data'));
});

test('a maximum-size batch cannot exceed the 480-attempt provider budget', async () => {
  let outbound = 0;
  const records = JSON.parse(fixtures.find(item => item.id === 'sixty-record-batch').request);
  const verify = createMetadataVerifier({
    pace: false,
    fetcher: async url => {
      outbound += 1;
      return new Response(null, { status: url.hostname === 'doi.org' ? 404 : 429 });
    },
  });
  const response = await verify(internalVerificationRequest(JSON.stringify(records)));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(outbound, limits.outboundAttempts);
  assert.equal(result.rejected_or_unverified_count, limits.batchSize);
  assert.equal(result.step_b_eligible_count, 0);
});

test('the third concurrent batch receives HTTP 429 before provider work starts', async () => {
  let release;
  let outbound = 0;
  const stalled = new Promise(resolve => { release = resolve; });
  const verify = createMetadataVerifier({
    pace: false,
    fetcher: async () => {
      outbound += 1;
      await stalled;
      return new Response(null, { status: 404 });
    },
  });
  const one = verify(internalVerificationRequest(matching.request));
  const two = verify(internalVerificationRequest(matching.request));
  const excess = await verify(internalVerificationRequest(matching.request));
  release();
  assert.equal(excess.status, 429);
  assert.equal(excess.headers.get('retry-after'), '5');
  assert.deepEqual((await Promise.all([one, two])).map(response => response.status), [200, 200]);
  assert.equal(outbound, 10);
});

test('Function URL adapter requires IAM and preserves status and JSON shape', async () => {
  assert.equal((await handler({ version: '2.0' })).statusCode, 403);
  const requestContext = { http: { method: 'POST' }, authorizer: { iam: { userArn: 'arn:aws:iam::000000000000:role/test' } } };
  const request = { version: '2.0', requestContext, rawPath: route, body: 'bad-json' };
  const response = await handler(request);
  assert.equal(response.statusCode, 400);
  assert.equal(JSON.parse(response.body).status, 'error');
});
