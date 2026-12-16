import { limits, route } from './contracts.ts';
import type { BatchBudget, Input, Log } from './contracts.ts';
import { BodyLimitError, readBytes } from './transport.ts';

const required = ['doi', 'author', 'title', 'year'] as const;
const textFields = {
  doi: 2_048,
  author: 1_024,
  title: 4_096,
  journal: 1_024,
  methodology: 1_024,
  relevance_note: 8_192,
};

export class VerificationHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parsePayload(raw: string): Input[] {
  let data: unknown;
  try {
    data = JSON.parse(raw);
    const wrapped = object(data) ? data.body : data;
    if (typeof wrapped === 'string') data = JSON.parse(wrapped);
  } catch {
    throw new VerificationHttpError(400, 'Malformed JSON request body.');
  }
  if (!Array.isArray(data) || !data.every(object)) {
    throw new VerificationHttpError(400, 'Provide a JSON array of metadata records.');
  }
  if (data.length === 0) throw new VerificationHttpError(400, 'JSON array is valid but contains no records.');
  if (data.length > limits.batchSize) throw new VerificationHttpError(413, `Use at most ${limits.batchSize} records per batch.`);
  const missing = required.filter(key => !data.some((row: Record<string, unknown>) => Object.hasOwn(row, key)));
  if (missing.length) throw new VerificationHttpError(400, `Missing mandatory array columns: ${missing.join(', ')}`);

  return data.map(row => {
    const candidate = { ...row } as Input;
    for (const [key, maximum] of Object.entries(textFields)) {
      const value = row[key] ?? '';
      if (typeof value !== 'string' || value.length > maximum) {
        throw new VerificationHttpError(400, `Each ${key} value must be text of at most ${maximum} characters or null.`);
      }
      candidate[key] = value;
    }
    const inputYear = row.year;
    if (inputYear == null || inputYear === '') {
      candidate.year = null;
    } else {
      const year = typeof inputYear === 'string' && /^\d{4}$/.test(inputYear.trim()) ? Number(inputYear) : inputYear;
      if (typeof year !== 'number' || !Number.isSafeInteger(year) || year < 1000 || year > 3000) {
        throw new VerificationHttpError(400, 'Publication year must be a four-digit integer from 1000 through 3000 or null.');
      }
      candidate.year = year;
    }
    return candidate;
  });
}

function response(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers } });
}

function tokenVerifier(secret: string | undefined) {
  if (secret === undefined) return null;
  if (secret.length < 32 || !/^[\x21-\x7e]+$/.test(secret)) throw new Error('Verifier token must contain at least 32 visible ASCII characters.');
  const encoder = new TextEncoder();
  const hash = async (value: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  const expected = hash(`Bearer ${secret}`);
  return async (value: string) => {
    const [left, right] = await Promise.all([expected, hash(value)]);
    let difference = 0;
    for (let i = 0; i < left.length; i += 1) difference |= left[i] ^ right[i];
    return difference === 0;
  };
}

export function createHttpHandler(options: {
  verify: (records: Input[], budget: BatchBudget) => Promise<unknown>;
  log?: Log;
  token?: string;
  deadlineMs?: number;
}) {
  const authorize = tokenVerifier(options.token);
  let active = 0;
  return async function handle(request: Request) {
    const start = Date.now();
    const budget = {
      remaining: limits.outboundAttempts,
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(options.deadlineMs ?? limits.batchMs)]),
    };
    let records = 0;
    let counted = false;
    let status = 200;
    const reject = (code: number, message: string, headers?: Record<string, string>) => {
      status = code;
      return response({ status: code === 500 ? 'runtime_crash' : 'error', message }, code, headers);
    };

    try {
      if (new URL(request.url).pathname !== route) return reject(404, 'Route not found.');
      if (request.method !== 'POST') return reject(405, 'Use POST for metadata verification.', { Allow: 'POST' });
      if (authorize && !await authorize(request.headers.get('authorization') ?? '')) {
        return reject(401, 'Valid service credentials are required.', { 'WWW-Authenticate': 'Bearer' });
      }
      const length = request.headers.get('content-length');
      if (length !== null && Number(length) > limits.bodyBytes) return reject(413, 'Request body exceeds 256 KiB.');
      if (active >= limits.concurrentBatches) return reject(429, 'Verifier is busy. Retry shortly.', { 'Retry-After': '5' });
      active += 1;
      counted = true;
      const bytes = await readBytes(request.body, limits.bodyBytes, budget.signal);
      const input = parsePayload(new TextDecoder().decode(bytes));
      records = input.length;
      const data = await options.verify(input, budget);
      budget.signal.throwIfAborted();
      return response(data);
    } catch (error) {
      if (budget.signal.aborted) return reject(504, 'Verification did not finish within the request deadline. Retry with fewer records.');
      if (error instanceof BodyLimitError) return reject(413, 'Request body exceeds 256 KiB.');
      if (error instanceof VerificationHttpError) return reject(error.status, error.message);
      return reject(500, 'An unexpected verification error occurred.');
    } finally {
      if (counted) active -= 1;
      try {
        options.log?.({ method: request.method, status, records, outbound: limits.outboundAttempts - budget.remaining, elapsed_ms: Date.now() - start });
      } catch {
        // An unavailable log sink must not change the API result.
      }
    }
  };
}
