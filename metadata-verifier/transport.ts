import { limits } from './contracts.ts';
import type { BatchBudget, Provider, ProviderTrace, UpstreamResult } from './contracts.ts';

type Method = 'HEAD' | 'GET';
type Fetcher = typeof fetch;

export class BodyLimitError extends Error {}
class ProviderCooldown extends Error {}

export async function readBytes(stream: ReadableStream<Uint8Array> | null, maximum: number, signal: AbortSignal) {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maximum) {
        cancel();
        throw new BodyLimitError('Body exceeds the size limit.');
      }
      chunks.push(chunk.value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function wait(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

class ProviderGate {
  private scheduled: Promise<void> = Promise.resolve();
  private readonly active = new Set<Promise<void>>();
  private nextStart = 0;
  private retryAfter = 0;
  private readonly spacing: number;
  private readonly concurrency: number;

  constructor(spacing: number, concurrency: number) {
    this.spacing = spacing;
    this.concurrency = concurrency;
  }

  pause(ms: number) {
    this.retryAfter = Math.max(this.retryAfter, Date.now() + ms);
  }

  async run<T>(signal: AbortSignal, task: () => Promise<T>) {
    let finish!: () => void;
    const work = new Promise<void>(resolve => { finish = resolve; });
    const position = this.scheduled.then(async () => {
      signal.throwIfAborted();
      if (this.active.size >= this.concurrency) await Promise.race(this.active);
      while (true) {
        const now = Date.now();
        if (this.retryAfter - now > 2_000) throw new ProviderCooldown();
        const delay = Math.max(this.nextStart, this.retryAfter) - now;
        if (delay <= 0) break;
        await wait(delay, signal);
      }
      signal.throwIfAborted();
      this.active.add(work);
      this.nextStart = Date.now() + this.spacing;
    });
    this.scheduled = position.catch(() => {});
    await position;
    try {
      return await task();
    } finally {
      this.active.delete(work);
      finish();
    }
  }
}

const endpoints = {
  doi: 'https://doi.org/',
  crossref: 'https://api.crossref.org/works/',
  datacite: 'https://api.datacite.org/dois/',
  openalex: 'https://api.openalex.org/works/doi:',
} as const;

function retryDelay(value: string | null) {
  if (!value) return 500;
  if (/^\d+$/.test(value)) return Math.min(86_400_000, Number(value) * 1_000);
  const retryAt = Date.parse(value);
  return Number.isFinite(retryAt) ? Math.min(86_400_000, Math.max(0, retryAt - Date.now())) : 500;
}

export function createTransport(options: { fetcher?: Fetcher; contactEmail?: string; openAlexKey?: string; pace?: boolean } = {}) {
  const fetcher = options.fetcher ?? fetch;
  const pace = options.pace !== false;
  const contact = options.contactEmail?.trim() ?? '';
  if (contact && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(contact)) throw new Error('Invalid verifier contact email.');
  const gates = {
    doi: new ProviderGate(pace ? 200 : 0, 3),
    crossref: new ProviderGate(pace ? contact ? 125 : 250 : 0, contact ? 3 : 1),
    datacite: new ProviderGate(pace ? contact ? 500 : 650 : 0, 2),
    openalex: new ProviderGate(pace ? 200 : 0, 2),
  };

  async function requestOnce(provider: Provider, doi: string, method: Method, budget: BatchBudget): Promise<UpstreamResult> {
    const failure = (kind: UpstreamResult['kind']): UpstreamResult => ({ status: null, kind, body: null });
    try {
      return await gates[provider].run(budget.signal, async () => {
        if (budget.remaining <= 0) return failure('budget');
        budget.remaining -= 1;
        const url = new URL(endpoints[provider] + encodeURIComponent(doi));
        if (provider === 'crossref' && contact) url.searchParams.set('mailto', contact);
        if (provider === 'openalex' && options.openAlexKey) url.searchParams.set('api_key', options.openAlexKey);
        const timeout = AbortSignal.timeout(limits.attemptMs);
        const signal = AbortSignal.any([budget.signal, timeout]);
        try {
          const response = await fetcher(url, {
            method,
            redirect: 'manual',
            signal,
            headers: {
              Accept: 'application/json',
              'User-Agent': contact ? `EvidentialMetadata/1.0 (mailto:${contact})` : 'EvidentialMetadata/1.0',
            },
          });
          const status = response.status;
          if (status === 429) {
            gates[provider].pause(pace ? retryDelay(response.headers.get('retry-after')) : 0);
            void response.body?.cancel().catch(() => {});
            return { status, kind: 'rate_limited', body: null };
          }
          if (provider === 'doi' || status !== 200) {
            void response.body?.cancel().catch(() => {});
            return { status, kind: 'http', body: null };
          }
          try {
            const bytes = await readBytes(response.body, limits.upstreamBodyBytes, signal);
            return { status, kind: 'http', body: JSON.parse(new TextDecoder().decode(bytes)) };
          } catch (error) {
            budget.signal.throwIfAborted();
            return timeout.aborted ? failure('timeout') : { status, kind: 'invalid_payload', body: null };
          }
        } catch (error) {
          budget.signal.throwIfAborted();
          return failure(timeout.aborted || (error instanceof Error && error.name === 'TimeoutError') ? 'timeout' : 'network');
        }
      });
    } catch (error) {
      if (error instanceof ProviderCooldown) return failure('rate_limited');
      throw error;
    }
  }

  async function request(provider: Provider, doi: string, method: Method, budget: BatchBudget, trace: ProviderTrace[]) {
    const first = await requestOnce(provider, doi, method, budget);
    trace.push({ provider, method, status: first.status, outcome: first.kind });
    const retryable = first.kind === 'network' || first.kind === 'timeout' || first.status === 429;
    if (provider === 'doi' || !retryable) return first;
    if (pace && first.status !== 429) await wait(250, budget.signal);
    const next = await requestOnce(provider, doi, method, budget);
    trace.push({ provider, method, status: next.status, outcome: next.kind });
    return next.status === null && next.kind === 'rate_limited' ? first : next;
  }

  return { request };
}

export type Transport = ReturnType<typeof createTransport>;
