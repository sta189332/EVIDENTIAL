import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const maxDocumentBytes = 25 * 1024 * 1024;
export const documentTimeout = 125_000;
let activeWorkers = 0;
const maxWorkerBytes = 8 * 1024 * 1024;
const worker = fileURLToPath(new URL('./scripts/ajr_extract_document.py', import.meta.url));

function problem(status, code, message, retryable = false) {
  return Object.assign(new Error(message), { status, code, retryable });
}

export async function extractDocument({ name, bytes, signal }) {
  const match = typeof name === 'string' ? /\.(pdf|docx)$/i.exec(name) : null;
  if (!match) throw problem(422, 'DOCUMENT_TYPE', 'Upload a PDF or DOCX. Convert older or macro-enabled Word files first.');
  if (!(bytes instanceof Uint8Array) || !bytes.length) throw problem(422, 'DOCUMENT_EMPTY', 'Choose a document that contains data.');
  if (bytes.length > maxDocumentBytes) throw problem(413, 'DOCUMENT_SIZE', 'The document exceeds the 25 MiB file limit.');
  signal?.throwIfAborted();

  if (activeWorkers >= 2) throw problem(503, 'DOCUMENT_BUSY', 'Document processors are busy. Retry in a moment.', true);
  activeWorkers++;
  const result = await new Promise((resolve, reject) => {
    const env = { LANG: 'C', LC_ALL: 'C' };
    for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    if (process.env.AJR_REQUIRE_MALWARE_SCAN === '1') env.AJR_REQUIRE_MALWARE_SCAN = '1';
    const child = spawn(process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3'), ['-I', worker, match[1].toLowerCase()], {
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const chunks = [];
    let size = 0;
    let failure;
    const stop = error => {
      failure ??= error;
      child.kill();
    };
    const timeout = setTimeout(() => stop(problem(503, 'DOCUMENT_TIMEOUT', 'Document processing reached its time limit. Try a smaller copy.')), match[1].toLowerCase() === 'pdf' ? documentTimeout : 45_000);
    const abort = () => stop(signal.reason);
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > maxWorkerBytes) {
        stop(problem(413, 'DOCUMENT_TEXT_SIZE', 'Extracted text exceeds the processing limit.'));
      } else {
        chunks.push(chunk);
      }
    });
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') stop(problem(503, 'DOCUMENT_UNAVAILABLE', 'Document processing is temporarily unavailable.', true));
    });
    child.on('error', () => {
      failure ??= problem(503, 'DOCUMENT_UNAVAILABLE', 'The local document processor is unavailable.', true);
    });
    child.on('close', code => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      if (failure) return reject(failure);
      if (code !== 0) return reject(problem(422, 'DOCUMENT_PROCESSING', 'The document could not be processed within its safety limits.'));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(problem(503, 'DOCUMENT_UNAVAILABLE', 'The document processor did not return a usable result.', true));
      }
    });
    child.stdin.end(bytes);
  }).finally(() => { activeWorkers--; });

  if (result.error) {
    const { status, code, message } = result.error;
    throw problem(status, code, message, status === 503);
  }
  return result;
}
