import http from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { createMetadataVerifier } from './service.ts';

const port = Number(process.env.VERIFIER_PORT || 8000);
const origin = `http://127.0.0.1:${port}`;
const handle = createMetadataVerifier({
  contactEmail: process.env.METADATA_VERIFIER_EMAIL,
  openAlexKey: process.env.OPENALEX_API_KEY,
  token: process.env.METADATA_VERIFIER_TOKEN || undefined,
  log: event => console.log(JSON.stringify(event)),
});

const server = http.createServer(async (incoming, outgoing) => {
  const abort = new AbortController();
  outgoing.on('close', () => {
    if (!outgoing.writableEnded) abort.abort();
  });
  try {
    const method = incoming.method || 'GET';
    const options = { method, headers: incoming.headers, signal: abort.signal };
    if (method === 'POST') {
      const payload = new PassThrough();
      incoming.pipe(payload);
      outgoing.once('close', () => payload.destroy());
      options.body = Readable.toWeb(payload);
      options.duplex = 'half';
    }
    const request = new Request(origin + (incoming.url?.startsWith('/') ? incoming.url : '/'), options);
    const response = await handle(request);
    if (!outgoing.destroyed) {
      const headers = Object.fromEntries(response.headers);
      if (!incoming.complete) headers.connection = 'close';
      outgoing.writeHead(response.status, headers);
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    }
  } catch {
    if (!outgoing.destroyed && !outgoing.headersSent) {
      outgoing.writeHead(400, { 'Content-Type': 'application/json' });
      outgoing.end(JSON.stringify({ status: 'error', message: 'Invalid HTTP request.' }));
    }
  }
});
server.listen(port, '127.0.0.1', () => console.log(`Metadata verifier at ${origin}`));
