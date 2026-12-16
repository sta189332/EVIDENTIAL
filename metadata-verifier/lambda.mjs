import { limits } from './contracts.ts';
import { createMetadataVerifier } from './service.ts';

const handle = createMetadataVerifier({
  contactEmail: process.env.METADATA_VERIFIER_EMAIL,
  openAlexKey: process.env.OPENALEX_API_KEY,
  log: event => console.log(JSON.stringify(event)),
});

function reject(statusCode, message) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    body: JSON.stringify({ status: 'error', message }),
  };
}

export async function handler(event) {
  if (event?.version !== '2.0' || !event.requestContext?.authorizer?.iam?.userArn) {
    return reject(403, 'An IAM-authenticated Function URL request is required.');
  }
  const method = event.requestContext.http?.method;
  const path = event.rawPath;
  if (typeof path !== 'string' || !path.startsWith('/') || typeof method !== 'string') {
    return reject(400, 'Invalid HTTP event.');
  }
  if (typeof event.body === 'string' &&
      Buffer.byteLength(event.body) > (event.isBase64Encoded ? Math.ceil(limits.bodyBytes / 3) * 4 : limits.bodyBytes)) {
    return reject(413, 'Request body exceeds 256 KiB.');
  }
  let request;
  try {
    const body = typeof event.body === 'string' && method === 'POST'
      ? event.isBase64Encoded ? Buffer.from(event.body, 'base64') : event.body : undefined;
    request = new Request(`https://lambda.invalid${path}`, { method, headers: event.headers, body });
  } catch {
    return reject(400, 'Invalid HTTP event.');
  }
  const response = await handle(request);
  return {
    statusCode: response.status,
    headers: Object.fromEntries(response.headers),
    body: await response.text(),
  };
}
