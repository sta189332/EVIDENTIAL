import { limits, route } from './contracts.ts';
import type { BatchBudget, Input, Level, Log, Resolution, Verification } from './contracts.ts';
import { createHttpHandler, VerificationHttpError } from './http.ts';
import { isDoi, normaliseDoi, verifyRecord } from './policy.ts';
import { resolveMetadata } from './providers.ts';
import { createTransport } from './transport.ts';

export type Configuration = {
  fetcher?: typeof fetch;
  contactEmail?: string;
  openAlexKey?: string;
  token?: string;
  log?: Log;
  pace?: boolean;
  deadlineMs?: number;
  now?: () => number;
};

function summarise(data: Verification[]) {
  const totals = new Map<Level, number>();
  for (const row of data) totals.set(row.verification_level, (totals.get(row.verification_level) ?? 0) + 1);
  const full = totals.get('fully_metadata_verified') ?? 0;
  const partial = totals.get('metadata_partially_verified') ?? 0;
  const doiTitle = totals.get('doi_title_verified') ?? 0;
  const verified = data.filter(row => row.verified).length;
  return {
    status: 'success',
    total_processed: data.length,
    verified_count: verified,
    doi_title_verified_count: full + partial + doiTitle,
    fully_metadata_verified_count: full,
    metadata_partially_verified_count: partial,
    doi_exists_only_count: totals.get('doi_exists_only') ?? 0,
    rejected_or_unverified_count: totals.get('rejected_or_unverified') ?? 0,
    manual_confirmation_required_count: data.filter(row => row.manual_confirmation_required).length,
    step_b_eligible_count: data.filter(row => row.step_b_eligible).length,
    all_passed: verified === data.length,
    all_fully_metadata_verified: full === data.length,
    data,
  };
}

export function createMetadataVerifier(options: Configuration = {}) {
  const transport = createTransport(options);
  const now = options.now ?? Date.now;
  const cache = new Map<string, { value: Resolution; expires: number }>();

  async function getMetadata(doi: string, budget: BatchBudget): Promise<Resolution> {
    const key = doi.toLowerCase();
    const hit = cache.get(key);
    if (hit && now() < hit.expires) return hit.value;
    if (hit) cache.delete(key);
    const value = await resolveMetadata(doi, transport, budget);
    if (value.trace.some(attempt => attempt.outcome === 'budget')) {
      throw new VerificationHttpError(503, 'The outbound request budget was exhausted. Retry with fewer records.');
    }
    // Keep only fresh, DOI-bound primary metadata from a lookup without transient failures.
    if (value.metadata && value.metadata.source !== 'OpenAlex' &&
        value.trace.every(attempt => attempt.outcome === 'http' && (attempt.status ?? 500) < 500)) {
      cache.set(key, { value, expires: now() + limits.cacheTtlMs });
      if (cache.size > limits.cacheEntries) cache.delete(cache.keys().next().value!);
    }
    return value;
  }

  async function verify(inputs: Input[], budget: BatchBudget) {
    const data = new Array<Verification>(inputs.length);
    const groups = new Map<string, { doi: string; records: { row: Input; index: number }[] }>();
    const unavailable: Resolution = { proxy: { resolves: false, status: null }, metadata: null, status: null, error: '', trace: [] };
    for (const [index, input] of inputs.entries()) {
      const row = { ...input, doi: normaliseDoi(input.doi) };
      if (!isDoi(row.doi)) {
        data[index] = verifyRecord(row, unavailable);
        continue;
      }
      const key = row.doi.toLowerCase();
      let group = groups.get(key);
      if (!group) {
        group = { doi: row.doi, records: [] };
        groups.set(key, group);
      }
      group.records.push({ row, index });
    }
    const pending = groups.values();
    async function processGroup() {
      for (const group of pending) {
        budget.signal.throwIfAborted();
        const lookup = await getMetadata(group.doi, budget);
        for (const { row, index } of group.records) data[index] = verifyRecord(row, lookup);
      }
    }
    const results = await Promise.allSettled(Array.from({ length: Math.min(groups.size, limits.concurrentRecords) }, processGroup));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    return summarise(data);
  }

  return createHttpHandler({ ...options, verify });
}

export function internalVerificationRequest(payload: string) {
  return new Request(`http://localhost${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload });
}
